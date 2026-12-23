/**
 * Sends one request from the page of a tab: a `fetch` in our isolated world, with the session of the
 * user, that only leaves as it was approved. The page and the site are hostile, so each address our
 * request is about to go to is paused by DevTools and checked first (`docs/development.md`,
 * "Requests: what the protocol does").
 *
 * The secrets it needs are read from the page right before it leaves. They are in no error, and
 * nothing here is told to the model.
 */

import { randomUUID } from "node:crypto";
import type { RequestFacts } from "../../shared/agent-types";
import { digest, fingerprint, isSignInAddress, RequestError, type RequestRef, type RequestSpec, type ResolvedRequest, resolveRequest, sentPlace } from "../../shared/request";
import { endOfChange, hopRefusal, isToken, mayChange, referenceUse } from "../../shared/request-policy";
import { isOwnSite } from "../../shared/site";
import { BUSY_MS, endOf, type StreamEnd } from "../../shared/stream";
import { Connecting } from "./connecting";
import { NetworkError, Refusal, SignInRedirect, UncertainError } from "./errors";
import type { Frame } from "./frames";
import type { RequestState } from "./page-library";
import { OWN_FRAGMENT, type RequestRecorder } from "./request-recorder";

/** The values that some places of a request take, as the policy knows them: only their hash. */
function hashOf(spec: RequestSpec, values: ReadonlyMap<string, string> | null, isTaken: (at: string, ref: RequestRef) => boolean): string {
  const taken = spec.holes.flatMap((hole) => ("value" in hole && isTaken(hole.at, hole.value) ? [[hole.at, values?.get(hole.at) ?? null]] : []));
  return taken.length === 0 ? "" : digest(taken);
}

const answersIn = (spec: RequestSpec, values: ReadonlyMap<string, string> | null): string => hashOf(spec, values, (_at, { ref }) => ref === "answer");
const pageValuesIn = (spec: RequestSpec, values: ReadonlyMap<string, string> | null): string =>
  hashOf(spec, values, (at, ref) => ref.ref !== "answer" && !isToken(at, ref));

/** A request that was looked at, and may be sent once with its token from that very document. */
export interface Prepared {
  readonly token: string;
  readonly documentUrl: string;
  /** As in `Inspected`. */
  readonly pageText: string | null;
  readonly facts: RequestFacts;
}

/** As the site gave it: it may hold secrets. */
export interface Answer {
  readonly status: number;
  readonly url: string;
  readonly contentType: string;
  readonly text: string;
  readonly end: StreamEnd;
  /** It was longer than what is kept. */
  readonly isCut: boolean;
}

export interface SendOptions {
  /** For all of it, the wait for an earlier request included. */
  readonly timeoutMs: number;
  readonly endMarker: string | null;
  readonly signal: AbortSignal;
  /** The user's listed accounts: they decide what the address of a redirect may name. */
  readonly accounts: readonly string[];
}

/** Values kept from earlier answers, by name. */
export type Answers = ReadonlyMap<string, { readonly value: string; readonly origin: string }>;

/** Takes a value to hide from now on, and where it is from. */
export type Learn = (value: string, ref: RequestRef) => void;

type StoredRef = Exclude<RequestRef["ref"], "header" | "answer">;

/** What is done in the page. Each call is short, and fails when the page does not answer. */
export interface SenderPage {
  /** The document the tab shows now. */
  current(): Promise<{ readonly document: Frame; readonly url: string; readonly pageText: string | null }>;
  /** Whether the tab still shows this document. */
  isCurrent(document: Frame): Promise<boolean>;
  reference(document: Frame, ref: StoredRef, name: string): Promise<string | null>;
  /** `request`: the options of `fetch` and its `url`, as JSON. */
  begin(document: Frame, id: string, request: string): Promise<void>;
  /** With the text after the first `from` characters, or without for `null`. Gives `null` when the document is gone, or has no such request. */
  state(document: Frame, id: string, from: number | null): Promise<RequestState | null>;
  text(document: Frame, id: string): Promise<string>;
  abort(document: Frame, id: string): Promise<void>;
  forget(document: Frame, id: string): Promise<void>;
}

export interface SenderDeps {
  /** DevTools, for the session of the page itself. */
  readonly protocol: { send(method: string, params?: object): Promise<unknown> };
  readonly page: SenderPage;
  readonly recorder: Pick<RequestRecorder, "hasSent" | "lastHeader" | "hasSentValue" | "hasSentCookies">;
  /** Whether the agent may reach this address. */
  isAllowed(url: string): boolean;
  /** What would keep this address from being fetched by the page. */
  blocks(url: string, pageUrl: string): "blocklist" | "ads" | null;
  /** The address the tab shows. */
  pageUrl(): string;
  /** Once it settles, a request leaves on a new connection: on a used one, the browser may send it twice by itself. */
  renewConnections(): Promise<void>;
}

interface Ready {
  readonly document: Frame;
  readonly documentUrl: string;
  readonly spec: RequestSpec;
  readonly answers: Answers;
  /** The answers that hold a secret of the page, by name. */
  readonly secretAnswers: ReadonlySet<string>;
  /** The places of the references the user is asked about. */
  readonly unseen: ReadonlySet<string>;
  /** As in `RequestFacts`. */
  readonly pageValues: string;
}

/** A request whose values were not looked at yet. */
type Draft = Omit<Ready, "unseen" | "pageValues">;

interface Pause {
  readonly requestId: string;
  readonly networkId?: string;
  readonly redirectedRequestId?: string;
  readonly request: {
    readonly url: string;
    readonly urlFragment?: string;
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly postData?: string;
    readonly hasPostData?: boolean;
  };
}

interface Initiator {
  readonly type: string;
  /** For a preflight, the request it is for. */
  readonly requestId?: string;
}

const MAX_PREPARED = 20;
const MAX_VALUE_CHARS = 8192;
const POLL_MS = 100;
/** Between two looks at an answer that comes. Each is an operation of its own, so a long one does not hold the tab. */
const STREAM_POLL_MS = 250;
/** Longest wait for who started an `OPTIONS`. */
const INITIATOR_MS = 2000;
const MAX_INITIATORS = 1000;
/** Longest wait for the page's requests to have their connection, before a write. */
const CONNECT_MS = 2000;
/** Longest the page's own requests wait for the headers of a write that was let go. */
const HEADERS_MS = 5000;
/** Longest the caller waits for the page to let go of a request that failed. */
const SETTLE_MS = 5000;
/** A request of a document that is gone is ended by the browser a moment later. */
const GONE_MS = 500;

const NOTHING_SENT = "nothing was sent";
const NO_PAGE = `there is no web page to send a request from: ${NOTHING_SENT}`;
const PAGE_CHANGED = `the page changed: ${NOTHING_SENT}`;
const STOPPED = "the request was stopped";
const NO_ANSWER = "the page does not respond";
const BLOCKED = {
  blocklist: `this address is on the user's blocklist: ${NOTHING_SENT}`,
  ads: `the ad blocker blocks this address: ${NOTHING_SENT}`,
} as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function originOf(url: string): string | null {
  return /^https?:/iu.test(url) && URL.canParse(url) ? new URL(url).origin : null;
}

export class RequestSender {
  private readonly prepared = new Map<string, Ready>();
  /** Settles once no earlier request is under way. */
  private turn: Promise<void> = Promise.resolve();
  private flight: Flight | null = null;
  private isClosed = false;
  private readonly connecting = new Connecting();

  constructor(private readonly deps: SenderDeps) {}

  /** To be called at once for each event of the tab. */
  onEvent(method: string, params: unknown, sessionId: string): void {
    if (sessionId === "") {
      this.connecting.onEvent(method, params);
      this.flight?.onEvent(method, params);
    }
  }

  /** Looks at a request without sending it. `isSecret`: whether the page keeps this value, or sent it as a secret. */
  async prepare(spec: RequestSpec, answers: Answers, isSecret: (value: string) => Promise<boolean>): Promise<Prepared> {
    const { document, url: documentUrl, pageText } = await this.deps.page.current();
    if (!this.isShown(documentUrl)) {
      throw new Refusal(NO_PAGE);
    }
    const secretAnswers = new Set<string>();
    for (const [name, { value }] of answers) {
      if (spec.holes.some((hole) => "value" in hole && hole.value.ref === "answer" && hole.value.name === name) && (await isSecret(value))) {
        secretAnswers.add(name);
      }
    }
    const kept: Answers = new Map(answers);
    const draft = { document, documentUrl, spec, answers: kept, secretAnswers };
    // The policy refuses an address that is not allowed: no secret is looked for.
    const { values, unseen } = this.deps.isAllowed(spec.url) ? await this.valuesOf(draft) : { values: null, unseen: [] };
    if (values !== null) {
      resolveRequest(spec, values); // Fails now rather than after the user agreed.
    }
    const token = randomUUID();
    const pageValues = pageValuesIn(spec, values);
    this.prepared.set(token, { ...draft, pageValues, unseen: new Set(unseen.map(({ at }) => at)) });
    const [oldest] = this.prepared.keys();
    if (this.prepared.size > MAX_PREPARED && oldest !== undefined) {
      this.prepared.delete(oldest);
    }
    return { token, documentUrl, pageText, facts: { spec, fingerprint: fingerprint(spec), wasSeen: this.deps.recorder.hasSent(spec), unseen, answers: answersIn(spec, values), pageValues } };
  }

  /**
   * Sends what `prepare` looked at, after the requests before it, once. An {@link UncertainError} says that what may
   * change something may have been done, a {@link Refusal} that nothing left, and any other error that a read failed
   * (`errors` tells how). `learn` is told each secret before it leaves: the site may repeat it.
   */
  async send(token: string, options: SendOptions, learn: Learn): Promise<Answer> {
    const ready = this.prepared.get(token);
    this.prepared.delete(token);
    if (ready === undefined) {
      throw new Refusal(`this request was not checked, or was already sent: ${NOTHING_SENT}`);
    }
    const deadline = Date.now() + options.timeoutMs;
    const before = this.turn;
    let free = (): void => undefined;
    const own = new Promise<void>((resolve) => {
      free = resolve;
    });
    this.turn = before.then(() => own);
    try {
      await this.waitFor(before, deadline, options.signal);
      this.ensureNotBlocked(ready);
      const request = await this.resolved(ready, learn);
      if (this.isClosed || options.signal.aborted) {
        throw new Refusal(`${STOPPED}: ${NOTHING_SENT}`);
      }
      this.flight = new Flight(this.deps, ready, request, options, deadline, this.connecting);
    } catch (error) {
      free();
      // Whatever it is: nothing was started. The words of any other error are not known, and may quote the request.
      throw error instanceof Refusal ? error : new Refusal(`${error instanceof RequestError ? error.message.replace(/\.$/u, "") : NO_ANSWER}: ${NOTHING_SENT}`);
    }
    const { flight } = this;
    void flight.ended.then(() => {
      this.flight = null;
      free();
    });
    return flight.run();
  }

  /**
   * Stops the request under way and sends no other: the tab is given up or closed, and a request
   * that is paused leaves when DevTools does. `null`: there is none. Settles after a while in any case.
   */
  stop(): Promise<void> | null {
    this.isClosed = true;
    const { flight } = this;
    if (flight === null) {
      return null;
    }
    flight.fail(STOPPED);
    return Promise.race([flight.ended, sleep(SETTLE_MS)]);
  }

  /** Whether a document is the site the tab shows, and one the agent may act on. */
  private isShown(documentUrl: string): boolean {
    const origin = originOf(documentUrl);
    return origin !== null && this.deps.isAllowed(documentUrl) && originOf(this.deps.pageUrl()) === origin;
  }

  private async waitFor(before: Promise<void>, deadline: number, signal: AbortSignal): Promise<void> {
    let isFree = false as boolean; // Changed behind the back of the compiler.
    void before.then(() => {
      isFree = true;
    });
    for (;;) {
      await Promise.race([before, sleep(POLL_MS)]);
      if (this.isClosed || signal.aborted) {
        throw new Refusal(`${STOPPED}: ${NOTHING_SENT}`);
      }
      if (isFree) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Refusal(`an earlier request of this page has not ended: ${NOTHING_SENT}`);
      }
    }
  }

  /** Asked before anything is sent: once it left, a write that is blocked could not be told from one that was done. */
  private ensureNotBlocked({ spec, documentUrl }: Ready): void {
    if (!this.deps.isAllowed(spec.url)) {
      throw new Refusal(`this address is not allowed: ${NOTHING_SENT}`);
    }
    const by = this.deps.blocks(spec.url, documentUrl);
    if (by !== null) {
      throw new Refusal(BLOCKED[by]);
    }
  }

  /** The request with its secrets, from the document it was approved in. */
  private async resolved(ready: Ready, learn: Learn): Promise<ResolvedRequest> {
    const { document, documentUrl, spec } = ready;
    const isCurrent = async (): Promise<boolean> => (await this.deps.page.isCurrent(document)) && this.isShown(documentUrl);
    if (!(await isCurrent())) {
      throw new Refusal(PAGE_CHANGED);
    }
    const { values, unseen } = await this.valuesOf(ready);
    if (unseen.some(({ at }) => !ready.unseen.has(at)) || pageValuesIn(spec, values) !== ready.pageValues) {
      throw new Refusal(`a value of the page changed since the request was checked: ${NOTHING_SENT}`);
    }
    for (const hole of spec.holes) {
      if ("value" in hole) {
        learn(values.get(hole.at) ?? "", hole.value);
      }
    }
    const request = resolveRequest(spec, values);
    if (!(await isCurrent())) {
      throw new Refusal(PAGE_CHANGED);
    }
    return request;
  }

  /** The value of each reference, and those the page was not seen sending there. Fails when one is missing, or may not go there. */
  private async valuesOf(ready: Draft): Promise<{ readonly values: ReadonlyMap<string, string>; readonly unseen: RequestFacts["unseen"] }> {
    const { spec, secretAnswers } = ready;
    const destination = new URL(spec.url).origin;
    const values = new Map<string, string>();
    const unseen: { at: string; value: RequestRef }[] = [];
    for (const hole of spec.holes) {
      if (!("value" in hole)) {
        throw new RequestError("A parameter has no value.");
      }
      const { at, value: ref } = hole;
      const { value, source } = await this.lookUp(ref, ready, destination);
      if (value.length > MAX_VALUE_CHARS) {
        throw new Refusal(`the value of ${ref.ref} ${ref.name} is too long: ${NOTHING_SENT}`);
      }
      const wasSeen = this.deps.recorder.hasSentValue(value, destination, sentPlace(spec, at));
      const use = referenceUse({ ref: ref.ref, source, destination, wasSeen, isKnownSecret: secretAnswers.has(ref.name) });
      if (use === "refused") {
        throw new Refusal(
          ref.ref === "answer"
            ? `the answer kept as ${ref.name} may only go back to the site that gave it: ${NOTHING_SENT}`
            : `the page was not seen sending ${ref.ref} ${ref.name} there, and it is another site: ${NOTHING_SENT}`,
        );
      }
      if (use === "unseen") {
        unseen.push({ at, value: ref });
      }
      values.set(at, value);
    }
    return { values, unseen };
  }

  private async lookUp({ ref, name }: RequestRef, { document, documentUrl, answers }: Draft, destination: string): Promise<{ readonly value: string; readonly source: string }> {
    const page = new URL(documentUrl).origin;
    if (ref === "answer") {
      const kept = answers.get(name);
      if (kept === undefined) {
        throw new Refusal(`there is no answer kept as ${name}`);
      }
      return { value: kept.value, source: kept.origin };
    }
    if (ref !== "header") {
      const value = await this.deps.page.reference(document, ref, name);
      if (value === null) {
        throw new Refusal(`the page has no ${ref} ${name}`);
      }
      return { value, source: page };
    }
    // As sent to this address, or else to the page's own site.
    for (const source of [destination, page]) {
      const value = this.deps.recorder.lastHeader(source, name);
      if (value !== null) {
        return { value, source };
      }
    }
    throw new Refusal(`the page was not seen sending a header ${name}`);
  }
}

/** One request on its way, from before its `fetch` starts until nothing of it can leave any more. */
class Flight {
  /** Settles once nothing of it can leave, and interception is off. */
  readonly ended: Promise<void>;
  private end = (): void => undefined;
  private readonly id = randomUUID();
  private readonly fragment = `${OWN_FRAGMENT}${randomUUID()}`;
  /** Set by the first pause of the request itself. */
  private networkId: string | null = null;
  /** The request itself was let go: it may have reached the site. */
  private hasLeft = false;
  /** Its method or its address says that it may change something at the site. */
  private readonly changes: boolean;
  /** The site redirected it, and that was followed. */
  private isRedirected = false;
  /** Something could have left without being seen. */
  private isBroken = false;
  private failure: string | null = null;
  /** What a read that left failed with, when that is known. */
  private cause: typeof NetworkError | typeof SignInRedirect | null = null;
  private isIntercepting = false;
  /** From then on, nothing of ours goes on. */
  private isStopping = false;
  /** The browser is done with the request, whatever the page says. */
  private isOver = false;
  /** Paused while something is looked up. */
  private readonly held = new Map<string, Pause>();
  /**
   * From when a write is paused until it has its connection, the page's own requests are kept here: one of
   * them could open a connection and leave it idle, and on a used one the browser may send a write twice.
   */
  private isParking = false;
  private parked: Pause[] = [];
  private parkingTimer: NodeJS.Timeout | undefined;
  /** The write was let go a while ago, and still has no connection. */
  private isLate = false;
  /** Commands about our own pauses that have not ended. */
  private readonly running = new Set<Promise<void>>();
  /** Who started each `OPTIONS`, by its id. */
  private readonly initiators = new Map<string, Initiator>();
  private readonly wakes = new Set<() => void>();

  constructor(
    private readonly deps: SenderDeps,
    private readonly ready: Ready,
    private readonly request: ResolvedRequest,
    private readonly options: SendOptions,
    private readonly deadline: number,
    private readonly connecting: Connecting,
  ) {
    this.ended = new Promise((resolve) => {
      this.end = resolve;
    });
    this.changes = mayChange(ready.spec, ready.documentUrl, options.accounts);
  }

  onEvent(method: string, params: unknown): void {
    switch (method) {
      case "Fetch.requestPaused":
        this.paused(params as Pause);
        break;
      case "Network.requestWillBeSent": {
        const { requestId, initiator, request } = params as { requestId: string; initiator?: Initiator; request: { method: string } };
        if (request.method === "OPTIONS" && initiator !== undefined) {
          this.initiators.set(requestId, initiator);
          const [oldest] = this.initiators.keys();
          if (this.initiators.size > MAX_INITIATORS && oldest !== undefined) {
            this.initiators.delete(oldest);
          }
          this.wake();
        }
        break;
      }
      case "Network.loadingFailed":
      case "Network.loadingFinished":
      case "Network.responseReceived":
      case "Network.requestWillBeSentExtraInfo": {
        const isOurs = this.networkId !== null && (params as { requestId: string }).requestId === this.networkId;
        this.isOver ||= isOurs && method.startsWith("Network.loading");
        if (isOurs && this.hasLeft) {
          this.unpark(); // Its headers are leaving, or it has ended: it takes no other connection.
        }
        this.wake();
        break;
      }
      case "Inspector.detached":
      case "Inspector.targetCrashed":
        // What was paused then has left, or may have.
        this.isOver = true;
        this.isBroken = true;
        this.fail("the page was closed or crashed while the request was on its way");
        break;
    }
  }

  /** Makes the request fail, unless it already has. The first reason is the one told. */
  fail(reason: string, cause: Flight["cause"] = null): void {
    if (this.failure === null) {
      this.failure = reason;
      this.cause = cause;
    }
    this.isStopping = true;
    if (!this.hasLeft) {
      this.unpark(); // It never will. Once it was let go, only its end tells.
    }
    this.wake();
  }

  async run(): Promise<Answer> {
    const { signal } = this.options;
    const stop = (): void => {
      this.fail(STOPPED);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      const answer = await this.exchange();
      if (answer !== null) {
        return answer;
      }
    } catch {
      // The error itself is not told: it may quote the request, and with it a secret.
      this.isBroken = true;
      this.fail("the page or the browser did not answer");
    } finally {
      signal.removeEventListener("abort", stop);
    }
    void this.close();
    const hasEnded = await Promise.race([this.ended.then(() => true), sleep(SETTLE_MS).then(() => false)]);
    // Then something of it may still come, or leave unseen.
    this.isBroken ||= !hasEnded;
    throw this.error();
  }

  /** `null`: it failed, and `failure` says why. Throws when a command fails. */
  private async exchange(): Promise<Answer | null> {
    const { page, protocol } = this.deps;
    const { document } = this.ready;
    this.isIntercepting = true; // Even when the command fails: it may have been done.
    try {
      await protocol.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    } catch {
      this.fail("the browser cannot check requests now");
      return null;
    }
    if (this.isStopped()) {
      return null;
    }
    await page.begin(document, this.id, this.asJson());
    const first = await this.until((state) => state.status !== null || state.isSettled);
    if (first === null) {
      return null;
    }
    if (first.status === null) {
      if (this.hasLeft) {
        this.fail("the site gave no answer that the page may read", NetworkError);
      } else {
        this.fail("the page does not allow this request, or the browser blocks it");
      }
      return null;
    }
    if (!this.hasLeft) {
      this.isBroken = true;
      this.fail("an answer came to a request without being seen to leave");
      return null;
    }
    // The headers are there, so no redirect can follow: from here the page needs no watch.
    await this.disable();
    const { status, url, contentType } = first;
    if (originOf(url) !== new URL(this.request.url).origin) {
      this.fail("the answer came from another site");
      return null;
    }
    const doubt = this.changes ? this.doubtOf(status, url) : null;
    if (doubt !== null) {
      this.fail(doubt);
      return null;
    }
    const last = await this.streamed();
    if (last === null) {
      return null;
    }
    // Once more when the page is busy: what came is there.
    const text = await page.text(document, this.id).catch(() => page.text(document, this.id));
    if (last.end === "closed") {
      void page.forget(document, this.id).catch(() => undefined);
      this.end();
    } else {
      // The site still sends: until that is over, this is the request under way.
      void this.close();
      await Promise.race([this.ended, sleep(SETTLE_MS)]);
    }
    return { status, url, contentType, text, ...last };
  }

  /** Why an answer does not tell whether a change was done. `null`: it does. */
  private doubtOf(status: number, url: string): string | null {
    const end = endOfChange({ status, end: "closed", isCut: false }, false);
    if (this.isRedirected && end === "refused") {
      return `the site led to another page, which answered with status ${String(status)}`; // That is not said of the change.
    }
    if (this.isRedirected && isSignInAddress(url) && !isSignInAddress(this.request.url)) {
      return "the site led to what looks like a sign-in page";
    }
    return end === "uncertain" ? `the site answered with status ${String(status)}` : null;
  }

  /** Follows the answer until it is over. `null`: it failed, and `failure` says why. */
  private async streamed(): Promise<Pick<Answer, "end" | "isCut"> | null> {
    const { endMarker, timeoutMs } = this.options;
    const startedAt = this.deadline - timeoutMs;
    let length = 0;
    let lastChunkAt: number | null = null;
    let isLastLook = false;
    for (;;) {
      const askedAt = Date.now();
      // From a little before what was looked at: the marker may have been cut there.
      const state = await this.look(endMarker === null ? null : Math.max(0, length - endMarker.length + 1));
      if (state === null) {
        return null;
      }
      const now = Date.now();
      if (state === undefined) {
        if (isLastLook) {
          this.fail(NO_ANSWER);
          return null;
        }
        // What came before the page was busy is not to be lost.
        isLastLook = now >= this.deadline;
        lastChunkAt = lastChunkAt === null ? null : now;
      } else {
        if (state.length > length || (lastChunkAt !== null && now - askedAt >= BUSY_MS)) {
          lastChunkAt = now;
        }
        ({ length } = state);
        const { isCut, isSettled, isFailed, tail } = state;
        const end = endOf({ startedAt, lastChunkAt, isClosed: isSettled && !isFailed, tail }, { timeoutMs, endMarker }, now);
        if (isFailed && end !== "marker") {
          this.fail("the answer was cut before its end", NetworkError);
          return null;
        }
        if (end !== null) {
          return { end, isCut };
        }
      }
      await this.awake(STREAM_POLL_MS);
    }
  }

  /** Asks the page how far the request is. `undefined`: it is busy, and can be asked again. `null`: the request failed. */
  private async look(from: number | null): Promise<RequestState | null | undefined> {
    const state = await this.deps.page.state(this.ready.document, this.id, from).catch(() => undefined);
    if (this.isStopped()) {
      return null;
    }
    this.isBroken ||= state === undefined || state === null;
    if (state === null) {
      this.fail("the page changed while the request was on its way");
    }
    return state;
  }

  /** Waits for the request to be in some state. `null`: it failed, or its time is over. */
  private async until(isDone: (state: RequestState) => boolean): Promise<RequestState | null> {
    for (;;) {
      const state = await this.look(null);
      if (state === null || (state !== undefined && isDone(state))) {
        return state;
      }
      if (Date.now() >= this.deadline) {
        this.fail(state === undefined ? NO_ANSWER : "the site did not answer in time");
        return null;
      }
      await this.awake(POLL_MS);
    }
  }

  private isStopped(): boolean {
    return this.failure !== null;
  }

  private error(): Error {
    const failure = this.failure ?? "the request failed";
    if (this.changes && (this.hasLeft || this.isBroken)) {
      return new UncertainError(`${failure}: the result is unknown, do not repeat the request`);
    }
    if (this.hasLeft) {
      return new (this.cause ?? Error)(failure);
    }
    return this.isBroken ? new Error(`${failure}: it may have been sent`) : new Refusal(`${failure}: ${NOTHING_SENT}`);
  }

  private asJson(): string {
    const { url, method, headers, body } = this.request;
    const { origin } = new URL(url);
    // Cookies go to another origin only as the page sends them there.
    const isSharing = origin !== new URL(this.ready.documentUrl).origin && this.deps.recorder.hasSentCookies(origin);
    return JSON.stringify({ url: url + this.fragment, method, headers, credentials: isSharing ? "include" : "same-origin", ...(body === null ? {} : { body }) });
  }

  // --- The end ---

  /**
   * `Fetch.disable` lets go of what is paused. So first everything of ours is refused, the `fetch` is
   * aborted, and its end is waited for, as long as it takes: until then a redirect may still come.
   */
  private async close(): Promise<void> {
    const { page } = this.deps;
    const { document } = this.ready;
    this.isStopping = true;
    this.refuseHeld();
    while (!this.isOver) {
      await page.abort(document, this.id).catch(() => undefined);
      const state = await page.state(document, this.id, null).catch(() => undefined);
      if (state === null) {
        await sleep(GONE_MS);
        break;
      }
      if (state?.isSettled === true) {
        break;
      }
      await sleep(POLL_MS);
    }
    this.refuseHeld();
    await Promise.all(this.running);
    void page.forget(document, this.id).catch(() => undefined);
    await this.disable();
    this.end();
  }

  /** Once only: a later request may have turned it on again. */
  private async disable(): Promise<void> {
    if (this.isIntercepting) {
      this.isIntercepting = false;
      this.unpark();
      this.held.clear();
      await this.deps.protocol.send("Fetch.disable").catch(() => undefined); // Then DevTools is gone, and interception with it.
    }
  }

  /** Whose they are is not known yet: ours may be among them. */
  private refuseHeld(): void {
    for (const pause of [...this.held.values()]) {
      this.refuse(pause);
    }
  }

  // --- The pauses ---

  private paused(pause: Pause): void {
    const { networkId, request, redirectedRequestId } = pause;
    const isMarked = request.urlFragment === this.fragment;
    if (networkId === undefined) {
      this.refuse(pause, isMarked ? "the browser did not tell which request this is" : undefined);
    } else if (networkId === this.networkId) {
      // A redirect, whatever its fragment: the site can replace that.
      this.isRedirected = true;
      this.settlePause(pause, this.refusalOf(pause));
    } else if (request.method === "OPTIONS") {
      if (isMarked) {
        this.preflight(pause);
      } else {
        void this.unmarkedOptions(pause, networkId);
      }
    } else if (!isMarked) {
      this.goOn(pause); // The page's own.
    } else if (this.networkId !== null || redirectedRequestId !== undefined) {
      this.refuse(pause, "the browser sent the request in a way that cannot be followed");
    } else {
      this.networkId = networkId;
      void this.first(pause, networkId);
    }
  }

  /** The request itself, before it leaves for the first time. */
  private async first(pause: Pause, networkId: string): Promise<void> {
    this.held.set(pause.requestId, pause);
    this.isParking = this.changes && !this.isStopping;
    const isSame = await this.isApproved(pause, networkId).catch(() => false);
    const isOnce = !isSame || !this.changes || (await this.hasNewConnection(networkId).catch(() => false));
    if (!this.held.has(pause.requestId)) {
      return; // Refused meanwhile.
    }
    if (!isSame) {
      this.refuse(pause, "the request was not the approved one any more");
    } else if (!isOnce) {
      this.refuse(pause, "the browser cannot make sure that it is sent only once");
    } else if (this.isStopping) {
      this.refuse(pause);
    } else {
      this.hasLeft = true; // Before the command: were it to fail, the request may have left all the same.
      this.command("Fetch.continueRequest", pause);
      if (this.isParking) {
        this.parkingTimer = setTimeout(() => {
          this.late();
        }, HEADERS_MS);
      }
    }
  }

  /** Makes sure that a write leaves on a new connection, as far as the requests of this page go. `false`: it may not. */
  private async hasNewConnection(networkId: string): Promise<boolean> {
    const { origin } = new URL(this.request.url);
    const until = Date.now() + CONNECT_MS;
    // Those let go before: with a connection by now, theirs is an old one.
    const isWaiting = (): boolean =>
      this.connecting.isAny(origin, new Set([networkId, ...[...this.parked, ...this.held.values()].flatMap((pause) => pause.networkId ?? [])]));
    while (isWaiting()) {
      if (this.isStopping || Date.now() >= until) {
        return false;
      }
      await this.awake(until - Date.now());
    }
    await this.deps.renewConnections();
    return true;
  }

  private async isApproved({ request }: Pause, networkId: string): Promise<boolean> {
    const { url, method, headers, body } = this.request;
    const paused = new Map(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]));
    if (request.url !== url || request.method !== method || Object.entries(headers).some(([name, value]) => paused.get(name) !== value)) {
      return false;
    }
    let told = request.postData;
    if (told === undefined && request.hasPostData === true) {
      ({ postData: told } = (await this.deps.protocol.send("Network.getRequestPostData", { requestId: networkId })) as { postData?: string });
      if (told === undefined) {
        return false;
      }
    }
    return (told ?? "") === (body ?? "");
  }

  /** A CORS preflight for our request. It holds no value, but its address does say something. */
  private preflight(pause: Pause): void {
    const isFirst = !this.hasLeft && pause.request.url === this.request.url;
    const refusal = isFirst ? null : this.hasLeft ? this.refusalOf(pause, "GET") : "to an address that was not approved";
    this.settlePause(pause, refusal);
  }

  private async unmarkedOptions(pause: Pause, networkId: string): Promise<void> {
    this.held.set(pause.requestId, pause);
    const until = Date.now() + INITIATOR_MS;
    while (!this.initiators.has(networkId) && this.held.has(pause.requestId) && Date.now() < until) {
      await this.awake(until - Date.now());
    }
    if (!this.held.has(pause.requestId)) {
      return; // Refused meanwhile.
    }
    const initiator = this.initiators.get(networkId);
    if (initiator === undefined || (initiator.type === "preflight" && initiator.requestId === undefined)) {
      this.refuse(pause);
    } else if (initiator.type === "preflight" && initiator.requestId === this.networkId) {
      this.preflight(pause);
    } else {
      this.goOn(pause);
    }
  }

  private refusalOf({ request }: Pause, method = request.method): string | null {
    const { accounts } = this.options;
    return hopRefusal(this.request.url, { method, url: request.url }, { pageUrl: this.ready.documentUrl, accounts, isAllowed: (url) => this.deps.isAllowed(url) });
  }

  /** Lets a pause of ours go on, unless there is a reason not to follow the redirect it is. */
  private settlePause(pause: Pause, refusal: string | null): void {
    if (refusal !== null) {
      this.refuse(pause, `the site redirects ${refusal}, which was not followed`, isSignInAddress(pause.request.url) ? SignInRedirect : null);
    } else if (this.isStopping) {
      this.refuse(pause);
    } else {
      this.command("Fetch.continueRequest", pause);
    }
  }

  private refuse(pause: Pause, reason?: string, cause: Flight["cause"] = null): void {
    this.command("Fetch.failRequest", pause);
    if (reason !== undefined) {
      this.fail(reason, cause);
    }
  }

  private command(method: "Fetch.continueRequest" | "Fetch.failRequest", { requestId }: Pause): void {
    this.held.delete(requestId);
    const params = method === "Fetch.failRequest" ? { requestId, errorReason: "BlockedByClient" } : { requestId };
    const running: Promise<void> = this.deps.protocol
      .send(method, params)
      .then(
        () => undefined,
        () => {
          this.isBroken = true;
        },
      )
      .finally(() => this.running.delete(running));
    this.running.add(running);
  }

  /** The page may have given up on it meanwhile: that is its own affair. */
  private goOn(pause: Pause): void {
    const { requestId } = pause;
    this.held.delete(requestId);
    if (this.isParking && (!this.isLate || isOwnSite(pause.request.url, this.request.url))) {
      this.parked.push(pause);
      if (this.isLate) {
        this.fail("the request did not get a connection in time");
      }
      this.wake();
      return;
    }
    void this.deps.protocol.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
  }

  private unpark(): void {
    clearTimeout(this.parkingTimer);
    this.isParking = false;
    this.release();
  }

  /**
   * The headers of the write do not leave: the page is not to wait for as long as the write may take. What
   * goes to another site cannot give it a used connection, and goes on. For the rest, the write is given up
   * first, and its end lets them go: while it waits for a connection, it could take one of theirs.
   */
  private late(): void {
    this.isLate = true;
    this.release();
  }

  private release(): void {
    const { parked } = this;
    this.parked = [];
    for (const pause of parked) {
      this.goOn(pause);
    }
  }

  // --- Waiting ---

  private wake(): void {
    for (const wake of [...this.wakes]) {
      wake();
    }
  }

  /** Waits until something happens, for `ms` at most. */
  private async awake(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    let wake = (): void => undefined;
    await new Promise<void>((resolve) => {
      wake = resolve;
      this.wakes.add(wake);
      timer = setTimeout(resolve, ms);
    });
    clearTimeout(timer);
    this.wakes.delete(wake);
  }
}
