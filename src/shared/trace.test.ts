import { describe, expect, it } from "vitest";
import { fill, type LibraryStep, parseEntry, type Target } from "./library";
import { newTabMemory, type Page, requestTexts, TraceRecorder } from "./trace";

const SHOP = "https://shop.example";
const TAB = {};
const at = (path: string, tab: object = TAB): Page => ({ tab, url: `${SHOP}${path}` });
const target: Target = { role: "button", name: "Next", within: ["Orders"], frame: SHOP };
const click: LibraryStep = { do: "click", target };
const open = (path: string): LibraryStep => ({ do: "open", url: `${SHOP}${path}` });

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl";
const GITHUB = `ghp_${"a1B2".repeat(9)}`;

/** A recorder whose task opened `/`. */
function opened(): TraceRecorder {
  const recorder = new TraceRecorder();
  recorder.add(open("/"), at("/"));
  return recorder;
}
const kinds = (recorder: TraceRecorder): string[] => recorder.trace().steps.map((step) => step.do);

describe("what is written", () => {
  it("keeps the steps in order, each with the cells of its row", () => {
    const recorder = opened();
    const cells = [{ column: "Order", text: "#1", isUnique: true }];
    recorder.add({ ...click, sensitive: true }, at("/"), cells);
    expect(recorder.trace()).toEqual({ steps: [open("/"), { ...click, sensitive: true }], rowCells: [[], cells], blocked: null, needsUser: false });
  });

  it("escapes what was written, once, so that a replay gives it back", () => {
    const recorder = new TraceRecorder();
    const inRow = { ...target, row: "{{x}}" }; // As `targetOf` gives it: already escaped.
    recorder.add({ do: "open", url: `${SHOP}/?q={a}` }, at("/"));
    recorder.add({ do: "type", target: inRow, text: "Hi {name}" }, at("/"));
    recorder.add({ do: "select", target, value: "{b}" }, at("/"));
    recorder.add({ do: "expect", text: "{c}" }, at("/"));
    const { steps, blocked } = recorder.trace();
    expect(blocked).toBeNull();
    parseEntry({ version: 1, name: "n", kind: "test", description: "", params: [], needsUser: false, steps });
    expect(steps.map((step) => fill(step, {}))).toEqual([
      { do: "open", url: `${SHOP}/?q={a}` },
      { do: "type", target: { ...target, row: "{x}" }, text: "Hi {name}" },
      { do: "select", target, value: "{b}" },
      { do: "expect", text: "{c}" },
    ]);
  });

  it("writes an address as the browser reads it", () => {
    const recorder = new TraceRecorder();
    recorder.add({ do: "open", url: " HTTPS://Shop.Example/a b" }, at("/a%20b"));
    expect(recorder.trace().steps).toEqual([open("/a%20b")]);
  });

  it("gives each read a name of its own", () => {
    const recorder = opened();
    for (const as of ["sales", "sales", "sales (2)"]) {
      recorder.add({ do: "read", target: null, as }, at("/"));
    }
    expect(recorder.trace().steps.flatMap((step) => (step.do === "read" ? [step.as] : []))).toEqual(["sales", "sales (2)", "sales (2) (2)"]);
  });

  it("gives a copy", () => {
    const recorder = opened();
    (recorder.trace().steps as LibraryStep[]).pop();
    expect(kinds(recorder)).toEqual(["open"]);
  });

  it.each<[string, LibraryStep]>([
    ["a card number typed", { do: "type", target, text: "4111 1111 1111 1111" }],
    ["a card number expected", { do: "expect", text: "Card 4111111111111111" }],
    ["a card number in an address", open("/?n=4111%201111%201111%201111")],
    ["a card number with dashes in an address", open("/?a=1&n=4111-1111-1111-1111")],
    ["a card number after the hash", open("/#/pay?n=4111111111111111")],
    ["a card number alone in a query", open("/?4111111111111111")],
    ["a token in an address", open("/?access_token=abc")],
    ["a session in an address", open("/a;jsessionid=12")],
    ["a token after the hash", open("/#id=1&idToken=abc")],
    ["a sign-in code", open("/back?code=abc&state=1")],
    ["a password in an address", { do: "open", url: "https://me:pw@shop.example/" }],
  ])("%s blocks, and is not in the reason", (_name, step) => {
    const recorder = opened();
    recorder.add(step, at("/"));
    const trace = recorder.trace();
    expect(trace.steps).toEqual([open("/")]);
    expect(trace.blocked).toMatch(/^Step 2: /u);
    expect(JSON.stringify(trace)).not.toMatch(/4111|abc|me:pw|jsessionid/u);
  });

  it.each<[string, LibraryStep]>([
    ["typed", { do: "type", target, text: "my key is sk-ant-api03-AbCdEf123456789" }],
    ["chosen", { do: "select", target, value: GITHUB }],
    ["expected", { do: "expect", text: `Token: ${JWT}` }],
    ["in a path", open(`/reset/${JWT}/confirm`)],
    ["encoded in a path", open(`/x%2F${GITHUB}`)],
    ["in the name of an element", { do: "click", target: { ...target, name: `Copy ${GITHUB}` } }],
    ["in a row", { do: "click", target: { ...target, row: GITHUB } }],
    ["in the name of a read", { do: "read", target: null, as: GITHUB }],
  ])("a key %s blocks, and is not in the trace", (_name, step) => {
    const recorder = opened();
    recorder.add(step, at("/"));
    expect(recorder.trace()).toMatchObject({ steps: [open("/")], blocked: expect.stringMatching(/^Step 2: /u) as string });
    expect(JSON.stringify(recorder.trace())).not.toMatch(/sk-ant|ghp_|eyJ/u);
  });

  it.each<[string, string]>([
    ["a key after a line break", `token:\n${GITHUB}`],
    ["a key after a tab", `token:\t${GITHUB}`],
    ["a signed token after a line break", `a\r\n${JWT}`],
    ["a card number after a line break", "card:\n4111111111111111"],
    ["a card number after a tab", "card:\t4111 1111 1111 1111"],
    ["a key after an encoded line break", `token:%0A${GITHUB}`],
    ["the same beside a broken escape", `100% token:%0A${GITHUB}`],
    ["an encoded card number", "4111%201111%201111%201111"],
  ])("%s blocks", (_name, text) => {
    for (const step of [{ do: "type", target, text }, { do: "select", target, value: text }, { do: "click", target: { ...target, within: [text] } }] as const) {
      const recorder = opened();
      recorder.add(step, at("/"));
      expect(recorder.trace()).toMatchObject({ steps: [open("/")], blocked: expect.stringMatching(/^Step 2: /u) as string });
    }
  });

  it.each(["/sk-sk/hotely-v-bratislave", "/risk-management-software-2026", "/task-list-for-the-week-12345"])("an ordinary path does not block: %s", (path) => {
    const recorder = new TraceRecorder();
    recorder.add(open(path), at(path));
    expect(recorder.trace().blocked).toBeNull();
  });

  // Each passes the check of a card number, as one long id in ten does.
  it.each([
    "/orders/4222222222222", "/orders/4111111111111111", "/orders/4000000000000000006/edit", "/p/shoes-4111111111111111.html", "/a%204111111111111111",
    "/#/orders/4111111111111111", "/?ref=order-4111111111111111", "/?ids=4111111111111111,4222222222222", "/?at=1111111111111117",
  ])("a long number that is no card on its own does not block: %s", (path) => {
    const recorder = new TraceRecorder();
    recorder.add(open(path), at(path));
    expect(recorder.trace()).toMatchObject({ steps: [open(path)], blocked: null });
  });

  it("the same number still blocks when it is typed or names an element", () => {
    for (const step of [{ do: "type", target, text: "order 4111111111111111" }, { do: "click", target: { ...target, row: "4222222222222" } }] as const) {
      const recorder = opened();
      recorder.add(step, at("/"));
      expect(recorder.trace().blocked).toMatch(/^Step 2: /u);
    }
  });

  it("ordinary parameters do not block", () => {
    const recorder = new TraceRecorder();
    recorder.add(open("/?q=a&code=SUMMER&sort_key=date&page=2#keyboard"), at("/"));
    expect(recorder.trace().blocked).toBeNull();
  });
});

describe("what blocks", () => {
  it("an element that cannot be described, and nothing is added after", () => {
    const recorder = opened();
    recorder.add(null, at("/"));
    recorder.add(click, at("/"));
    recorder.add(open("/b"), at("/b"));
    expect(kinds(recorder)).toEqual(["open"]);
    expect(recorder.trace().blocked).toMatch(/^Step 2: .*told apart/u);
  });

  it("an uncertain result; the first reason stays", () => {
    const recorder = opened();
    recorder.begin();
    recorder.uncertain();
    recorder.userActed(null, false);
    expect(recorder.trace().blocked).toMatch(/^Step 2: .*may have been done/u);
  });

  it("an action that has not ended yet, until it has", () => {
    const recorder = opened();
    recorder.begin();
    expect(recorder.trace().blocked).toMatch(/^Step 2: /u);
    recorder.add(click, at("/"));
    expect(recorder.trace().blocked).toBeNull();
    recorder.begin();
    recorder.failed();
    expect(recorder.trace().blocked).toBeNull();
  });

  it("the user's input, unless it was asked for", () => {
    const recorder = opened();
    recorder.askedUser();
    recorder.userActed(at("/").url, true);
    expect(recorder.trace()).toMatchObject({ blocked: null, needsUser: true });
    recorder.userActed(at("/").url, false);
    expect(recorder.trace().blocked).toMatch(/^Step 2: you /u);
  });

  it("a step on a page that did not open as asked; opening another one is fine", () => {
    const recorder = opened();
    recorder.lost();
    recorder.add(open("/b"), at("/b"));
    expect(recorder.trace().blocked).toBeNull();
    recorder.lost();
    recorder.add(click, at("/c"));
    expect(recorder.trace().blocked).toMatch(/^Step 3: /u);
  });
});

describe("where a task starts", () => {
  it("on an open page, its address comes first", () => {
    const recorder = new TraceRecorder();
    recorder.add(click, at("/orders"));
    recorder.add(click, at("/orders"));
    expect(recorder.trace().steps).toEqual([open("/orders"), click, click]);
    expect(recorder.trace().rowCells).toHaveLength(3);
  });

  it("not on a page an earlier task or the user changed, whatever its fragment", () => {
    const memory = newTabMemory();
    new TraceRecorder(memory).touch(at("/orders").url);
    const recorder = new TraceRecorder(memory);
    recorder.add(click, at("/orders#top"));
    expect(recorder.trace()).toMatchObject({ steps: [], blocked: expect.stringMatching(/^Step 1: /u) as string });

    const other = new TraceRecorder(memory);
    other.add(click, at("/other"));
    expect(other.trace().blocked).toBeNull();

    new TraceRecorder(memory).userActed(null, true); // In a tab behind: it may be any page.
    const unsure = new TraceRecorder(memory);
    unsure.add(click, at("/other"));
    expect(unsure.trace().blocked).toMatch(/^Step 1: /u);
  });

  it("opening an address makes the page new again", () => {
    const memory = newTabMemory();
    const first = new TraceRecorder(memory);
    first.touch(at("/orders").url);
    first.add(open("/orders"), at("/orders"));
    const next = new TraceRecorder(memory);
    next.add(click, at("/orders"));
    expect(next.trace().blocked).toBeNull();
  });

  it("not on a page with no address to open", () => {
    const recorder = new TraceRecorder();
    recorder.add({ do: "scroll", direction: "down" }, { tab: TAB, url: "chrome-error://chromewebdata/" });
    expect(recorder.trace()).toMatchObject({ steps: [], blocked: expect.stringMatching(/^Step 1: /u) as string });
  });
});

describe("going back", () => {
  it("to a page of the task", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    recorder.see(at("/b"));
    recorder.add(click, at("/b"));
    recorder.add({ do: "back" }, at("/c"), [], at("/b"));
    expect(recorder.trace().blocked).toBeNull();
  });

  it("not to a page of an earlier task: a replay has no such page", () => {
    const recorder = new TraceRecorder();
    recorder.see(at("/before"));
    recorder.add({ do: "back" }, at("/now"), [], at("/before"));
    expect(recorder.trace().steps).toEqual([open("/now")]);
    expect(recorder.trace().blocked).toMatch(/^Step 2: /u);
  });

  it("not past a page that did not open as asked: a replay would land elsewhere", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    recorder.see(at("/b"));
    recorder.lost();
    recorder.see(at("/"));
    recorder.add(open("/c"), at("/c"));
    recorder.add({ do: "back" }, at("/c"), [], at("/"));
    expect(recorder.trace().blocked).toMatch(/^Step 4: /u);
  });
});

describe("a popup", () => {
  const popup = {};

  it("that a click opened is followed", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    recorder.add(click, at("/popup", popup));
    expect(recorder.trace().blocked).toBeNull();
  });

  it("that closed blocks: the user may have closed it", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    recorder.add(click, at("/popup", popup));
    recorder.add(click, at("/"));
    expect(recorder.trace().blocked).toMatch(/^Step 4: /u);
  });

  it("that came after something else than a click or a key blocks", () => {
    const recorder = opened();
    recorder.add({ do: "scroll", direction: "down" }, at("/"));
    recorder.add({ do: "read", target: null, as: "page" }, at("/popup", popup));
    expect(recorder.trace().blocked).toMatch(/^Step 3: /u);
  });

  it("that was only looked at, and closed before anything was done in it, blocks too", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    recorder.see(at("/popup", popup));
    recorder.add({ do: "read", target: null, as: "page" }, at("/"));
    expect(recorder.trace().blocked).toMatch(/^Step 3: /u);
  });

  it("where a follow-up starts, and that gives way to the tab behind it, blocks", () => {
    const memory = newTabMemory();
    const first = new TraceRecorder(memory);
    first.add(open("/"), at("/"));
    first.add(click, at("/"));
    first.add({ do: "read", target: null, as: "page" }, at("/popup", popup));
    const next = new TraceRecorder(memory);
    next.add(click, at("/popup", popup));
    next.add({ do: "read", target: null, as: "page" }, at("/c"));
    expect(next.trace().steps).toEqual([open("/popup"), click]);
    expect(next.trace().blocked).toMatch(/^Step 3: /u);
  });

  it("opening an address works in whichever tab is in front, but not going back from it", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    recorder.add(click, at("/popup", popup));
    recorder.add(open("/b"), at("/b"));
    expect(recorder.trace().blocked).toBeNull();
    recorder.add({ do: "back" }, at("/b"), [], at("/"));
    expect(recorder.trace().blocked).toMatch(/^Step 5: /u);
  });
});

describe("a request", () => {
  type Step = Extract<LibraryStep, { do: "request" }>;
  const request = (more: object = {}, extract: Step["extract"] = []): Step => ({
    do: "request", answer: "json", extract, request: { method: "GET", url: `${SHOP}/api/orders?from=2026-01-01`, headers: {}, body: null, holes: [], ...more },
  });
  const uses = (name: string): Step => request({ headers: { "x-id": "" }, holes: [{ at: "/headers/x-id", value: { ref: "answer", name } }] });
  const id = [{ path: "id", as: "id" }];

  it("is written as it was sent", () => {
    const recorder = opened();
    recorder.add(request({}, id), at("/"));
    expect(recorder.trace()).toMatchObject({ steps: [open("/"), request({}, id)], blocked: null });
  });

  it("each answer has a name of its own, which the requests after it follow", () => {
    const recorder = opened();
    recorder.add(request({}, id), at("/"));
    recorder.add({ ...uses("id"), extract: id }, at("/"));
    recorder.add(uses("id"), at("/"));
    recorder.add({ do: "read", target: null, as: "answer" }, at("/"));
    const { steps, blocked } = recorder.trace();
    expect(blocked).toBeNull();
    expect(steps[2]).toMatchObject({ extract: [{ as: "id (2)" }], request: { holes: [{ value: { name: "id" } }] } });
    expect(steps[3]).toMatchObject({ request: { holes: [{ value: { name: "id (2)" } }] } });
    expect(steps[4]).toMatchObject({ as: "answer (2)" }); // The step before reads its whole answer.
    parseEntry({ version: 2, name: "n", kind: "action", description: "", params: [], needsUser: false, steps });
  });

  it("one that sends an answer no recorded step gives blocks", () => {
    const recorder = opened();
    recorder.add(request({}, id), at("/"));
    recorder.forgetAnswers(["id"]);
    recorder.add(uses("id"), at("/"));
    expect(recorder.trace().blocked).toMatch(/^Step 3: .*answer/u);
  });

  it.each<[string, LibraryStep]>([
    ["a key in a header", request({ headers: { "x-note": GITHUB } })],
    ["a key as the name of a header", request({ headers: { [GITHUB]: "1" } })],
    ["a key as the name of a field", request({ url: `${SHOP}/a?${GITHUB}=1` })],
    ["a key in the path", request({ url: `${SHOP}/a/${GITHUB}` })],
    ["a card number in the address", request({ url: `${SHOP}/a?n=4111%201111%201111%201111` })],
    ["a token in the address", request({ url: `${SHOP}/a?access_token=abc` })],
    ["a header named as a credential", request({ headers: { "x-api-key": "abc123" } })],
    ["a session in the body", request({ method: "POST", body: { type: "json", value: { user: { sessionId: "abc" } } } })],
    ["a key in a path of the answer", request({}, [{ path: `data.${GITHUB}`, as: "a" }])],
    ["a key as the name of an answer", request({}, [{ path: "data", as: GITHUB }])],
    ["a key as the end of a stream", { ...request(), stream: { endMarker: GITHUB, timeoutMs: 1000 } }],
    ["a key as the name of a reference", request({ headers: { "x-id": "" }, holes: [{ at: "/headers/x-id", value: { ref: "local", name: GITHUB } }] })],
  ])("%s blocks, and is not in the trace", (_name, step) => {
    const recorder = opened();
    recorder.add(step, at("/"));
    expect(recorder.trace()).toMatchObject({ steps: [open("/")], blocked: expect.stringMatching(/^Step 2: it holds/u) as string });
    expect(JSON.stringify(recorder.trace())).not.toContain(GITHUB);
  });

  it("a secret of the page blocks too", () => {
    const recorder = opened();
    recorder.heldSecret();
    expect(recorder.trace().blocked).toMatch(/^Step 2: it holds/u);
  });

  it("its texts are the names and the values, without the site", () => {
    const texts = requestTexts({ ...request({ headers: { "x-t": "", "x-a": "b" }, holes: [{ at: "/headers/x-t", value: { ref: "meta", name: "csrf" } }] }, [{ path: "data.id", as: "it" }]), stream: { endMarker: "[DONE]", timeoutMs: 1000 } });
    for (const text of ["api", "orders", "from", "2026-01-01", "x-t", "csrf", "x-a", "b", "data.id", "it", "[DONE]"]) {
      expect(texts, text).toContain(text);
    }
    expect(texts.join(" ")).not.toContain("shop.example");
  });
});

it("a read that waits is kept as such", () => {
  const recorder = opened();
  recorder.add({ do: "read", target, as: "chat", settled: true }, at("/"));
  expect(recorder.trace()).toMatchObject({ steps: [open("/"), { do: "read", as: "chat", settled: true }], blocked: null });
});

describe("what a click was seen sending", () => {
  const request = (text: string): LibraryStep => ({
    do: "request", answer: "json", extract: [],
    request: { method: "POST", url: `${SHOP}/api`, headers: {}, body: { type: "json", value: { note: text } }, holes: [] },
  });

  it("is kept beside its step, and held to what any step of a file is", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    const step = request("hello");
    recorder.sent(recorder.length - 1, step.do === "request" ? { request: step } : null);
    expect(recorder.trace().writes?.at(-1)).toEqual({ request: step });
    const leaked = request(GITHUB);
    recorder.sent(recorder.length - 1, leaked.do === "request" ? { request: leaked } : null);
    expect(recorder.trace().writes?.at(-1)).toHaveProperty("reason");
    expect(JSON.stringify(recorder.trace())).not.toContain(GITHUB);
    expect(recorder.trace().blocked).toBeNull();
    recorder.sent(recorder.length - 1, null);
    expect(recorder.trace().writes).toBeUndefined();
  });
});

describe("a click that opens a tab", () => {
  it("is marked, for what replays it elsewhere to follow", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    recorder.see(at("/popup", {}));
    expect(recorder.trace().steps.at(-1)).toMatchObject({ do: "click", popup: true });
    expect(recorder.trace().blocked).toBeNull();
  });

  it("is not one that stayed on its tab", () => {
    const recorder = opened();
    recorder.add(click, at("/"));
    recorder.see(at("/next"));
    expect(recorder.trace().steps.at(-1)).not.toHaveProperty("popup");
  });
});
