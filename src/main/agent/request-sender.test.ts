import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseRequest, type RequestRef, type ResolvedRequest } from "../../shared/request";
import { NetworkError, Refusal, SignInRedirect, UncertainError } from "./errors";
import type { Frame } from "./frames";
import type { RequestState } from "./page-library";
import { type Answer, type Answers, RequestSender, type SenderDeps, type SendOptions } from "./request-sender";

const SITE = "https://shop.example.com";
const PAGE = `${SITE}/app`;
const API = `${SITE}/api/list`;
const TOKEN = "csrf-83ab6d20c4";
const META = { ref: "meta", name: "csrf-token" } as const;
const FRAME = { frameId: "main" } as Frame;

interface Pause {
  readonly requestId: string;
  readonly networkId?: string;
  readonly redirectedRequestId?: string;
  readonly request: { url: string; method: string; headers: Record<string, string>; urlFragment?: string; postData?: string; hasPostData?: boolean };
}

/** The browser and the page, as far as the sender sees them. What leaves for the network is in `left`. */
class FakeBrowser implements SenderDeps {
  readonly log: string[] = [];
  readonly left: string[] = [];
  /** Where the site redirects to, one after the other. */
  hops: string[] = [];
  /** Changes the pause of the request before it is told. `null`: no pause. */
  alter: (pause: Pause) => Pause | null = (pause) => pause;
  /** Called when a command comes, before it is done. */
  before: (method: string) => void | Promise<void> = () => undefined;
  /** Whether the site answers what reached it. */
  answers = true;
  meta: string | null = TOKEN;
  postData: string | null = null;
  url = PAGE;
  isCurrentDocument = true;
  blocked: "blocklist" | "ads" | null = null;
  accounts: readonly string[] = [];
  /** `origin place value`, as the page sent them. */
  seen = new Set<string>();
  sentHeaders = new Map<string, string>();
  cookieOrigins = new Set<string>();
  /** What the site answers with. */
  status = 200;
  request: (ResolvedRequest & { credentials: string }) | null = null;
  state: RequestState | null = null;
  text = '{"list":[1]}';
  /** Times the page was asked how far the request is. */
  polls = 0;
  sender!: RequestSender;
  private readonly waiting = new Map<string, { readonly url: string; readonly resume: () => void }>();
  private isOn = false;
  private count = 0;
  private fragment = "";

  readonly recorder: SenderDeps["recorder"] = {
    hasSent: () => true,
    lastHeader: (origin, name) => this.sentHeaders.get(`${origin} ${name}`) ?? null,
    hasSentValue: (value, origin, at) => this.seen.has(`${origin} ${at} ${value}`),
    hasSentCookies: (origin) => this.cookieOrigins.has(origin),
  };

  readonly protocol = {
    send: async (method: string, params: object = {}): Promise<unknown> => {
      this.log.push(method);
      await this.before(method);
      const { requestId = "" } = params as { requestId?: string };
      switch (method) {
        case "Fetch.enable":
          this.isOn = true;
          break;
        case "Fetch.disable":
          // What the real one does: all that is paused leaves.
          this.isOn = false;
          for (const id of [...this.waiting.keys()]) this.leave(id);
          break;
        case "Fetch.continueRequest":
          this.leave(requestId);
          break;
        case "Fetch.failRequest":
          if (!this.waiting.delete(requestId)) throw new Error("Invalid InterceptionId.");
          if (requestId.startsWith("own")) this.settle({ isFailed: true });
          break;
        case "Network.getRequestPostData":
          if (this.postData === null) throw new Error("No post data available for the request");
          return { postData: this.postData };
      }
      return {};
    },
  };

  readonly page: SenderDeps["page"] = {
    current: () => Promise.resolve({ document: FRAME, url: this.url, pageText: "" }),
    isCurrent: () => Promise.resolve(this.isCurrentDocument),
    reference: (_document, kind, name) => Promise.resolve(kind === "meta" && (name === "csrf-token" || name === "cart") ? this.meta : null),
    begin: (_document, _id, json) => {
      this.log.push("begin");
      const { url, ...request } = JSON.parse(json) as ResolvedRequest & { credentials: string };
      const [address = "", nonce = ""] = url.split("#");
      this.fragment = `#${nonce}`;
      this.request = { ...request, url: address };
      this.state = { status: null, url: "", contentType: "", isCut: false, isSettled: false, isFailed: false, length: 0, tail: "" };
      this.go(address, request.method, null);
      return Promise.resolve();
    },
    state: (_document, _id, from) => {
      this.polls += 1;
      const text = this.state?.status === null ? "" : this.text;
      return Promise.resolve(this.state === null ? null : { ...this.state, length: text.length, tail: from === null ? "" : text.slice(from) });
    },
    text: () => Promise.resolve(this.text),
    abort: () => {
      this.log.push("abort");
      this.settle({ isFailed: true });
      return Promise.resolve();
    },
    forget: () => Promise.resolve(),
  };

  isAllowed(url: string): boolean {
    return url.startsWith("https://");
  }
  blocks(): "blocklist" | "ads" | null {
    return this.blocked;
  }
  pageUrl(): string {
    return this.url;
  }
  async renewConnections(): Promise<void> {
    this.log.push("renew");
    await this.before("renew");
  }

  /** The method a redirect is followed with. */
  hopMethod: string | null = null;

  /** The browser is about to fetch an address for our request. */
  go(url: string, method: string, after: string | null): void {
    const requestId = `own-${String(++this.count)}`;
    const { headers = {}, body = null } = this.request ?? {};
    const pause = this.alter({
      requestId,
      networkId: "net-own",
      ...(after === null ? {} : { redirectedRequestId: after }),
      request: { url, method, headers: { ...headers }, urlFragment: this.fragment, ...(body === null ? {} : { postData: body, hasPostData: true }) },
    });
    if (pause !== null) {
      this.pause(pause, () => {
        const next = this.hops.shift();
        if (next !== undefined) {
          this.go(next, this.hopMethod ?? method, requestId);
        } else if (this.answers) {
          this.answer(url, { status: this.status });
        }
      });
    }
  }

  answer(url = API, more: Partial<RequestState> = {}): void {
    this.settle({ status: 200, url, contentType: "application/json", ...more });
  }

  pause(pause: Pause, resume: () => void = () => undefined): void {
    this.waiting.set(pause.requestId, { url: `${pause.request.method} ${pause.request.url}`, resume });
    if (this.isOn) {
      queueMicrotask(() => {
        this.sender.onEvent("Fetch.requestPaused", pause, "");
      });
    } else {
      this.leave(pause.requestId);
    }
  }

  /** The protocol tells who started a request. */
  told(requestId: string, initiator: object, method = "OPTIONS"): void {
    this.sender.onEvent("Network.requestWillBeSent", { requestId, initiator, request: { method } }, "");
  }

  get isIntercepting(): boolean {
    return this.isOn;
  }

  private leave(requestId: string): void {
    const paused = this.waiting.get(requestId);
    if (paused === undefined) throw new Error("Invalid InterceptionId.");
    this.waiting.delete(requestId);
    this.left.push(paused.url);
    paused.resume();
  }

  private settle(more: Partial<RequestState>): void {
    if (this.state !== null && !this.state.isSettled) this.state = { ...this.state, isSettled: true, ...more };
  }
}

let browser: FakeBrowser;
let sender: RequestSender;
let stop: AbortController;
let known: Set<string>;
let learned: [string, RequestRef][];
const learn = (value: string, ref: RequestRef): void => {
  learned.push([value, ref]);
};

beforeEach(() => {
  browser = new FakeBrowser();
  sender = new RequestSender(browser);
  browser.sender = sender;
  stop = new AbortController();
  known = new Set();
  learned = [];
});
afterEach(() => {
  vi.useRealTimers();
});

const at = (place: string, value: RequestRef = META): object => ({ at: place, value });
const WITH_TOKEN = { headers: { "x-csrf-token": "" }, holes: [at("/headers/x-csrf-token")] };
const prepare = (request: object = {}, answers: Answers = new Map()): ReturnType<RequestSender["prepare"]> =>
  sender.prepare(parseRequest({ method: "GET", url: API, ...request }), answers, (value) => Promise.resolve(known.has(value)));
const options = (more: Partial<SendOptions> = {}): SendOptions => ({ timeoutMs: 5000, endMarker: null, signal: stop.signal, accounts: browser.accounts, ...more });
const send = async (request: object = {}, more: Partial<SendOptions> = {}): Promise<Answer> => sender.send((await prepare(request)).token, options(more), learn);
const failureOf = async (work: Promise<unknown>): Promise<Error> => work.then(() => new Error("it did not fail"), (error: unknown) => error as Error);
/** A pause that tells there is a body, and not which one. */
const withoutBody = ({ request: { url, method, headers, urlFragment = "" }, ...pause }: Pause): Pause => ({ ...pause, request: { url, method, headers, urlFragment, hasPostData: true } });
const POST = { method: "POST", body: { type: "json", value: { a: 1 } } };

describe("a read", () => {
  it("is sent and gives its answer", async () => {
    expect(await send({ headers: { accept: "application/json" } })).toEqual({ status: 200, url: API, contentType: "application/json", text: '{"list":[1]}', end: "closed", isCut: false });
    expect(browser.left).toEqual([`GET ${API}`]);
    expect(browser.log).toEqual(["Fetch.enable", "begin", "Fetch.continueRequest", "Fetch.disable"]);
  });

  it("a token serves once", async () => {
    const { token } = await prepare();
    await sender.send(token, options(), learn);
    expect((await failureOf(sender.send(token, options(), learn))).message).toContain("was not checked");
    expect(browser.left).toHaveLength(1);
  });

  it("a second send waits for the first", async () => {
    browser.answers = false;
    const first = send();
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    browser.answers = true;
    const second = send({ url: `${API}?second` });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(browser.left).toHaveLength(1);
    browser.answer();
    await Promise.all([first, second]);
    expect(browser.left).toEqual([`GET ${API}`, `GET ${API}?second`]);
  });

  it("sends cookies to another origin only when the page did", async () => {
    const url = "https://api.example.com/list";
    await send({ url });
    expect(browser.request?.credentials).toBe("same-origin");
    browser.cookieOrigins.add("https://api.example.com");
    await send({ url });
    expect(browser.request?.credentials).toBe("include");
  });

  it("a page that changed since it was prepared sends nothing", async () => {
    const { token } = await prepare();
    browser.isCurrentDocument = false;
    expect((await failureOf(sender.send(token, options(), learn))).message).toBe("the page changed: nothing was sent");
    expect(browser.log).toEqual([]);
  });

  it.each([["ads", "ad blocker"], ["blocklist", "blocklist"]] as const)("an address the ad engine blocks is not sent, nor a listed one: %s", async (by, words) => {
    browser.blocked = by;
    const { message } = await failureOf(send());
    expect(message).toContain(words);
    expect(message).toContain("nothing was sent");
    expect(browser.log).toEqual([]);
  });

  it("one the browser stops before any pause was not sent", async () => {
    browser.alter = () => {
      browser.page.abort(FRAME, "").catch(() => undefined);
      return null;
    };
    expect((await failureOf(send())).message).toContain("nothing was sent");
    expect(browser.isIntercepting).toBe(false);
  });

  it("an answer without a pause is no success", async () => {
    browser.alter = () => {
      browser.answer();
      return null;
    };
    const error = await failureOf(send());
    expect(error.message).toContain("without being seen to leave");
    expect(error.message).not.toContain("nothing was sent");
  });

  it("ends at its marker, and at its time with what came", async () => {
    browser.answers = false;
    const marked = send({}, { endMarker: "[DONE]" });
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    browser.text = "data: one [DO";
    browser.answer(API, { isSettled: false });
    await new Promise((resolve) => setTimeout(resolve, 400));
    browser.text += "NE]\n\n"; // Cut between two looks.
    expect(await marked).toMatchObject({ end: "marker", text: "data: one [DONE]\n\n" });
    browser.text = "data: one";
    const late = send({}, { timeoutMs: 300 });
    await vi.waitFor(() => { expect(browser.left).toHaveLength(2); });
    browser.answer(API, { isSettled: false });
    expect(await late).toMatchObject({ end: "timeout", text: "data: one" });
  });
});

describe("a streamed answer", () => {
  /** Starts one whose headers came. */
  async function streaming(more: Partial<SendOptions> = {}): Promise<{ readonly answer: Promise<Answer>; readonly state: () => string }> {
    vi.useFakeTimers();
    browser.answers = false;
    browser.text = "";
    const answer = send({}, { timeoutMs: 60_000, ...more });
    let state = "open";
    answer.then(() => (state = "over"), () => (state = "failed"));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    browser.answer(API, { isSettled: false, contentType: "text/event-stream" });
    return { answer, state: () => state };
  }

  it("is a part once the site is silent for 3 seconds, which starts at the first chunk", async () => {
    const { answer, state } = await streaming();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(state()).toBe("open");
    for (const chunk of ["one ", "two ", "three"]) {
      browser.text += chunk;
      await vi.advanceTimersByTimeAsync(2500);
    }
    expect(state()).toBe("open");
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answer).toMatchObject({ end: "silent", text: "one two three" });
  });

  it("is looked at every 250 ms, and the interception is off meanwhile", async () => {
    const { answer } = await streaming();
    await vi.advanceTimersByTimeAsync(1000);
    expect(browser.isIntercepting).toBe(false);
    const { polls } = browser;
    await vi.advanceTimersByTimeAsync(2500);
    expect(browser.polls - polls).toBe(10);
    stop.abort();
    await failureOf(answer);
  });

  it("ends at its time while chunks still come, with what came", async () => {
    const { answer } = await streaming({ timeoutMs: 10_000 });
    for (let index = 0; index < 11; index++) {
      browser.text += "x";
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(await answer).toMatchObject({ end: "timeout", text: expect.stringMatching(/^x{8,}/u) as string });
  });

  it("is not silent while the page is too busy to read it", async () => {
    const { answer, state } = await streaming();
    browser.text = "one";
    await vi.advanceTimersByTimeAsync(1000);
    const working = { ...browser.page };
    Object.assign(browser.page, { state: () => new Promise((_resolve, reject) => setTimeout(() => { reject(new Error("no answer")); }, 5000)) });
    await vi.advanceTimersByTimeAsync(5500);
    Object.assign(browser.page, working);
    await vi.advanceTimersByTimeAsync(5000); // The look under way ends, and the page reads again.
    expect(state()).toBe("open");
    await vi.advanceTimersByTimeAsync(3500);
    expect(await answer).toMatchObject({ end: "silent" });
  });

  it("gives what came when the page is busy at the end of its time, after one last look", async () => {
    const { answer } = await streaming({ timeoutMs: 4000 });
    browser.text = "one";
    await vi.advanceTimersByTimeAsync(1000);
    const working = { ...browser.page };
    const busy = (): Promise<never> => new Promise((_resolve, reject) => setTimeout(() => { reject(new Error("no answer")); }, 5000));
    let isTextBusy = true;
    const text = (): Promise<string> => {
      if (!isTextBusy) return Promise.resolve(browser.text);
      isTextBusy = false;
      return busy();
    };
    Object.assign(browser.page, { state: busy, text });
    await vi.advanceTimersByTimeAsync(3000);
    Object.assign(browser.page, { ...working, text });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await answer).toMatchObject({ end: "timeout", text: "one" });
  });

  it("fails when the page does not answer that last look either", async () => {
    const { answer } = await streaming({ timeoutMs: 2000 });
    const failed = failureOf(answer);
    Object.assign(browser.page, { state: () => Promise.reject(new Error("no answer")) });
    await vi.advanceTimersByTimeAsync(9000);
    expect((await failed).message).toContain("does not respond");
  });

  it("that did not close is aborted, again if the page was busy, before another request goes", async () => {
    const { answer } = await streaming({ endMarker: "[DONE]" });
    const working = { ...browser.page };
    let aborts = 0;
    Object.assign(browser.page, {
      abort: () => (++aborts < 3 ? Promise.reject(new Error("no answer")) : working.abort(FRAME, "")),
      forget: () => Promise.reject(new Error("no answer")),
    });
    browser.text = "one [DONE]";
    await vi.advanceTimersByTimeAsync(1000);
    expect(await answer).toMatchObject({ end: "marker" });
    expect(aborts).toBe(3);
    expect(browser.state?.isSettled).toBe(true);
  });

  it("Stop aborts it within one look", async () => {
    const { answer } = await streaming();
    browser.text = "one";
    await vi.advanceTimersByTimeAsync(1000);
    const failed = failureOf(answer);
    const since = Date.now();
    stop.abort();
    await vi.waitFor(() => { expect(browser.log).toContain("abort"); });
    expect(Date.now() - since).toBeLessThan(250);
    await vi.advanceTimersByTimeAsync(200);
    expect((await failed).message).toContain("stopped");
  });

  it("so does closing the tab", async () => {
    const { answer } = await streaming();
    const failed = failureOf(answer);
    const stopping = sender.stop();
    expect(stopping).not.toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    await stopping;
    expect(browser.log).toContain("abort");
    expect((await failed).message).toContain("stopped");
  });

  it("one that breaks is no part of an answer, unless its marker came", async () => {
    const { answer } = await streaming({ endMarker: "[DONE]" });
    browser.text = "one";
    const failed = failureOf(answer);
    browser.page.abort(FRAME, "").catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
    expect((await failed).message).toContain("cut before its end");
    vi.useRealTimers();
    browser.left.length = 0;
    const marked = await streaming({ endMarker: "[DONE]" });
    browser.text = "one [DONE]";
    browser.page.abort(FRAME, "").catch(() => undefined);
    await vi.advanceTimersByTimeAsync(500);
    expect(await marked.answer).toMatchObject({ end: "marker" });
  });
});

describe("what is paused", () => {
  it.each<[string, (pause: Pause) => Pause]>([
    ["the address", (pause) => ({ ...pause, request: { ...pause.request, url: `${API}?more` } })],
    ["the method", (pause) => ({ ...pause, request: { ...pause.request, method: "PUT" } })],
    ["a header", (pause) => ({ ...pause, request: { ...pause.request, headers: { ...pause.request.headers, "X-A": "2" } } })],
    ["a header left out", (pause) => ({ ...pause, request: { ...pause.request, headers: {} } })],
    ["the body", (pause) => ({ ...pause, request: { ...pause.request, postData: '{"a":2}' } })],
  ])("a paused request that differs from the approved one is not continued: %s", async (_name, alter) => {
    browser.alter = alter;
    const { message } = await failureOf(send({ ...POST, headers: { "x-a": "1" } }));
    expect(message).toContain("nothing was sent");
    expect(browser.left).toEqual([]);
  });

  it("a header is the same whatever the case of its name", async () => {
    browser.alter = (pause) => ({ ...pause, request: { ...pause.request, headers: { "X-A": "1" } } });
    await send({ headers: { "x-a": "1" } });
    expect(browser.left).toHaveLength(1);
  });

  it("a body told but absent from the pause is never a match", async () => {
    browser.alter = withoutBody;
    expect((await failureOf(send(POST))).message).toContain("nothing was sent");
    browser.postData = '{"a":2}';
    expect((await failureOf(send(POST))).message).toContain("nothing was sent");
    expect(browser.left).toEqual([]);
    browser.postData = '{"a":1}';
    await send(POST);
    expect(browser.left).toEqual([`POST ${API}`]);
  });

  it("nor is a body that a read does not have", async () => {
    browser.alter = (pause) => ({ ...pause, request: { ...pause.request, hasPostData: true } });
    expect((await failureOf(send())).message).toContain("nothing was sent");
    expect(browser.left).toEqual([]);
  });

  it("a pause without networkId is refused", async () => {
    browser.alter = ({ requestId, request }) => ({ requestId, request });
    expect((await failureOf(send())).message).toContain("nothing was sent");
    expect(browser.left).toEqual([]);
  });

  it("the page's own requests are continued", async () => {
    browser.answers = false;
    const sending = send();
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    for (const urlFragment of [undefined, "#chipper-guess"]) {
      browser.pause({ requestId: `page-${String(urlFragment)}`, networkId: "net-page", request: { url: `${SITE}/own`, method: "DELETE", headers: {}, ...(urlFragment === undefined ? {} : { urlFragment }) } });
    }
    await vi.waitFor(() => { expect(browser.left).toEqual([`GET ${API}`, `DELETE ${SITE}/own`, `DELETE ${SITE}/own`]); });
    browser.answer();
    await sending;
  });
});

describe("a redirect", () => {
  it("on the same origin is followed", async () => {
    browser.hops = [`${SITE}/api/page/2`];
    expect(await send()).toMatchObject({ status: 200, url: `${SITE}/api/page/2` });
  });

  it.each([
    ["the hop to another origin is refused before it leaves", "https://api.example.com/list", "to another site"],
    ["a hop to an address naming a change is refused", `${SITE}/items/7/delete`, "names a change"],
    ["a hop to this computer is refused", "http://127.0.0.1/", "not allowed"],
  ])("%s", async (_name, hop, words) => {
    browser.hops = [hop];
    const { message } = await failureOf(send());
    expect(message).toContain(words);
    expect(message).not.toContain("nothing was sent");
    expect(browser.left).toEqual([`GET ${API}`]);
    expect(browser.isIntercepting).toBe(false);
  });

  it("a hop is known by its networkId, whatever its fragment", async () => {
    browser.hops = ["https://api.example.com/list"];
    browser.alter = (pause) => (pause.redirectedRequestId === undefined ? pause : { ...pause, request: { ...pause.request, urlFragment: "#other" } });
    await failureOf(send());
    expect(browser.left).toEqual([`GET ${API}`]);
  });

  it("one that would repeat a write is refused, and the write is uncertain", async () => {
    browser.hops = [`${SITE}/api/other`];
    expect(await failureOf(send(POST))).toBeInstanceOf(UncertainError);
    expect(browser.left).toEqual([`POST ${API}`]);
  });
});

describe("a preflight", () => {
  const url = "https://api.example.com/list";
  const preflight = (requestId: string, networkId: string, address: string, urlFragment = "#other"): Pause => ({ requestId, networkId, request: { url: address, method: "OPTIONS", headers: {}, urlFragment } });

  /** Sends until the request left, without its answer. */
  async function under(): Promise<void> {
    browser.answers = false;
    void failureOf(send({ url }));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
  }

  it("of ours goes on to the approved address, and does not count as the request having left", async () => {
    browser.alter = (pause) => {
      browser.pause({ ...preflight("pre", "net-pre", url), request: { ...pause.request, method: "OPTIONS" } });
      return null;
    };
    const failed = failureOf(send({ url, method: "POST" }));
    await vi.waitFor(() => { expect(browser.left).toEqual([`OPTIONS ${url}`]); });
    await browser.page.abort(FRAME, "");
    const error = await failed;
    expect(error).not.toBeInstanceOf(UncertainError);
    expect(error.message).toContain("nothing was sent");
  });

  it("of ours to another address is refused", async () => {
    browser.alter = (pause) => {
      browser.pause({ ...pause, requestId: "own-pre", networkId: "net-pre", request: { ...pause.request, url: `${url}/other`, method: "OPTIONS" } });
      return null;
    };
    await failureOf(send({ url }));
    expect(browser.left).toEqual([]);
  });

  it("after a hop is known by its initiator", async () => {
    await under();
    browser.told("net-pre", { type: "preflight", requestId: "net-own" });
    browser.pause(preflight("own-pre", "net-pre", "https://evil.example.org/"));
    await vi.waitFor(() => { expect(browser.isIntercepting).toBe(false); });
    expect(browser.left).toEqual([`GET ${url}`]);
  });

  it("a preflight of the page is continued", async () => {
    await under();
    browser.told("net-pre", { type: "preflight", requestId: "net-page" });
    browser.pause(preflight("pre", "net-pre", "https://evil.example.org/"));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(2); });
    // An `OPTIONS` that a script sends.
    browser.told("net-script", { type: "script" });
    browser.pause(preflight("script", "net-script", "https://evil.example.org/"));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(3); });
    browser.answer(url);
  });

  it("is held until its initiator is known", async () => {
    await under();
    browser.pause(preflight("pre", "net-pre", "https://evil.example.org/"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(browser.left).toHaveLength(1);
    browser.told("net-pre", { type: "preflight", requestId: "net-page" });
    await vi.waitFor(() => { expect(browser.left).toHaveLength(2); });
    browser.answer(url);
  });

  it("is refused when its initiator stays unknown", async () => {
    await under();
    vi.useFakeTimers();
    browser.pause(preflight("pre", "net-pre", "https://evil.example.org/"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(browser.log.filter((method) => method === "Fetch.failRequest")).toHaveLength(1);
    expect(browser.left).toHaveLength(1);
    browser.answer(url);
  });
});

describe("stopping", () => {
  it("interception is turned off after a failure, once our pauses are refused and the fetch has settled", async () => {
    browser.hops = ["https://api.example.com/list"];
    await failureOf(send());
    const { log } = browser;
    expect(log.indexOf("Fetch.failRequest")).toBeGreaterThan(-1);
    expect(log.indexOf("abort")).toBeLessThan(log.indexOf("Fetch.disable"));
    expect(log.indexOf("Fetch.failRequest")).toBeLessThan(log.indexOf("Fetch.disable"));
    expect(browser.left).toEqual([`GET ${API}`]);
  });

  it("Stop with a hop paused refuses it before Fetch.disable", async () => {
    browser.hops = [`${SITE}/api/page/2`];
    browser.before = (method) => {
      // Stopped as the first one leaves: the hop comes after.
      if (method === "Fetch.continueRequest") stop.abort();
    };
    expect((await failureOf(send())).message).toContain("stopped");
    expect(browser.left).toEqual([`GET ${API}`]);
    expect(browser.isIntercepting).toBe(false);
  });

  it("Stop while the request is compared sends nothing", async () => {
    browser.alter = withoutBody;
    browser.postData = '{"a":1}';
    browser.before = async (method) => {
      if (method === "Network.getRequestPostData") {
        stop.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    await failureOf(send(POST));
    expect(browser.left).toEqual([]);
  });

  it("one request is over only with its answer read: the next one must not lose its interception", async () => {
    browser.answers = false;
    const first = failureOf(send({}, { timeoutMs: 2000 }));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    browser.answer(API, { isSettled: false });
    await vi.waitFor(() => { expect(browser.isIntercepting).toBe(false); });
    const second = send({ url: `${API}?second` });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(browser.log.filter((method) => method === "Fetch.enable")).toHaveLength(1);
    browser.answers = true;
    browser.page.abort(FRAME, "").catch(() => undefined);
    expect((await first).message).toContain("cut before its end");
    await second;
    expect(browser.log.filter((method) => method === "Fetch.disable")).toHaveLength(2);
  });

  it("a page that does not answer keeps the interception on, until it does", async () => {
    vi.useFakeTimers();
    browser.answers = false;
    const working = { ...browser.page };
    const sending = failureOf(send({}, { timeoutMs: 300 }));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    Object.assign(browser.page, { abort: () => Promise.reject(new Error("no answer")), state: () => Promise.reject(new Error("no answer")) });
    await vi.advanceTimersByTimeAsync(6000);
    // A redirect may still come: nobody can say that nothing was sent.
    expect((await sending).message).not.toContain("nothing was sent");
    expect(browser.isIntercepting).toBe(true);
    browser.go("https://api.example.com/", "GET", "own-1"); // A hop that comes only now.
    await vi.advanceTimersByTimeAsync(100);
    expect(browser.left).toHaveLength(1);
    Object.assign(browser.page, working);
    await vi.advanceTimersByTimeAsync(1000);
    expect(browser.isIntercepting).toBe(false);
    expect(browser.left).toHaveLength(1);
  });

  it("closing the tab stops what is on its way, and what waits", async () => {
    expect(sender.stop()).toBeNull();
    browser = new FakeBrowser();
    sender = new RequestSender(browser);
    browser.sender = sender;
    browser.answers = false;
    const first = failureOf(send());
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    const second = failureOf(send());
    await sender.stop();
    expect(browser.isIntercepting).toBe(false);
    expect((await first).message).toContain("stopped");
    expect((await second).message).toContain("nothing was sent");
    expect(browser.left).toHaveLength(1);
  });
});

describe("a write", () => {
  it("that gets no answer is uncertain once it left", async () => {
    browser.answers = false;
    const failed = failureOf(send(POST));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    await browser.page.abort(FRAME, "");
    expect(await failed).toBeInstanceOf(UncertainError);
  });

  it("a detach during a send leaves a write uncertain", async () => {
    browser.alter = () => {
      queueMicrotask(() => { sender.onEvent("Inspector.detached", {}, ""); });
      return null;
    };
    expect(await failureOf(send(POST))).toBeInstanceOf(UncertainError);
  });

  it("so does one that has not ended after a while, even if it was not seen to leave", async () => {
    vi.useFakeTimers();
    browser.alter = () => null;
    const sending = failureOf(send(POST, { timeoutMs: 300 }));
    Object.assign(browser.page, { abort: () => Promise.resolve() }); // The page does not let go of it.
    await vi.advanceTimersByTimeAsync(6000);
    expect(await sending).toBeInstanceOf(UncertainError);
  });

  it("and such a read is not told as not sent", async () => {
    vi.useFakeTimers();
    browser.alter = () => null;
    Object.assign(browser.page, { abort: () => Promise.resolve() });
    const sending = failureOf(send({}, { timeoutMs: 300 }));
    await vi.advanceTimersByTimeAsync(6000);
    expect((await sending).message).toContain("may have been sent");
  });

  it("so does an answer without a pause", async () => {
    browser.alter = () => {
      browser.answer();
      return null;
    };
    expect(await failureOf(send(POST))).toBeInstanceOf(UncertainError);
  });

  it("so does a command that fails while it is under way", async () => {
    browser.page.begin = () => Promise.reject(new Error("no answer"));
    expect(await failureOf(send(POST))).toBeInstanceOf(UncertainError);
  });

  it("one the browser stops before any pause was not sent", async () => {
    browser.alter = () => {
      browser.page.abort(FRAME, "").catch(() => undefined);
      return null;
    };
    const error = await failureOf(send(POST));
    expect(error).not.toBeInstanceOf(UncertainError);
    expect(error.message).toContain("nothing was sent");
  });
});

describe("how a write ends", () => {
  const writes = ["POST", "PUT", "PATCH", "DELETE"].map((method) => ({ method, ...(method === "DELETE" ? {} : { body: POST.body }) }));

  it.each(writes)("$method is sent once, with its answer", async (request) => {
    browser.status = 201;
    expect(await send(request)).toMatchObject({ status: 201, end: "closed" });
    expect(browser.left).toEqual([`${request.method} ${API}`]);
  });

  it("422 is told with its text", async () => {
    [browser.status, browser.text] = [422, '{"error":"no stock"}'];
    expect(await send(POST)).toMatchObject({ status: 422, text: '{"error":"no stock"}' });
  });

  it.each([408, 500, 503])("%d is uncertain", async (status) => {
    browser.status = status;
    const error = await failureOf(send(POST));
    expect(error).toBeInstanceOf(UncertainError);
    expect(error.message).toContain(String(status));
    expect(error.message).toContain("do not repeat");
    expect(browser.left).toEqual([`POST ${API}`]);
    expect(browser.isIntercepting).toBe(false);
  });

  it("503 to a read is its answer", async () => {
    browser.status = 503;
    expect(await send()).toMatchObject({ status: 503 });
  });

  it("307 is not followed", async () => {
    browser.hops = [`${SITE}/api/other`];
    const error = await failureOf(send(POST));
    expect(error).toBeInstanceOf(UncertainError);
    expect(error.message).toContain("send the change again");
    expect(browser.left).toEqual([`POST ${API}`]);
  });

  it("a page shown after the change is read, and its failure is not that of the change", async () => {
    [browser.hops, browser.hopMethod] = [[`${SITE}/orders/7`], "GET"];
    expect(await send(POST)).toMatchObject({ status: 200, url: `${SITE}/orders/7` });
    expect(browser.left).toEqual([`POST ${API}`, `GET ${SITE}/orders/7`]);
    browser.hops = [`${SITE}/orders/7`];
    browser.status = 404;
    expect(await failureOf(send(POST))).toBeInstanceOf(UncertainError);
  });

  it("a change led to a sign-in page is uncertain", async () => {
    [browser.hops, browser.hopMethod] = [[`${SITE}/login`], "GET"];
    expect(await failureOf(send(POST))).toBeInstanceOf(UncertainError);
  });

  it("Stop once it left is uncertain, and before is not", async () => {
    browser.answers = false;
    const failed = failureOf(send(POST));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    stop.abort();
    expect(await failed).toBeInstanceOf(UncertainError);
    const { token } = await prepare(POST);
    const early = await failureOf(sender.send(token, options(), learn));
    expect(early).toBeInstanceOf(Refusal);
    expect(early.message).toContain("nothing was sent");
    expect(browser.left).toHaveLength(1);
  });

  it("a read whose address names a change is as sure as a write", async () => {
    browser.answers = false;
    const failed = failureOf(send({ url: `${SITE}/items/7/delete` }));
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    stop.abort();
    expect(await failed).toBeInstanceOf(UncertainError);
  });

  it("leaves on a new connection: the browser sends again what is lost on a used one", async () => {
    await send(POST);
    expect(browser.log).toEqual(["Fetch.enable", "begin", "renew", "Fetch.continueRequest", "Fetch.disable"]);
    browser.log.length = 0;
    await send({ url: `${SITE}/items/7/delete` });
    expect(browser.log).toContain("renew");
    browser.log.length = 0;
    await send();
    expect(browser.log).not.toContain("renew");
  });

  it("is not sent when there is no new connection, nor when stopped meanwhile", async () => {
    browser.before = (method) => (method === "renew" ? Promise.reject(new Error("no")) : undefined);
    const error = await failureOf(send(POST));
    expect(error).toBeInstanceOf(Refusal);
    expect(error.message).toContain("nothing was sent");
    browser.before = async (method) => {
      if (method === "renew") {
        stop.abort();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    expect(await failureOf(send(POST))).toBeInstanceOf(Refusal);
    expect(browser.left).toEqual([]);
  });

  describe("while the page polls", () => {
    const POLL = `GET ${SITE}/poll`;
    let count = 0;
    /** The page asks for something: its request is told, then paused. */
    const poll = (): string => {
      const id = `page-${String(++count)}`;
      const request = { url: `${SITE}/poll`, method: "GET", headers: {} };
      sender.onEvent("Network.requestWillBeSent", { requestId: `net-${id}`, request, loaderId: "l", frameId: "f" }, "");
      browser.pause({ requestId: id, networkId: `net-${id}`, request });
      return `net-${id}`;
    };
    const connected = (requestId: string): void => { sender.onEvent("Network.requestWillBeSentExtraInfo", { requestId }, ""); };
    const during = (name: string, work: () => void): void => {
      let isDone = false;
      browser.before = async (method) => {
        if (method === name && !isDone) {
          isDone = true;
          work();
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
      };
    };

    it("what it sends during the renewal waits until the write has its connection", async () => {
      browser.answers = false;
      during("renew", poll);
      const sending = send(POST);
      await vi.waitFor(() => { expect(browser.left).toEqual([`POST ${API}`]); });
      poll();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(browser.left).toEqual([`POST ${API}`]);
      connected("net-own");
      await vi.waitFor(() => { expect(browser.left).toEqual([`POST ${API}`, POLL, POLL]); });
      browser.answer();
      expect(await sending).toMatchObject({ status: 200 });
    });

    it("one let go before that has its connection first, or ends", async () => {
      let early = "";
      const begin = browser.page.begin.bind(browser.page);
      browser.page.begin = async (...given) => {
        early = poll();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return begin(...given);
      };
      const sending = send(POST);
      await vi.waitFor(() => { expect(browser.left).toEqual([POLL]); });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(browser.log).not.toContain("renew");
      connected(early);
      expect(await sending).toMatchObject({ status: 200 });
      expect(browser.left).toEqual([POLL, `POST ${API}`]);
    });

    it("when that takes too long, nothing is sent, and the page goes on", async () => {
      vi.useFakeTimers();
      sender.onEvent("Network.requestWillBeSent", { requestId: "stuck", request: { url: `${SITE}/x`, method: "GET" }, loaderId: "l", frameId: "f" }, "");
      const failed = failureOf(send(POST));
      await vi.advanceTimersByTimeAsync(500);
      poll();
      await vi.advanceTimersByTimeAsync(4000);
      const error = await failed;
      expect(error).toBeInstanceOf(Refusal);
      expect(error.message).toContain("nothing was sent");
      expect(browser.left).toEqual([POLL]);
    });

    it.each(["the renewal fails", "the user stops it"])("the page goes on when %s", async (how) => {
      browser.before = async (method) => {
        if (method === "renew") {
          poll();
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (how === "the renewal fails") throw new Error("no");
          stop.abort();
        }
      };
      expect(await failureOf(send(POST))).toBeInstanceOf(Refusal);
      expect(browser.left).toEqual([POLL]);
    });

    it("and when the write ends without telling its connection", async () => {
      let first = "";
      during("renew", () => { first = poll(); });
      await send(POST);
      expect(browser.left).toEqual([`POST ${API}`, POLL]);
      connected(first); // Or the next write would wait for it.
      browser.answers = false;
      browser.left.length = 0;
      during("renew", poll);
      const failed = failureOf(send(POST));
      await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
      stop.abort();
      expect(await failed).toBeInstanceOf(UncertainError);
      expect(browser.left).toEqual([`POST ${API}`, POLL]);
    });

    describe("when its headers do not leave", () => {
      let failed: Promise<Error>;
      beforeEach(async () => {
        vi.useFakeTimers();
        browser.answers = false;
        failed = failureOf(send(POST, { timeoutMs: 300_000 }));
        await vi.advanceTimersByTimeAsync(200);
        expect(browser.left).toEqual([`POST ${API}`]);
      });

      it("it is given up after 5 s, and only then the page goes on", async () => {
        const abort = browser.page.abort.bind(browser.page);
        let leftAtAbort: string[] = [];
        browser.page.abort = (...given) => {
          leftAtAbort = [...browser.left];
          return abort(...given);
        };
        poll();
        await vi.advanceTimersByTimeAsync(4000);
        expect(browser.left).toEqual([`POST ${API}`]);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await failed).toBeInstanceOf(UncertainError);
        expect(leftAtAbort).toEqual([`POST ${API}`]);
        expect(browser.left).toEqual([`POST ${API}`, POLL]);
      });

      it("it goes on as long as it holds back nothing of its own site", async () => {
        const other = { requestId: "other", networkId: "net-other", request: { url: "https://stats.example.net/x", method: "GET", headers: {} } };
        browser.pause(other);
        await vi.advanceTimersByTimeAsync(4000);
        expect(browser.left).toEqual([`POST ${API}`]);
        await vi.advanceTimersByTimeAsync(6000);
        expect(browser.left).toEqual([`POST ${API}`, "GET https://stats.example.net/x"]);
        expect(browser.log).not.toContain("abort");
        poll();
        await vi.advanceTimersByTimeAsync(1000);
        expect(await failed).toBeInstanceOf(UncertainError);
        expect(browser.left.at(-1)).toBe(POLL);
      });

      it("once they left, it has all its time", async () => {
        connected("net-own");
        poll();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(browser.left).toEqual([`POST ${API}`, POLL]);
        expect(browser.log).not.toContain("abort");
        stop.abort();
        await vi.advanceTimersByTimeAsync(1000);
        await failed;
      });
    });

    it("a read holds nothing back", async () => {
      browser.answers = false;
      const sending = send();
      await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
      poll();
      await vi.waitFor(() => { expect(browser.left).toEqual([`GET ${API}`, POLL]); });
      browser.answer();
      await sending;
    });
  });

  it("whatever fails before it starts was not sent", async () => {
    const { token } = await prepare({ ...POST, ...WITH_TOKEN });
    browser.meta = "a\nb"; // Cannot be in a header.
    const invalid = await failureOf(sender.send(token, options(), learn));
    expect(invalid).toBeInstanceOf(Refusal);
    expect(invalid.message).toContain("nothing was sent");
    const again = (await prepare(POST)).token;
    browser.page.isCurrent = () => Promise.reject(new Error("no answer"));
    expect(await failureOf(sender.send(again, options(), learn))).toBeInstanceOf(Refusal);
    expect(browser.left).toEqual([]);
  });

  it("the same approval sends once", async () => {
    const { token } = await prepare(POST);
    await sender.send(token, options(), learn);
    expect((await failureOf(sender.send(token, options(), learn))).message).toContain("nothing was sent");
    expect(browser.left).toHaveLength(1);
  });
});

describe("references", () => {
  const seenAt = (origin: string, place: string, value = TOKEN): void => {
    browser.seen.add(`${origin} ${place} ${value}`);
  };

  it("one the page sends there is filled when it is sent, and told by name only", async () => {
    seenAt(SITE, "/headers/x-csrf-token");
    const prepared = await prepare(WITH_TOKEN);
    expect(prepared.facts.unseen).toEqual([]);
    expect(JSON.stringify(prepared)).not.toContain(TOKEN);
    await sender.send(prepared.token, options(), learn);
    expect(browser.request?.headers).toEqual({ "x-csrf-token": TOKEN });
  });

  it("each value is told to the masker before anything is sent, a short one too", async () => {
    browser.meta = "ab1";
    const { token } = await prepare(WITH_TOKEN);
    learned = [];
    browser.before = (method) => {
      if (method === "Fetch.enable") expect(learned).toEqual([["ab1", META]]);
    };
    await sender.send(token, options(), learn);
    expect(learned).toHaveLength(1);
  });

  it("a missing one is told", async () => {
    browser.meta = null;
    expect((await failureOf(prepare(WITH_TOKEN))).message).toBe("the page has no meta csrf-token");
  });

  it("an unseen token to its own site asks, then is sent", async () => {
    const prepared = await prepare(WITH_TOKEN);
    expect(prepared.facts.unseen).toEqual([{ at: "/headers/x-csrf-token", value: META }]);
    await sender.send(prepared.token, options(), learn);
    expect(browser.request?.headers).toEqual({ "x-csrf-token": TOKEN });
  });

  it("to a sibling subdomain asks", async () => {
    expect((await prepare({ ...WITH_TOKEN, url: "https://api.example.com/list" })).facts.unseen).toHaveLength(1);
  });

  it("to another site is refused", async () => {
    expect((await failureOf(prepare({ ...WITH_TOKEN, url: "https://evil.example.org/" }))).message).toContain("another site");
  });

  it("under a public suffix such as github.io another user's host is another site", async () => {
    browser.url = "https://me.github.io/app";
    expect((await failureOf(prepare({ ...WITH_TOKEN, url: "https://you.github.io/" }))).message).toContain("another site");
  });

  it("never in an address", async () => {
    const spec = { ...parseRequest({ method: "GET", url: `${API}?t=` }), holes: [{ at: "/query/0", value: META }] };
    seenAt(SITE, "/query/0");
    await expect(sender.prepare(spec, new Map(), () => Promise.resolve(false))).rejects.toThrow();
  });

  it("a value seen in one header asks before it goes in another", async () => {
    const HEADER = { ref: "header", name: "x-csrf-token" } as const;
    browser.sentHeaders.set(`${SITE} x-csrf-token`, TOKEN);
    seenAt(SITE, "/headers/x-csrf-token");
    expect((await prepare({ headers: { "x-csrf-token": "" }, holes: [at("/headers/x-csrf-token", HEADER)] })).facts.unseen).toEqual([]);
    expect((await prepare({ headers: { "x-other": "" }, holes: [at("/headers/x-other", HEADER)] })).facts.unseen).toHaveLength(1);
  });

  it("the field of a form is looked for by its name", async () => {
    seenAt(SITE, "/body/token");
    const form = { method: "POST", body: { type: "form", fields: [["a", "1"], ["token", ""]] }, holes: [at("/body/1")] };
    expect((await prepare(form)).facts.unseen).toEqual([]);
  });

  it("one that was seen, and is another value by the time it is sent, is not sent", async () => {
    seenAt(SITE, "/headers/x-csrf-token");
    const { token } = await prepare(WITH_TOKEN);
    browser.meta = "another-value-1";
    expect((await failureOf(sender.send(token, options(), learn))).message).toContain("nothing was sent");
    expect(browser.log).toEqual([]);
  });

  it("an answer reference is refused for another origin", async () => {
    const request = { headers: { "x-id": "" }, holes: [at("/headers/x-id", { ref: "answer", name: "id" })] };
    const answers: Answers = new Map([["id", { value: "order-12345", origin: SITE }]]);
    expect((await prepare(request, answers)).facts.unseen).toEqual([]);
    expect((await failureOf(prepare({ ...request, url: "https://api.example.com/" }, answers))).message).toContain("the site that gave it");
    expect((await failureOf(prepare(request))).message).toContain("no answer kept as id");
    known.add("order-12345");
    expect((await prepare(request, answers)).facts.unseen).toHaveLength(1);
  });

  it("the policy knows whether an answer sent back is another one, and never its value", async () => {
    const request = { headers: { "x-id": "" }, holes: [at("/headers/x-id", { ref: "answer", name: "id" })] };
    const answersOf = async (value: string): Promise<string> => (await prepare(request, new Map([["id", { value, origin: SITE }]]))).facts.answers;
    const first = await answersOf("order-12345");
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(await answersOf("order-12345")).toBe(first);
    expect(await answersOf("order-12346")).not.toBe(first);
    expect((await prepare({})).facts.answers).toBe("");
  });

  it("so does it of a value of the page in the body, but for a token", async () => {
    const body = (name: string): object => ({ method: "POST", body: { type: "json", value: { a: "" } }, holes: [at("/body/a", { ref: "meta", name })] });
    const valuesOf = async (request: object): Promise<string> => (await prepare(request)).facts.pageValues;
    const first = await valuesOf(body("cart"));
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(await valuesOf(body("cart"))).toBe(first);
    const { token } = await prepare(body("cart"));
    browser.meta = "another-value-1";
    expect(await valuesOf(body("cart"))).not.toBe(first);
    expect((await failureOf(sender.send(token, options(), learn))).message).toContain("changed since the request was checked");
    expect(browser.left).toEqual([]);
    expect([await valuesOf(body("csrf-token")), await valuesOf(WITH_TOKEN), await valuesOf({})]).toEqual(["", "", ""]);
  });

  it("an error never holds a resolved value", async () => {
    const messages: string[] = [];
    const fails = async (work: () => Promise<unknown>): Promise<void> => {
      const error = await failureOf(work());
      messages.push(String(error), JSON.stringify(error), String(error.stack), String(error.cause));
    };
    browser.meta = `${TOKEN}\n`; // Cannot be in a header.
    await fails(() => prepare(WITH_TOKEN));
    browser.meta = TOKEN;
    await fails(() => prepare({ ...WITH_TOKEN, url: "https://evil.example.org/" }));
    browser.page.begin = (_document, _id, json) => Promise.reject(new Error(json));
    await fails(() => send(WITH_TOKEN));
    browser.before = () => Promise.reject(new Error(TOKEN));
    await fails(() => send(WITH_TOKEN));
    expect(messages.length).toBe(16);
    expect(messages.join()).not.toContain(TOKEN);
  });
});

describe("how a read failed", () => {
  const failed = (isFailed: boolean) => async (): Promise<Error> => {
    browser.answers = false;
    const sending = failureOf(send());
    await vi.waitFor(() => { expect(browser.left).toHaveLength(1); });
    browser.answer(API, { isSettled: true, isFailed, ...(isFailed ? {} : { status: null }) });
    return sending;
  };

  it("on the network: another try may work", async () => {
    expect(await failed(true)()).toBeInstanceOf(NetworkError);
    browser.left.length = 0;
    expect(await failed(false)()).toBeInstanceOf(NetworkError);
  });

  it("not when nothing left, nor when the time was over", async () => {
    browser.blocked = "ads";
    expect(await failureOf(send())).not.toBeInstanceOf(NetworkError);
    browser.blocked = null;
    browser.answers = false;
    expect(await failureOf(send({}, { timeoutMs: 200 }))).not.toBeInstanceOf(NetworkError);
  });

  it("by a redirect to a sign-in page of another site, which is not followed", async () => {
    browser.hops = ["https://login.example.org/start"];
    const error = await failureOf(send());
    expect(error).toBeInstanceOf(SignInRedirect);
    expect(error.message).toContain("another site");
    browser.hops = ["https://cdn.example.org/list"];
    expect(await failureOf(send())).not.toBeInstanceOf(SignInRedirect);
  });
});
