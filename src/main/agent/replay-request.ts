/**
 * Sends the requests of a replay from the page, through the same {@link Gate} as the agent's. The
 * file only says where the page keeps its secrets, so the page is given time to have them.
 */

import { decide } from "../../shared/agent-policy";
import { DEFAULT_ANSWER_MS, type RequestStep } from "../../shared/library";
import { answerTypeOf, asksPassword, hasGraphqlErrors, isSignInAddress, type RequestSpec } from "../../shared/request";
import { endOfChange, mayChange } from "../../shared/request-policy";
import { SILENCE_MS } from "../../shared/stream";
import { NetworkError, Refusal, SignInRedirect, UncertainError } from "./errors";
import { type Gate, type RunControl, StoppedError, TabClosedError } from "./gate";
import { canKeep, jsonOf, KeptAnswers, valuesAt } from "./kept-answers";
import { type Action, isSameLook, type Look, visible } from "./look";
import type { Answer } from "./page-network";
import { Clock, PartialError, SignInError, UsedError } from "./replay-wait";

interface RequestDeps {
  readonly gate: Gate;
  readonly run: RunControl;
  /** Throws when the page may not be the one that was recorded. */
  readonly checkPage: () => Promise<void>;
  /** Keeps what was read, for the result. */
  readonly read: (name: string, text: string) => void;
}

const POLL_MS = 250;
/** Before the second try of a read. */
const RETRY_MS = 1000;
const LATE = "the answer had not ended in time: only a part of it was read";
const TOO_LONG = "what was to be read is too long: its end is missing";
const SILENT = `the site sent nothing more for ${String(SILENCE_MS / 1000)} seconds, and did not say that it was over`;
const NOT_JSON = "the answer is not the JSON that was expected";
const NOT_A_PAGE = "the site gave a web page, not the data that was expected";
const NOT_JUST_DATA = "the answer is not the web page that was expected";
const GRAPHQL_ERRORS = "the site answered with GraphQL errors";
const UNCHECKED = "the page stores too much to find all its secrets in the answer: nothing of it was kept";
const UNREADABLE = "the answer cannot be shown";

/** Whether nothing can go on after this error. */
function isEnd(error: unknown): boolean {
  return error instanceof StoppedError || error instanceof TabClosedError || error instanceof UsedError;
}

export class RequestReplay {
  private readonly answers = new KeptAnswers();

  constructor(private readonly deps: RequestDeps) {}

  /** `name`: what the whole answer is read under, when the step extracts nothing. */
  async send(step: RequestStep, name: string): Promise<void> {
    const { gate } = this.deps;
    const { request, extract, stream } = step;
    const { endMarker, timeoutMs } = stream ?? { endMarker: null, timeoutMs: DEFAULT_ANSWER_MS };
    await this.waitForPage(request);
    const call: Action = { name: "request", request, extract, endMarker, timeoutMs };
    const look = await gate.pass(call, () => undefined, () => this.look(request));
    const changes = mayChange(request, look.facts.pageUrl, look.facts.accounts);
    const answer = await this.answerTo(look, request, changes, { endMarker, timeoutMs });
    const end = changes ? endOfChange(answer, hasGraphqlErrors(request, jsonOf(answer.text))) : null;
    if (end !== null && end !== "done") {
      gate.doubt(look);
    }
    try {
      // First, also when the end is in doubt: what came is kept.
      await this.take(step, name, look, answer);
    } catch (error) {
      if (end === null || end === "refused") {
        throw error;
      }
      // The site took the change: that its answer is not the one expected does not undo it.
      const doubt = this.doubted(look);
      throw error instanceof StoppedError ? error : doubt;
    }
    if (end === "uncertain") {
      throw this.doubted(look);
    }
  }

  private async look(request: RequestSpec): Promise<Look> {
    const { gate, checkPage } = this.deps;
    await checkPage();
    const driver = gate.driver();
    return gate.lookAtRequest(driver, await driver.network.prepare(request, this.answers.all));
  }

  /**
   * Waits until the page was seen sending this request and its secrets, for a while: many pages ask
   * for their token once loaded. After that the gate asks the user, or the request fails for good.
   */
  private async waitForPage(request: RequestSpec): Promise<void> {
    const { gate, run } = this.deps;
    const clock = new Clock();
    while (clock.left > 0 && !this.isHopeless(request)) {
      try {
        const { facts } = await gate.undisturbed(() => clock.count(() => this.look(request)));
        const decision = decide(facts);
        // Any other question is asked whatever the page sends.
        if (decision.verdict !== "ask" || (decision.reason !== "unseen-request" && decision.reason !== "unseen-reference")) {
          return;
        }
      } catch (error) {
        if (isEnd(error)) {
          throw error;
        }
        // A reference may still come. If it does not, the gate's own look fails in the same way.
      }
      await clock.count(() => run.sleep(POLL_MS));
    }
  }

  /** The answer of the site, from a second try when the first one failed and changed nothing. */
  private async answerTo(look: Look, request: RequestSpec, changes: boolean, wait: { readonly endMarker: string | null; readonly timeoutMs: number }): Promise<Answer> {
    const { gate, run } = this.deps;
    const { accounts } = look.facts;
    const attempt = async (one: Look): Promise<Answer | NetworkError> => {
      let answer: Answer | null = null;
      try {
        await gate.send(one, async ({ network }) => {
          answer = await network.send(one.token ?? "", { ...wait, signal: run.signal, accounts });
        });
      } catch (error) {
        if (changes && !(error instanceof Refusal)) {
          throw this.doubted(one);
        }
        if (error instanceof SignInRedirect) {
          throw new SignInError();
        }
        if (error instanceof NetworkError) {
          return error;
        }
        throw error;
      }
      return answer as unknown as Answer;
    };
    // The user agreed to one try. What changes something is sent once, whoever allowed it.
    const isFree = !changes && decide(look.facts).verdict === "allow";
    const first = await attempt(look);
    const isDown = first instanceof NetworkError || first.status >= 500;
    if (changes && isDown) {
      throw this.doubted(look);
    }
    const again = isDown && isFree ? await this.lookAgain(look, request) : null;
    const last = again === null ? first : await attempt(again);
    if (last instanceof NetworkError) {
      throw last;
    }
    return last;
  }

  private doubted(look: Look): UncertainError {
    this.deps.gate.doubt(look);
    return new UncertainError("the result is unknown");
  }

  /** The same request once more, if it still needs no approval. `null`: the first result stands. */
  private async lookAgain(before: Look, request: RequestSpec): Promise<Look | null> {
    const { gate, run } = this.deps;
    await run.sleep(RETRY_MS);
    try {
      const now = await gate.undisturbed(() => this.look(request));
      return decide(now.facts).verdict === "allow" && isSameLook(before, now) ? now : null;
    } catch (error) {
      if (isEnd(error)) {
        throw error;
      }
      return null;
    }
  }

  /** Keeps what the step reads in an answer, or throws what is wrong with it. */
  private async take(step: RequestStep, name: string, { driver, facts }: Look, answer: Answer): Promise<void> {
    const json = step.answer === "json" ? jsonOf(answer.text) : undefined;
    const found = valuesAt(json, step.extract);
    // First of all: even a status tells something of the account.
    const shown = await this.deps.gate.checkedRead(
      (current) => (driver ?? current).network.shown(answer, found.map(({ text }) => text)),
      () => [facts.pageUrl ?? "", answer.url],
    );
    const { status, url, text, end, isCut } = answer;
    if (status === 401 || (url !== step.request.url && isSignInAddress(url) && !isSignInAddress(step.request.url))) {
      throw new SignInError();
    }
    if (status < 200 || status > 299) {
      throw new Error(`the site answered with status ${String(status)}`);
    }
    checkType(step, answer);
    if (hasGraphqlErrors(step.request, jsonOf(text))) {
      throw new Error(GRAPHQL_ERRORS);
    }
    if (!shown.isMaskComplete) {
      throw new Error(UNCHECKED);
    }
    const isWhole = !isCut && (end === "closed" || end === "marker");
    if (isWhole && step.answer === "json" && json === undefined) {
      throw new Error(NOT_JSON);
    }
    const absent = found.find(({ value }) => value === undefined);
    if (isWhole && absent !== undefined) {
      throw new Error(`the answer has nothing at ${visible(absent.path)}`);
    }
    // What came is kept, whatever is missing.
    const read = step.extract.length === 0 ? [{ name, shown }] : found.flatMap(({ as, value }, index) => (value === undefined ? [] : [{ name: as, shown: shown.values[index] }]));
    for (const one of read) {
      if (typeof one.shown?.text === "string") {
        this.deps.read(one.name, one.shown.text);
      }
    }
    if (read.some((one) => typeof one.shown?.text !== "string")) {
      throw new Error(shown.note === null ? UNREADABLE : `${UNREADABLE}: ${shown.note}`);
    }
    if (isCut || read.some((one) => one.shown?.isCut === true)) {
      throw new Error(TOO_LONG);
    }
    if (!isWhole) {
      throw end === "timeout" ? new Error(LATE) : new PartialError(SILENT);
    }
    for (const { as, value, text: kept } of found) {
      if (canKeep(value, answer)) {
        this.answers.keep(as, kept, url);
      }
    }
  }

  /** Whether the request needs an answer that was not kept, or that may not go there: waiting changes nothing. */
  private isHopeless({ url, holes }: RequestSpec): boolean {
    const { origin } = new URL(url);
    return holes.some((hole) => "value" in hole && hole.value.ref === "answer" && this.answers.all.get(hole.value.name)?.origin !== origin);
  }
}

/** Signed out, or in trouble, many sites give a page with a status that says all is well. */
function checkType({ answer }: RequestStep, { contentType, text }: Answer): void {
  const isPage = answerTypeOf(contentType, text) === "html";
  if (isPage && asksPassword(text)) {
    throw new SignInError();
  }
  if (isPage !== (answer === "html")) {
    throw new Error(isPage ? NOT_A_PAGE : NOT_JUST_DATA);
  }
}
