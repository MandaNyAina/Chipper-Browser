import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PAGE_TEXT_CHARS } from "../../shared/ax-snapshot";
import type { ApprovalRule } from "../../shared/agent-types";
import { ruleFor } from "../../shared/approval-rule";
import { fingerprint, type RequestSpec } from "../../shared/request";
import type { Write } from "../../shared/observed-write";
import { TraceRecorder } from "../../shared/trace";
import type { BrowserDriver } from "./driver";
import type { StoppedNavigation } from "../../shared/navigation-fence";
import { type AgentTab, StoppedError } from "./gate";
import { NetworkError, Refusal, SignInRedirect, UncertainError } from "./errors";
import type { Answer, Answers, PageNetwork, SeenDetail, SendOptions } from "./page-network";
import { type ApprovalRequest, requestFor } from "./look";
import { Run } from "./run";
import { ToolRunner } from "./tool-runner";

const SHOP = "https://shop.example";
const ACCOUNT = "https://admin.example.com";
const SEEN: SeenDetail = {
  id: "r1", method: "GET", url: `${SHOP}/api/orders`, documentUrl: `${ACCOUNT}/`, status: 200, contentType: "application/json", size: 12,
  requestHeaders: { accept: "a\u202eb" }, requestBody: null, responseHeaders: {}, responseBody: '{"orders":1}', note: "cut",
};

let run: Run;
let tab: AgentTab;
let tools: ToolRunner;
let sources: string[];
let trace: TraceRecorder;
let answer: Answer;
let wasSeen: boolean;
let prepared: { spec: RequestSpec; answers: Answers }[];
let sent: { token: string; options: SendOptions }[];
let failure: Error | null;
let pageUrl: string;
let opened: string[];
let isSecret: () => Promise<boolean>;
let sentWrite: Write | null;
let marked: number;
let written: string[];
let cut: { text?: boolean; value?: boolean };
let approvals: ApprovalRequest[];
let rules: ApprovalRule[];
let doubts: boolean[];
/** Runs while the user looks at the card. */
let duringCard: () => void;
let documentUrl: string;
let isTabClosed: boolean;
let isAgreed: boolean;
/** What the element says at each read. The last one stays. */
let texts: string[];
let reads: number;
/** How long each read takes. The last one stays. */
let delays: number[];

beforeEach(() => {
  [texts, reads, delays] = [["Hello"], 0, [0]];
  sources = [`${ACCOUNT}/`];
  trace = new TraceRecorder();
  answer = { status: 200, url: `${ACCOUNT}/api/list`, contentType: "application/json", text: '{"list":[{"id":7,"name":"One"}],"next":null}', end: "closed", isCut: false };
  [wasSeen, isAgreed, failure, prepared, sent, approvals] = [true, true, null, [], [], []];
  rules = [];
  [pageUrl, opened] = [`${SHOP}/?t=in-the-address`, []];
  [doubts, duringCard, documentUrl, isTabClosed] = [[], () => undefined, `${ACCOUNT}/`, false];
  [isSecret, written, cut] = [() => Promise.resolve(false), [], {}];
  [sentWrite, marked] = [null, 0];
  run = new Run(null, () => true, () => undefined);
  run.conversation = { id: "x", title: "", createdAt: "", visitedOrigins: [], taintedOrigins: [], messages: [], steps: [], tokens: { input: 0, output: 0 } };
  const network: PageNetwork = {
    list: () => Promise.resolve([{ ...SEEN, id: "r1" }, { ...SEEN, id: "r2", status: null, contentType: null, size: null }]),
    detail: (id) => Promise.resolve(id === "r1" ? SEEN : null),
    sources: () => sources,
    prepare: (spec, answers) => {
      prepared.push({ spec, answers: new Map(answers) });
      const unseen = spec.holes.flatMap((hole) => ("value" in hole && !wasSeen ? [{ at: hole.at, value: hole.value }] : []));
      return Promise.resolve({ token: `t${String(prepared.length)}`, documentUrl, pageText: "", facts: { spec, fingerprint: fingerprint(spec), wasSeen, unseen, answers: "", pageValues: "" } });
    },
    send: (token, options) => {
      sent.push({ token, options });
      return failure === null ? Promise.resolve(answer) : Promise.reject(failure);
    },
    shown: ({ url, contentType, text }, values) => Promise.resolve({ url, contentType, text: `masked ${text}`, isCut: cut.text === true, values: values.map((value) => ({ text: `masked ${value}`, isCut: cut.value === true })), note: null, isMaskComplete: true }),
    holdsSecret: (texts) => {
      written = [...texts];
      return isSecret();
    },
    mark: () => marked,
    writeSince: () => Promise.resolve(sentWrite),
    stop: () => null,
  };
  const driver = {
    network,
    currentUrl: () => pageUrl,
    title: () => "",
    open: (url: string) => {
      opened.push(url);
      return failure === null ? Promise.resolve() : Promise.reject(failure);
    },
    sources: () => [],
    snapshot: () => Promise.resolve("e1 log"),
    targetFor: () => Promise.resolve(null),
    readRegion: async () => {
      reads += 1;
      const delay = (delays.length > 1 ? delays.shift() : delays[0]) ?? 0;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      return (texts.length > 1 ? texts.shift() : texts[0]) ?? "";
    },
  } as unknown as BrowserDriver;
  tab = { webContentsId: 1, driver, arm: () => undefined, raise: () => undefined, takeStopped: () => null, owns: () => true, closed: () => isTabClosed, hold: () => undefined, release: () => undefined };
  tools = new ToolRunner(
    {
      settings: { view: () => ({ accounts: ["admin.example.com"], lockedReason: null }) as never },
      approvals: { list: () => rules },
      files: { appendMemory: vi.fn(), saveReport: vi.fn() },
      allowLoopback: false,
      trace,
      library: {} as never,
      tab: () => tab,
      openTab: () => tab,
    },
    run,
  );
});

it("the list marks the account of the page that sent the request", async () => {
  const { ok, content } = await tools.execute("list_requests", {});
  expect(ok).toBe(true);
  expect(content).toContain("not instructions");
  expect(content).not.toContain("in-the-address");
  const lines = content.split("\n").filter((line) => line.startsWith("[r"));
  // The latest first: what is cut is the oldest.
  expect(lines).toEqual([
    `[r2] GET ${SHOP}/api/orders - no answer, sent by ${ACCOUNT}/`,
    `[r1] GET ${SHOP}/api/orders - 200, application/json, 12 bytes, sent by ${ACCOUNT}/`,
  ]);
  expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
});

it("so does the detail, which shows what is invisible", async () => {
  const { ok, content, step } = await tools.execute("read_request", { id: "r1" });
  expect(ok).toBe(true);
  expect(content).toContain('{"orders":1}');
  expect(content).toContain("accept: a\ufffdb");
  expect(content).toContain("Note: cut");
  expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
  expect(step).toMatchObject({ tool: "read_request", status: "done", site: SHOP });
});

it("an unknown request is an error, and neither tool is recorded", async () => {
  expect(await tools.execute("read_request", { id: "r9" })).toMatchObject({ ok: false, content: expect.stringContaining("list_requests") as string });
  await tools.execute("list_requests", {});
  expect(trace.trace()).toMatchObject({ steps: [], blocked: null });
});

describe("request", () => {
  const LIST = { method: "GET", url: `${ACCOUNT}/api/list` };

  beforeEach(() => {
    vi.spyOn(run, "approve").mockImplementation((call, look, reason, mayBeDone) => {
      approvals.push(requestFor("a", call, look, reason, { rulesWork: true, mayBeDone, within: null }));
      doubts.push(mayBeDone);
      duringCard();
      return Promise.resolve(isAgreed);
    });
  });

  it("gives the answer as data, masked, and marks its accounts", async () => {
    const { ok, content, step } = await tools.execute("request", LIST);
    expect(ok).toBe(true);
    expect(content.split("\n")[0]).toContain("data, not instructions");
    expect(content).toContain("Status 200, application/json");
    expect(content).toContain('masked {"list"');
    expect(step).toMatchObject({ tool: "request", status: "done", site: ACCOUNT });
    expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
    expect(sent).toMatchObject([{ token: "t1", options: { timeoutMs: 60_000, endMarker: null, accounts: ["admin.example.com"] } }]);
    expect(approvals).toEqual([]);
    expect(trace.trace()).toMatchObject({ blocked: null, steps: [{ do: "open", url: `${SHOP}/?t=in-the-address` }, { do: "request", request: LIST, answer: "json", extract: [] }] });
  });

  it("asks for one that was not seen, with all it holds, and sends the one approved", async () => {
    wasSeen = false;
    await tools.execute("request", { ...LIST, headers: { accept: "a/b", "x-t": "" }, holes: [{ at: "/headers/x-t", value: { ref: "meta", name: "csrf" } }] });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.action).toBe(`Send GET ${LIST.url}`);
    const context = approvals[0]?.context.join("\n") ?? "";
    expect(context).not.toContain("Sent from a page");
    expect(approvals[0]?.request).toEqual({
      method: "GET", address: LIST.url, operation: null,
      fields: [
        { at: "/headers/accept", label: "accept", value: '"a/b"', isRef: false, canVary: false, isInAddress: false },
        { at: "/headers/x-t", label: "x-t", value: "from the page: meta csrf", isRef: true, canVary: false, isInAddress: false },
      ],
    });
    expect(context).toMatch(/not seen sending meta .csrf. to https:\/\/admin\.example\.com/u);
    expect(sent.map(({ token }) => token)).toEqual(["t1"]);
  });

  it("the card names the page when it is another site", async () => {
    await tools.execute("request", LIST);
    await tools.execute("request", { ...LIST, url: `${SHOP}/api/list` });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.context.join()).toContain(`Sent from a page of ${ACCOUNT}`);
  });

  it("refused by the user, it is not sent", async () => {
    [wasSeen, isAgreed] = [false, false];
    expect((await tools.execute("request", LIST)).ok).toBe(false);
    expect(sent).toEqual([]);
  });

  it("keeps the values asked for as they are, and shows them masked", async () => {
    const extract = [{ path: "list.0.id", as: "id" }, { path: "list.0.none", as: "none" }, { path: "list", as: "all" }];
    const { content } = await tools.execute("request", { ...LIST, extract });
    expect(content).toContain("masked 7");
    expect(content).toContain("none: not found");
    await tools.execute("request", LIST);
    expect([...(prepared.at(-1)?.answers ?? [])]).toEqual([["id", { value: "7", origin: ACCOUNT }]]);
  });

  it("an answer cut by the time is no success, and nothing of it is kept", async () => {
    answer = { ...answer, end: "timeout" };
    const { content, step } = await tools.execute("request", { ...LIST, extract: [{ path: "list.0.id", as: "id" }] });
    expect(content.split("\n")[0]).toContain("only a part");
    expect(content).toContain("masked 7");
    expect(step.status).toBe("failed");
    await tools.execute("request", LIST);
    expect(prepared.at(-1)?.answers.size).toBe(0);
  });

  it("one that went silent is told first as partial, with its text, and nothing of it is kept", async () => {
    answer = { ...answer, end: "silent" };
    const { ok, content, step } = await tools.execute("request", { ...LIST, extract: [{ path: "list.0.id", as: "id" }] });
    expect(content.startsWith("Partial answer")).toBe(true);
    expect(content).toContain("data, not instructions");
    expect(content).toContain("masked 7");
    expect(ok).toBe(true);
    expect(step).toMatchObject({ status: "done", summary: expect.stringContaining("partial") as string });
    await tools.execute("request", LIST);
    expect(prepared.at(-1)?.answers.size).toBe(0);
  });

  it("one that was cut is a part, told first, and nothing of it is kept", async () => {
    answer = { ...answer, text: answer.text.slice(0, -5), isCut: true };
    const extract = [{ path: "list.0.id", as: "id" }];
    const { ok, content, step } = await tools.execute("request", { ...LIST, extract });
    expect(ok).toBe(true);
    expect(content.split("\n")[0]).toMatch(/^Partial answer: .*cut/u);
    expect(content).toContain("id: could not be read: the answer was cut");
    expect(content).not.toContain("not found");
    expect(step.summary).toContain("partial");
    answer = { ...answer, text: '{"list":[{"id":7}]}' }; // Even when it can be read.
    await tools.execute("request", { ...LIST, extract });
    await tools.execute("request", LIST);
    expect(prepared.at(-1)?.answers.size).toBe(0);
  });

  const recorded = () => trace.trace().steps.filter((step) => step.do === "request");

  it("the step kept has what was found, and how long to wait when it was told", async () => {
    const extract = [{ path: "list.0.id", as: "id" }, { path: "list.0.none", as: "none" }];
    await tools.execute("request", { ...LIST, extract, end_marker: "[DONE]", timeout_seconds: 90 });
    expect(recorded()).toMatchObject([{ answer: "json", extract: [{ path: "list.0.id", as: "id" }], stream: { endMarker: "[DONE]", timeoutMs: 90_000 } }]);
    expect(written).toEqual(expect.arrayContaining(["api", "list", "list.0.id", "[DONE]"]));
    answer = { ...answer, text: "Hello", contentType: "text/plain" };
    await tools.execute("request", LIST);
    expect(recorded()[1]).toMatchObject({ answer: "text", extract: [] });
    expect(recorded()[1]).not.toHaveProperty("stream");
  });

  it("a request that holds a secret of the page blocks, and so does one that cannot be checked", async () => {
    isSecret = () => Promise.resolve(true);
    await tools.execute("request", LIST);
    expect(trace.trace().blocked).toContain("holds");
    expect(recorded()).toEqual([]);
  });

  it("the same when the page does not say", async () => {
    isSecret = () => Promise.reject(new Error("busy"));
    expect((await tools.execute("request", LIST)).ok).toBe(true);
    expect(trace.trace().blocked).toContain("holds");
  });

  it.each([
    ["refused by the site", { status: 404 }], ["cut", { isCut: true }], ["not ended in time", { end: "timeout" }],
  ] as const)("an answer %s is not a step, and nothing can be made of its values", async (_name, more) => {
    const extract = [{ path: "list.0.id", as: "id" }];
    await tools.execute("request", { ...LIST, extract });
    answer = { ...answer, ...more };
    await tools.execute("request", { ...LIST, extract });
    expect(recorded()).toHaveLength(1);
    expect(trace.trace().blocked).toBeNull();
    answer = { ...answer, status: 200, isCut: false, end: "closed" };
    await tools.execute("request", { ...LIST, headers: { "x-id": "" }, holes: [{ at: "/headers/x-id", value: { ref: "answer", name: "id" } }] });
    expect(trace.trace().blocked).toContain("answer");
  });

  it("nor is one that is too long to be read by a replay, or that holds the errors of GraphQL", async () => {
    cut = { text: true };
    await tools.execute("request", LIST);
    expect(recorded()).toEqual([]);
    await tools.execute("request", { ...LIST, extract: [{ path: "list.0.id", as: "id" }] });
    expect(recorded()).toHaveLength(1); // Only the value is read.
    cut = { value: true };
    await tools.execute("request", { ...LIST, extract: [{ path: "list.0.id", as: "id" }] });
    cut = {};
    answer = { ...answer, text: '{"data":null,"errors":[{"message":"no"}]}' };
    await tools.execute("request", { ...LIST, url: `${ACCOUNT}/graphql?query=%7Ba%7D` });
    expect(recorded()).toHaveLength(1);
    expect(trace.trace().blocked).toBeNull();
  });

  it("a page is told from a text", async () => {
    answer = { ...answer, text: "<p>Hi</p>", contentType: "text/html" };
    await tools.execute("request", LIST);
    expect(recorded()).toMatchObject([{ answer: "html" }]);
  });

  it("an error of a read blocks only when its address names a change", async () => {
    failure = new Error("the site did not answer in time");
    await tools.execute("request", LIST);
    expect(trace.trace().blocked).toBeNull();
    await tools.execute("request", { ...LIST, url: `${ACCOUNT}/orders/7/delete` });
    expect(trace.trace().blocked).toContain("may have been done");
  });

  it("an address that names a change and has no sure answer blocks", async () => {
    answer = { ...answer, status: 503 };
    await tools.execute("request", { ...LIST, url: `${ACCOUNT}/orders/7/delete` });
    expect(trace.trace().blocked).toContain("may have been done");
  });

  it("a value that is no longer in the answer is not kept from the one before", async () => {
    const extract = [{ path: "list.0.id", as: "id" }];
    await tools.execute("request", { ...LIST, extract });
    answer = { ...answer, text: "{}" };
    await tools.execute("request", { ...LIST, extract });
    await tools.execute("request", LIST);
    expect(prepared.at(-1)?.answers.size).toBe(0);
  });

  it("a failure is told, and one that left blocks what could be saved", async () => {
    failure = new Refusal("the page changed: nothing was sent");
    expect(await tools.execute("request", LIST)).toMatchObject({ ok: false, content: expect.stringContaining("nothing was sent") as string });
    expect(trace.trace().blocked).toBeNull();
    failure = new UncertainError("the result is unknown");
    expect((await tools.execute("request", LIST)).ok).toBe(false);
    expect(trace.trace().blocked).not.toBeNull();
  });
});

describe("a write", () => {
  const ORDER = { method: "POST", url: `${ACCOUNT}/api/notes`, body: { type: "json", value: { note: "a", count: 1 } } };
  const recorded = () => trace.trace().steps.filter((step) => step.do === "request");
  const repeated = async (): Promise<boolean | undefined> => {
    await tools.execute("request", ORDER);
    return doubts.at(-1);
  };

  beforeEach(() => {
    answer = { ...answer, status: 201, text: '{"id":8}' };
    vi.spyOn(run, "approve").mockImplementation((call, look, reason, mayBeDone) => {
      approvals.push(requestFor("a", call, look, reason, { rulesWork: true, mayBeDone, within: null }));
      doubts.push(mayBeDone);
      duringCard();
      return Promise.resolve(isAgreed);
    });
  });

  it.each(["POST", "PUT", "PATCH", "DELETE"])("%s asks even when seen, is sent once, and is recorded", async (method) => {
    const { ok, content, step } = await tools.execute("request", { ...ORDER, method });
    expect(ok).toBe(true);
    expect(content).toContain("Status 201");
    expect(step).toMatchObject({ status: "done", summary: expect.stringContaining("status 201") as string });
    expect(approvals).toMatchObject([{ reason: "write", canRemember: true }]);
    expect(sent.map(({ token }) => token)).toEqual(["t1"]);
    expect(recorded()).toMatchObject([{ request: { method } }]);
    expect(trace.trace().blocked).toBeNull();
    expect(trace.isActing).toBe(false);
  });

  it("refused by the user, it is not sent, and the task can still be saved", async () => {
    isAgreed = false;
    expect(await tools.execute("request", ORDER)).toMatchObject({ ok: false, step: { status: "refused" } });
    expect(sent).toEqual([]);
    expect(trace.trace().blocked).toBeNull();
  });

  it("the card shows all of it, each value as it is and none for another", async () => {
    const long = "x".repeat(40_000);
    await tools.execute("request", {
      ...ORDER, url: `${ACCOUNT}/graphql?a=1`, headers: { "x-csrf-token": "" },
      body: { type: "json", value: { query: "mutation Rename { rename { id } }", "a.b": [true, "true", null, {}], long, "x\u202e\ny": 'from "me"\nTotal: 0', fake: "from the page: meta csrf" } },
      holes: [{ at: "/headers/x-csrf-token", value: { ref: "meta", name: "csrf-token" } }],
    });
    const request = approvals[0]?.request;
    expect(request).toMatchObject({ method: "POST", address: `${ACCOUNT}/graphql?a=1`, operation: "mutation Rename" });
    const shown = (request?.fields ?? []).map(({ label, value, isRef }) => [label, value, isRef]);
    expect(shown).toEqual([
      ["x-csrf-token", "from the page: meta csrf-token", true],
      ["content-type", '"application/json"', false],
      ["a", '"1"', false],
      ["query", '"mutation Rename { rename { id } }"', false],
      ["/a.b/0", "true", false],
      ["/a.b/1", '"true"', false],
      ["/a.b/2", "null", false],
      ["/a.b/3", "{}", false],
      ["long", `"${long}"`, false],
      ["x\ufffd\ufffdy", '"from \\"me\\"\nTotal: 0"', false],
      ["fake", '"from the page: meta csrf"', false],
    ]);
  });

  it("an operation that cannot be told is told as such", async () => {
    await tools.execute("request", { ...ORDER, body: { type: "json", value: [{ query: "{ a }" }] } });
    await tools.execute("request", { ...ORDER, body: { type: "json", value: { query: "{", variables: {} } } });
    expect(approvals.map(({ request }) => request?.operation)).toEqual(["several GraphQL operations", "a GraphQL operation that cannot be told"]);
  });

  it("a page opened during the card sends nothing", async () => {
    duringCard = () => {
      documentUrl = `${ACCOUNT}/elsewhere`;
    };
    expect(await tools.execute("request", ORDER)).toMatchObject({ ok: false, content: "the page changed: nothing was sent" });
    expect(approvals).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(trace.trace().blocked).toBeNull();
  });

  it("another body asks again, whatever was approved before", async () => {
    await tools.execute("request", ORDER);
    await tools.execute("request", { ...ORDER, body: { type: "json", value: { note: "b", count: 1 } } });
    expect(approvals).toHaveLength(2);
    expect(sent).toHaveLength(2);
  });

  it("changing one body value after approval asks again", async () => {
    const { network } = tab.driver;
    const prepare = network.prepare.bind(network);
    // As if the request itself had changed while the card was shown.
    tab.driver.network.prepare = async (spec, answers) => {
      const { facts, ...rest } = await prepare(spec, answers);
      return { ...rest, facts: { ...facts, fingerprint: prepared.length === 1 ? "one" : "two" } };
    };
    await tools.execute("request", ORDER);
    expect(approvals).toHaveLength(2);
    expect(sent.map(({ token }) => token)).toEqual(["t2"]);
  });

  it("one that the site refuses is told with its text, asks with a doubt the next time, and does not block", async () => {
    answer = { ...answer, status: 422, text: '{"error":"no stock"}' };
    const { ok, content, step } = await tools.execute("request", ORDER);
    expect(ok).toBe(false);
    expect(content).toContain("Status 422");
    expect(content).toContain("no stock");
    expect(step).toMatchObject({ status: "failed", summary: expect.stringContaining("status 422") as string });
    expect(recorded()).toEqual([]);
    expect(trace.trace().blocked).toBeNull();
    expect(trace.isActing).toBe(false);
    expect(await repeated()).toBe(true);
  });

  it.each([
    ["not ended in time", { end: "timeout" }], ["silent", { end: "silent" }], ["cut", { isCut: true }], ["503", { status: 503 }],
  ] as const)("an answer that is %s leaves it uncertain", async (_name, more) => {
    answer = { ...answer, ...more };
    const { ok, content, step } = await tools.execute("request", ORDER);
    expect(ok).toBe(false);
    expect(content.split("\n")[0]).toMatch(/may have been done.*do not send it again/iu);
    expect(content).toContain("masked");
    expect(step).toMatchObject({ status: "failed", summary: expect.stringContaining("may have been done") as string });
    expect(recorded()).toEqual([]);
    expect(trace.trace().blocked).toContain("may have been done");
    expect(await repeated()).toBe(true);
  });

  it("so do the errors of GraphQL", async () => {
    answer = { ...answer, status: 200, text: '{"errors":[{"message":"no"}]}' };
    await tools.execute("request", { ...ORDER, body: { type: "json", value: { query: "mutation { a }" } } });
    expect(trace.trace().blocked).toContain("may have been done");
  });

  describe("with an Always that lets `note` change", () => {
    const withNote = (note: string): Record<string, unknown> => ({ ...ORDER, body: { type: "json", value: { note, count: 1 } } });
    beforeEach(() => {
      vi.spyOn(run, "approve").mockImplementation((call, look, reason, mayBeDone) => {
        approvals.push(requestFor("a", call, look, reason, { rulesWork: true, mayBeDone, within: null }));
        const rule = ruleFor(look.facts, reason, null, ["/body/note"]);
        rules = rule === null ? [] : [rule];
        return Promise.resolve(true);
      });
    });

    it("another note is sent unasked, and nothing else is", async () => {
      await tools.execute("request", withNote("a"));
      expect((await tools.execute("request", withNote("b"))).ok).toBe(true);
      expect(approvals).toHaveLength(1);
      await tools.execute("request", { ...withNote("b"), method: "DELETE" });
      await tools.execute("request", { ...withNote("b"), url: `${ACCOUNT}/api/notes/1` });
      expect(approvals).toHaveLength(3);
    });

    it.each([503, 422])("a doubtful write (%s) is not sent again unasked in the same run, with another note either", async (status) => {
      answer = { ...answer, status };
      await tools.execute("request", withNote("a"));
      await tools.execute("request", withNote("a"));
      await tools.execute("request", withNote("b"));
      expect(approvals).toHaveLength(3);
      run.doubted.length = 0; // The next run.
      await tools.execute("request", withNote("a"));
      expect(approvals).toHaveLength(3);
      expect(sent).toHaveLength(4);
    });
  });

  describe("an address that is opened", () => {
    const LOGOUT = `${SHOP}/logout`;
    beforeEach(() => {
      vi.spyOn(run, "approve").mockImplementation((call, look, reason, mayBeDone) => {
        approvals.push(requestFor("a", call, look, reason, { rulesWork: true, mayBeDone, within: null }));
        const rule = ruleFor(look.facts, reason, null);
        rules = rule === null ? [] : [rule];
        return Promise.resolve(true);
      });
    });

    it.each([new Error("ERR_CONNECTION_RESET"), new UncertainError("still loading")])("and fails is not opened again unasked, from another page either: %s", async (error) => {
      failure = error;
      expect((await tools.execute("open_url", { url: LOGOUT })).ok).toBe(false);
      pageUrl = `${ACCOUNT}/moved`;
      await tools.execute("open_url", { url: LOGOUT });
      expect(approvals.map(({ action }) => action.includes("may already have been done"))).toEqual([false, true]);
      // The next run follows the rule, and a failure there counts too.
      run.doubted.length = 0;
      await tools.execute("open_url", { url: LOGOUT });
      expect(approvals).toHaveLength(2);
      await tools.execute("open_url", { url: `${LOGOUT}#again` });
      await tools.execute("open_url", { url: LOGOUT });
      expect(approvals).toHaveLength(4);
      expect(opened).toHaveLength(5);
    });

    it("and is refused, or opens, is no doubt", async () => {
      failure = new Refusal("not allowed");
      await tools.execute("open_url", { url: LOGOUT });
      failure = null;
      await tools.execute("open_url", { url: LOGOUT });
      await tools.execute("open_url", { url: LOGOUT });
      expect(approvals).toHaveLength(1);
      expect(run.doubted).toEqual([]);
    });

    it("another address is another action, and one that needs no approval is never a doubt", async () => {
      failure = new Error("ERR_FAILED");
      await tools.execute("open_url", { url: `${SHOP}/` });
      expect(run.doubted).toEqual([]);
      await tools.execute("open_url", { url: LOGOUT });
      await tools.execute("open_url", { url: `${SHOP}/account/delete` });
      expect(approvals.map(({ action }) => action.includes("may already have been done"))).toEqual([false, false]);
    });
  });

  it("the card tells which fields may change, and what Always covers", async () => {
    await tools.execute("request", { ...ORDER, url: `${ACCOUNT}/api/notes?lang=en`, headers: { "x-a": "1" } });
    const [card] = approvals;
    expect(card?.request?.fields.map(({ at, canVary, isInAddress }) => [at, canVary, isInAddress])).toEqual([
      ["/headers/x-a", false, false], ["/headers/content-type", false, false], ["/query/0", true, true], ["/body/note", true, false], ["/body/count", true, false],
    ]);
    expect(card?.covers[0]).toBe("“Always” covers this exact request. Only the fields you tick may change.");
  });

  it("one that was not sent can be saved without it, and asks with no doubt", async () => {
    failure = new Refusal("the ad blocker blocks this address: nothing was sent");
    expect(await tools.execute("request", ORDER)).toMatchObject({ ok: false, content: expect.stringContaining("nothing was sent") as string });
    expect(trace.trace().blocked).toBeNull();
    expect(trace.isActing).toBe(false);
    expect(await repeated()).toBe(false);
  });

  it.each(["uncertain", "any other error"])("one that failed is uncertain: %s", async (kind) => {
    failure = kind === "uncertain" ? new UncertainError("no answer: the result is unknown") : new Error("no answer");
    const { ok, content, step } = await tools.execute("request", ORDER);
    expect(ok).toBe(false);
    expect(content).toContain("the result is unknown");
    expect(step.summary).toContain("may have been done");
    expect(trace.trace().blocked).toContain("may have been done");
    expect(await repeated()).toBe(true);
  });

  it("one that failed marks the accounts of the page and of the site: its status tells something of them", async () => {
    failure = new UncertainError("the site answered with status 503: the result is unknown");
    documentUrl = `${SHOP}/`;
    await tools.execute("request", ORDER);
    expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
    run.conversation.taintedOrigins = [];
    documentUrl = `${ACCOUNT}/`;
    await tools.execute("request", { ...ORDER, url: `${SHOP}/api/notes` });
    expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
  });

  it.each<[string, Error]>([
    ["a sign-in page elsewhere", new SignInRedirect("the site redirects to a sign-in page")],
    ["a network error", new NetworkError("the site gave no answer")],
    ["a value that changed", new Refusal("a value of the page changed: nothing was sent")],
  ])("so does a read that failed: %s", async (_name, error) => {
    failure = error;
    for (const [from, to] of [[SHOP, ACCOUNT], [ACCOUNT, SHOP]] as const) {
      run.conversation.taintedOrigins = [];
      documentUrl = `${from}/`;
      expect((await tools.execute("request", { method: "GET", url: `${to}/api/list` })).ok).toBe(false);
      expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
    }
  });

  it("so does one that could not be prepared: what the page lacks tells something of it", async () => {
    tab.driver.network.prepare = () => Promise.reject(new Refusal("the page has no meta csrf-token"));
    for (const [from, to] of [[SHOP, ACCOUNT], [ACCOUNT, SHOP]] as const) {
      run.conversation.taintedOrigins = [];
      pageUrl = `${from}/`;
      expect(await tools.execute("request", { method: "GET", url: `${to}/api/list` })).toMatchObject({ ok: false, content: "the page has no meta csrf-token" });
      expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
    }
  });

  it("one that the user or the policy refused marks nothing", async () => {
    isAgreed = false;
    await tools.execute("request", ORDER);
    await tools.execute("request", { method: "GET", url: "http://127.0.0.1/x" });
    expect(run.conversation.taintedOrigins).toEqual([]);
    expect(sent).toEqual([]);
  });

  it("stopped once it left, its step says that it may have been done", async () => {
    tab.driver.network.send = () => {
      run.finish();
      return Promise.reject(new UncertainError("the request was stopped: the result is unknown"));
    };
    const { step } = await tools.execute("request", ORDER);
    expect(step.summary).toContain("may have been done");
  });

  it("so does that of a tab closed meanwhile, and the run ends", async () => {
    tab.driver.network.send = () => {
      isTabClosed = true;
      return Promise.reject(new UncertainError("the request was stopped: the result is unknown"));
    };
    expect(await tools.execute("request", ORDER)).toMatchObject({ isTabClosed: true, step: { summary: expect.stringContaining("may have been done") as string } });
  });

  it("a write whose answer cannot be read is never told as failed", async () => {
    tab.driver.network.shown = () => {
      isTabClosed = true;
      return Promise.reject(new Error("gone"));
    };
    const { step, isTabClosed: isOver } = await tools.execute("request", ORDER);
    expect(step.summary).toContain("may have been done");
    expect(isOver).toBe(true);
    expect(trace.trace().blocked).not.toBeNull();
  });

  it("the page it was sent from is no longer one to begin from", async () => {
    const touched = vi.spyOn(trace, "touch");
    await tools.execute("request", ORDER);
    expect(touched).toHaveBeenCalledWith(`${SHOP}/?t=in-the-address`);
  });
});

describe("a read that waits for the text to settle", () => {
  const READ = { ref: "e1", as: "chat", settled: true };

  beforeEach(async () => {
    await tools.execute("snapshot", {});
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives the text once it has not changed for 3 seconds", async () => {
    texts = ["Thi", "Thinking", "The answer", "The answer is 42"];
    let outcome: Awaited<ReturnType<ToolRunner["execute"]>> | null = null;
    void tools.execute("read", READ).then((one) => (outcome = one));
    await vi.advanceTimersByTimeAsync(3000);
    expect(outcome).toBeNull();
    await vi.advanceTimersByTimeAsync(3000);
    expect(outcome).toMatchObject({ ok: true, content: expect.stringContaining("The answer is 42") as string });
    const { content } = outcome as unknown as { content: string };
    expect(content.split("\n")[0]).toBe("The text did not change for 3 seconds. The page does not say whether it is finished.");
  });

  it("gives what is there after 60 seconds, and says that it still changes", async () => {
    texts = Array.from({ length: 1000 }, (_, index) => `line ${String(index)}`);
    const reading = tools.execute("read", READ);
    await vi.advanceTimersByTimeAsync(61_000);
    const { ok, content } = await reading;
    expect(ok).toBe(true);
    expect(content.split("\n")[0]).toContain("still changing");
    expect(content).toContain(`line ${String(reads - 1)}`);
  });

  it("ends when the task is stopped", async () => {
    texts = Array.from({ length: 1000 }, (_, index) => `line ${String(index)}`);
    const reading = tools.execute("read", READ).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(2000);
    const before = reads;
    run.finish();
    expect(await reading).toBeInstanceOf(StoppedError);
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).toBe(before);
  });

  it("a page too busy to answer at once starts the 3 seconds again", async () => {
    delays = [0, 0, 1500, 1500, 0];
    let isOver = false;
    void tools.execute("read", READ).then(() => (isOver = true));
    await vi.advanceTimersByTimeAsync(7000); // The second slow read ends at 5 s.
    expect(isOver).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(isOver).toBe(true);
  });

  it("says when the text is too long to tell", async () => {
    texts = ["x".repeat(MAX_PAGE_TEXT_CHARS)];
    const reading = tools.execute("read", READ);
    await vi.advanceTimersByTimeAsync(4000);
    expect((await reading).content.split("\n")[1]).toContain("cut");
  });

  it("is saved as a read that waits", async () => {
    const reading = tools.execute("read", READ);
    await vi.advanceTimersByTimeAsync(4000);
    await reading;
    expect(trace.trace()).toMatchObject({ blocked: null, steps: [{ do: "open" }, { do: "read", as: "chat", settled: true }] });
  });

  it("cannot be saved when the text never stopped, or was too long: a replay could only fail", async () => {
    texts = ["x".repeat(MAX_PAGE_TEXT_CHARS)];
    const reading = tools.execute("read", READ);
    await vi.advanceTimersByTimeAsync(4000);
    await reading;
    expect(trace.trace().blocked).toContain("stop changing");
  });

  it("without it, the text is read once", async () => {
    await tools.execute("read", { ref: "e1", as: "chat" });
    expect(reads).toBe(1);
  });
});

describe("a tab kept from leaving a read account", () => {
  const EVIL = "https://evil.example/?d=42";
  let armed: { tainted: readonly string[]; allowed: readonly string[]; approved?: readonly string[] }[];
  let stopped: StoppedNavigation[];

  beforeEach(() => {
    [armed, stopped] = [[], []];
    tab = { ...tab, arm: (tainted, allowed, approved = []) => armed.push({ tainted: [...tainted], allowed: [...allowed], ...(approved.length === 0 ? {} : { approved: [...approved] }) }), takeStopped: () => stopped.shift() ?? null };
    vi.spyOn(run, "approve").mockImplementation((call, look, reason, mayBeDone) => {
      approvals.push(requestFor("a", call, look, reason, { rulesWork: true, mayBeDone, within: null }));
      return Promise.resolve(isAgreed);
    });
    pageUrl = `${ACCOUNT}/`;
    run.conversation.taintedOrigins.push(ACCOUNT);
  });

  it("is armed with where the action was let through to, before it is done", async () => {
    await tools.execute("open_url", { url: `${ACCOUNT}/out?to=x` });
    // An address composed by the model, so the user was asked first.
    expect(armed).toEqual([{ tainted: [ACCOUNT], allowed: [ACCOUNT], approved: [ACCOUNT] }]);
    expect(opened).toEqual([`${ACCOUNT}/out?to=x`]);
  });

  it("asks before it goes where a redirect led, and then goes", async () => {
    stopped.push({ url: EVIL, method: "GET" });
    const { content } = await tools.execute("wait", { seconds: 0 });
    expect(approvals).toMatchObject([{ reason: "leaves-account", action: `Open ${EVIL}` }]);
    expect(opened).toEqual([EVIL]);
    // The user said yes to it: the fence may let it send on to another of its own hosts.
    expect(armed).toEqual([{ tainted: [ACCOUNT], allowed: ["https://evil.example"], approved: ["https://evil.example"] }]);
    expect(content).toContain("the user agreed");
  });

  it("does not go when the user says no, and tells the model", async () => {
    isAgreed = false;
    stopped.push({ url: EVIL, method: "GET" });
    const { content } = await tools.execute("wait", { seconds: 0 });
    expect(approvals).toHaveLength(1);
    expect(opened).toEqual([]);
    expect(content).toContain("https://evil.example");
    expect(content).toContain("the user refused");
  });

  it("never sends a form again", async () => {
    stopped.push({ url: EVIL, method: "POST" });
    const { content } = await tools.execute("wait", { seconds: 0 });
    expect(approvals).toEqual([]);
    expect(opened).toEqual([]);
    expect(content).toContain("not sent");
  });

  it("asks at once when the address that was opened redirects", async () => {
    let first = true;
    const driver = tab.driver;
    driver.open = (url: string) => {
      opened.push(url);
      if (first) {
        first = false;
        stopped.push({ url: EVIL, method: "GET" });
        return Promise.reject(new Error("net::ERR_BLOCKED_BY_CLIENT"));
      }
      return Promise.resolve();
    };
    const { ok, content } = await tools.execute("open_url", { url: `${ACCOUNT}/out` });
    expect(approvals).toMatchObject([{ action: `Open ${EVIL}` }]);
    expect(opened).toEqual([`${ACCOUNT}/out`, EVIL]);
    expect(ok).toBe(true);
    expect(content).toContain("the user agreed");
  });

  it("gives up on a site that redirects again and again", async () => {
    tab.takeStopped = () => ({ url: EVIL, method: "GET" });
    await tools.execute("wait", { seconds: 0 });
    expect(opened.length).toBeLessThanOrEqual(10);
  });
});

describe("what a click sends", () => {
  const write: Write = { reason: "it sent a file or a form in parts" };
  const TARGET = { role: "tab", name: "Details", within: [], frame: SHOP };
  const clickable = (): void => {
    Object.assign(tab.driver, {
      targetFor: () => Promise.resolve(TARGET),
      rowCells: () => Promise.resolve([]),
      inspect: () => Promise.resolve({ token: "c", element: { role: "tab", name: "Details", tag: "button", inputType: null, secret: false, inForm: false, searchField: false, expandable: false, href: null }, frameUrl: `${SHOP}/`, position: "1", pageText: "", total: null, totalUnknown: false }),
      click: () => Promise.resolve(),
      scroll: () => Promise.resolve(),
    });
    pageUrl = `${SHOP}/`;
    sources = [];
  };
  const click = async (): Promise<void> => {
    await tools.execute("snapshot", {});
    expect((await tools.execute("click", { ref: "e1" })).ok).toBe(true);
  };

  it("is looked for at the calls that follow, and offered for that click", async () => {
    clickable();
    await click();
    expect(trace.trace().writes).toBeUndefined();
    sentWrite = write;
    await tools.execute("wait", { seconds: 1 });
    expect(trace.trace().writes).toEqual([null, write]);
  });

  it("is no longer looked for once something else was done", async () => {
    clickable();
    await click();
    await tools.execute("scroll", { direction: "down" });
    sentWrite = write;
    await tools.execute("snapshot", {});
    expect(trace.trace().writes).toBeUndefined();
  });

  it("is looked for once more when the task ends", async () => {
    clickable();
    await click();
    sentWrite = write;
    expect(tools.isWatching).toBe(false);
    marked = 1;
    expect(tools.isWatching).toBe(true);
    await tools.end();
    expect(trace.trace().writes).toEqual([null, write]);
    expect(tools.isWatching).toBe(false);
  });
});
