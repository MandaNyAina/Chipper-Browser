import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_PAGE_TEXT_CHARS } from "../../shared/ax-snapshot";
import type { RequestRef } from "../../shared/request";
import { type CookieSeen, type PageStores, RecordedNetwork } from "./page-network";
import { RequestRecorder } from "./request-recorder";

const SITE = "https://shop.example";
const PAGE = `${SITE}/app`;
const SESSION = "session+5f0c/1b7";
const TOKEN = "csrf-83ab6d20c4";

let recorder: RequestRecorder;
let network: RecordedNetwork;
let cookies: CookieSeen[];
let stores: PageStores[];
let typed: string[];
let answers: Map<string, string>;

const sender = { prepare: vi.fn(), send: vi.fn(), stop: vi.fn() };
const EMPTY: PageStores = { meta: [], local: [], session: [], isComplete: true };

beforeEach(() => {
  cookies = [{ name: "sid", value: SESSION, domain: "shop.example", httpOnly: true }];
  stores = [EMPTY];
  typed = [];
  answers = new Map();
  recorder = new RequestRecorder((_method, { requestId }) => Promise.resolve({ body: answers.get(requestId) ?? "", base64Encoded: false }), () => PAGE);
  network = new RecordedNetwork(recorder, {
    cookies: () => Promise.resolve(cookies),
    isAllowed: (url) => !url.includes("192.168."),
    pageUrl: () => PAGE,
    secrets: () => Promise.resolve({ stores, typed }),
  }, sender);
});

function add(id: string, url: string, body = "{}", request: object = {}, documentURL = PAGE): void {
  answers.set(id, body);
  recorder.onEvent("Network.requestWillBeSent", { requestId: id, documentURL, type: "Fetch", request: { url, method: "GET", headers: {}, ...request } }, "");
  recorder.onEvent("Network.responseReceived", { requestId: id, response: { status: 200, headers: { "content-type": "application/json" }, mimeType: "" } }, "");
  recorder.onEvent("Network.loadingFinished", { requestId: id, encodedDataLength: 1 }, "");
}

describe("the list", () => {
  it("masks its addresses and gives no header nor body", async () => {
    add("1", `${SITE}/api?s=${encodeURIComponent(SESSION)}`, "body");
    expect(await network.list()).toEqual([
      { id: "r1", method: "GET", url: `${SITE}/api?s=[secret]`, documentUrl: PAGE, status: 200, contentType: "application/json", size: 4 },
    ]);
  });

  it("leaves out a request to a private address, or from one, rather than failing", async () => {
    add("1", "http://192.168.1.1/admin");
    add("2", `${SITE}/api`, "{}", {}, "http://192.168.1.1/");
    add("3", `${SITE}/ok`);
    expect((await network.list()).map(({ id }) => id)).toEqual(["r3"]);
    expect(await network.detail("r1")).toBeNull();
    expect(network.sources().join()).not.toContain("192.168");
  });

  it("tells where it came from: the page of each request and the site that answered, without their addresses", async () => {
    add("1", "https://api.example/x?token=1", "{}", {}, "https://admin.example.com/a?secret=1");
    await network.list();
    expect(network.sources()).toEqual(["https://admin.example.com/", "https://api.example/"]);
    add("2", `${SITE}/x`);
    await network.detail("r2");
    expect(network.sources()).toEqual([`${SITE}/`]);
  });
});

describe("the detail", () => {
  it("is gone once all is forgotten", async () => {
    add("1", `${SITE}/api`);
    expect(await network.detail("r1")).not.toBeNull();
    network.forget();
    expect(await network.detail("r1")).toBeNull();
    expect(await network.list()).toEqual([]);
  });

  it("hides what is under the name of a secret, however short, in bodies and addresses", async () => {
    add("1", `${SITE}/api?access_token=ab1&keywords=shoes`, '{"refresh_token":"r2","keywords":"boots","user":{"password":"pw"},"apiKeys":["k9","k8"],"count":3}', {
      method: "POST",
      postData: "user=ann&password=zz&keywords=hats",
    });
    expect(await network.detail("r1")).toMatchObject({
      url: `${SITE}/api?access_token=[secret]&keywords=shoes`,
      requestBody: "user=ann&password=[secret]&keywords=hats",
      responseBody: '{"refresh_token":"[secret]","keywords":"boots","user":{"password":"[secret]"},"apiKeys":["[secret]","[secret]"],"count":3}',
    });
  });

  it("hides them in an answer of ours, also in the parts asked for and in a part of a text", async () => {
    const answer = { url: `${SITE}/api?session=q1`, status: 200, contentType: "application/json", text: '{"access_token":"t0k","name":"Ann"}', end: "closed" as const, isCut: false };
    expect(await network.shown(answer, ["t0k", "Ann"])).toMatchObject({
      url: `${SITE}/api?session=[secret]`,
      text: '{"access_token":"[secret]","name":"Ann"}',
      values: [{ text: "[secret]" }, { text: "Ann" }],
    });
    expect((await network.shown({ ...answer, text: '{"name":"Ann","password":"half', isCut: true }, [])).text).toBe('{"name":"Ann","password":"[secret]');
  });

  it("masks cookies, storage, meta tags and headers wherever they are", async () => {
    stores = [{ ...EMPTY, meta: [["csrf-token", TOKEN], ["description", "A nice shop"]], local: [["token", "stored-19e7f4a0"], ["user", '{"mail":"me@shop.example"}']], session: [["tab", "tab-value-1"]] }];
    add("1", `${SITE}/api`, `A nice shop ${SESSION} ${encodeURIComponent(SESSION)} ${Buffer.from(SESSION).toString("base64")} stored-19e7f4a0 me@shop.example tab-value-1`, {
      headers: { "X-Csrf-Token": TOKEN, authorization: "Bearer short-1" },
    });
    expect(await network.detail("r1")).toMatchObject({
      requestHeaders: { "x-csrf-token": "[secret: meta csrf-token]", authorization: "[secret: header authorization]" },
      responseBody: "A nice shop [secret] [secret] [secret] [secret: local token] [secret] [secret: session tab]",
    });
  });

  it("never shows a header named as a secret, however short", async () => {
    add("1", `${SITE}/api`, "{}", { headers: { "x-api-key": "abc", "x-plain": "abc" } });
    expect((await network.detail("r1"))?.requestHeaders).toEqual({ "x-api-key": "[secret]", "x-plain": "abc" });
  });

  it("names a cookie only when the page can read it", async () => {
    cookies = [
      { name: "xsrf", value: "readable-value", domain: ".shop.example", httpOnly: false },
      { name: "far", value: "elsewhere-value", domain: "other.example", httpOnly: false },
    ];
    add("1", `${SITE}/api`, "readable-value elsewhere-value");
    expect((await network.detail("r1"))?.responseBody).toBe("[secret: cookie xsrf] [secret]");
  });

  it("names only the storage of the page itself, not that of a frame", async () => {
    stores = [EMPTY, { ...EMPTY, local: [["token", "framed-value"]] }];
    add("1", `${SITE}/api`, "framed-value");
    expect((await network.detail("r1"))?.responseBody).toBe("[secret]");
  });

  it("still masks a value the page no longer has", async () => {
    stores = [{ ...EMPTY, local: [["token", "gone-value"]] }];
    await network.list();
    stores = [EMPTY];
    add("1", `${SITE}/api`, "gone-value");
    expect((await network.detail("r1"))?.responseBody).toBe("[secret: local token]");
  });

  it("a body with what was typed in a secret field, or a card number, is replaced by a note", async () => {
    typed = ['a"b1'];
    add("1", `${SITE}/api?p=a%22b1`, "card 4111 1111 1111 1111", { method: "POST", postData: JSON.stringify({ password: 'a"b1' }), headers: { "x-p": 'a"b1' } });
    const detail = await network.detail("r1");
    expect(detail).toMatchObject({ url: `${SITE}/[secret]`, requestBody: null, responseBody: null, requestHeaders: { "x-p": "[secret]" } });
    expect(detail?.note).toContain("request body");
    expect(detail?.note).toContain("response body");
  });

  it("masks a value stored as a JSON string, without its quotes", async () => {
    stores = [{ ...EMPTY, local: [["token", '"quoted-value"'], ["other", "%22encoded-value%22"]] }];
    cookies = [{ name: "c", value: "%22cookie-value%22" }];
    add("1", `${SITE}/api`, "Bearer quoted-value encoded-value cookie-value", { headers: { "x-plain": "quoted-value" } });
    expect(await network.detail("r1")).toMatchObject({ responseBody: "Bearer [secret] [secret] [secret]", requestHeaders: { "x-plain": "[secret]" } });
  });

  it("a short text typed in a secret field does not hide the site of every address", async () => {
    typed = ["shop"];
    add("1", `${SITE}/api`);
    add("2", `${SITE}/shop?x=1`);
    expect((await network.list()).map(({ url }) => url)).toEqual([`${SITE}/api`, `${SITE}/[secret]`]);
  });

  it("cuts a long address or header without showing the start of a secret", async () => {
    const value = "a readable phrase, but one kept in the storage";
    stores = [{ ...EMPTY, local: [["phrase", value]] }];
    const filler = "x ".repeat(990);
    add("1", `${SITE}/${"y/".repeat(980)}${encodeURIComponent(value)}${"&z".repeat(1_000_000)}`, "{}", { headers: { "x-long": `${filler}${value}${" z".repeat(100_000)}` } });
    const start = performance.now();
    const text = JSON.stringify([await network.list(), await network.detail("r1")]);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(text).not.toContain("a readable");
    expect(text).not.toContain("a%20readable");
    expect(text.length).toBeLessThan(15_000);
  });

  it("bounds the headers in all, and says so", async () => {
    add("1", `${SITE}/api`, "{}", { headers: Object.fromEntries(Array.from({ length: 90 }, (_, index) => [`x-${String(index)}`, "a b ".repeat(400)])) });
    const { requestHeaders = {}, note } = (await network.detail("r1")) ?? {};
    expect(JSON.stringify(requestHeaders).length).toBeLessThan(12_000);
    expect(note).toContain("headers");
  });

  it("says when what the page stores could not all be learned", async () => {
    add("1", `${SITE}/api`);
    expect((await network.detail("r1"))?.note).toBeNull();
    stores = [{ ...EMPTY, isComplete: false }];
    expect((await network.detail("r1"))?.note).toContain("stores");
    stores = [{ ...EMPTY, local: [["cache", JSON.stringify(Array.from({ length: 9000 }, (_, index) => `article-${String(index)}`))]] }];
    expect((await network.detail("r1"))?.note).toContain("stores");
  });

  it("cuts a body after it was masked", async () => {
    add("1", `${SITE}/api`, `${"x ".repeat(MAX_PAGE_TEXT_CHARS / 2 - 4)}${SESSION}`);
    const { responseBody, note } = (await network.detail("r1")) ?? {};
    expect(responseBody).toHaveLength(MAX_PAGE_TEXT_CHARS);
    expect(responseBody?.endsWith("[secret]")).toBe(true);
    expect(note).toBeNull();
    add("2", `${SITE}/api`, "y ".repeat(MAX_PAGE_TEXT_CHARS));
    expect((await network.detail("r2"))?.note).toContain("cut");
  });

  it("fails when the secrets of the page cannot be read", async () => {
    network = new RecordedNetwork(recorder, { cookies: () => Promise.reject(new Error("no")), isAllowed: () => true, pageUrl: () => PAGE, secrets: () => Promise.resolve({ stores, typed }) }, sender);
    add("1", `${SITE}/api`);
    await expect(network.list()).rejects.toThrow();
  });
});

describe("an answer to a request of ours", () => {
  const answer = { status: 200, url: `${SITE}/api?s=${encodeURIComponent(SESSION)}`, contentType: "application/json", text: `{"id":7,"s":"${SESSION}"}`, end: "closed", isCut: false } as const;

  it("is masked, with the values taken from it", async () => {
    expect(await network.shown(answer, ["7", SESSION])).toEqual({ url: `${SITE}/api?s=[secret]`, contentType: "application/json", text: '{"id":7,"s":"[secret]"}', isCut: false, values: [{ text: "7", isCut: false }, { text: "[secret]", isCut: false }], note: null, isMaskComplete: true });
  });

  it("hides what the answer itself made a secret", async () => {
    cookies = [{ name: "sid", value: "rotated-value-22", domain: "shop.example", httpOnly: true }];
    expect((await network.shown({ ...answer, text: "rotated-value-22" }, [])).text).toBe("[secret]");
  });

  it("is masked, then cut", async () => {
    const { text, note } = await network.shown({ ...answer, text: `${"x ".repeat(MAX_PAGE_TEXT_CHARS / 2 - 4)}${SESSION} ${"y ".repeat(50)}`, isCut: true }, []);
    expect(text?.length).toBeLessThanOrEqual(MAX_PAGE_TEXT_CHARS);
    expect(text).not.toContain(SESSION.slice(0, 7));
    expect(note).toContain("its end is missing");
    expect(note).toContain("is cut");
  });

  it("is not shown with what was typed, a card or bytes", async () => {
    typed = ["hunter22"];
    expect(await network.shown({ ...answer, text: "a hunter22" }, ["hunter22", "ok"])).toMatchObject({ text: null, values: [{ text: null }, { text: "ok" }] });
    expect(await network.shown({ ...answer, text: "4111 1111 1111 1111" }, [])).toMatchObject({ text: null });
    expect(await network.shown({ ...answer, text: "a\0b" }, [])).toMatchObject({ text: null });
  });

  it("says which of the text and the values is cut, and when secrets may be missed", async () => {
    const long = "y ".repeat(MAX_PAGE_TEXT_CHARS);
    expect(await network.shown({ ...answer, text: long }, ["7", long])).toMatchObject({ isCut: true, values: [{ isCut: false }, { isCut: true }], isMaskComplete: true });
    stores = [{ ...EMPTY, isComplete: false }];
    expect(await network.shown(answer, [])).toMatchObject({ isCut: false, isMaskComplete: false });
  });

  it.each([{ end: "timeout" }, { end: "marker" }, { end: "silent" }, { isCut: true }] as const)("hides the start of a secret at the end of a part: %o", async (more) => {
    const text = `a ${SESSION.slice(0, 5)}`;
    expect((await network.shown({ ...answer, ...more, text }, [])).text).toBe("a [secret]");
    expect((await network.shown({ ...answer, text }, [])).text).toBe(text);
  });

  it("hides each value that was sent, a short one where it stands alone, but not an ordinary value of an answer", async () => {
    await network.send("t", {} as never);
    const learn = sender.send.mock.lastCall?.[2] as (value: string, ref: RequestRef) => void;
    learn("sent-value-9", { ref: "meta", name: "nonce" });
    learn("k7ab", { ref: "meta", name: "short" });
    learn("fr", { ref: "meta", name: "lang" });
    learn("42", { ref: "answer", name: "id" });
    expect((await network.shown({ ...answer, text: "sent-value-9 42" }, [])).text).toBe("[secret: meta nonce] 42");
    expect(await network.shown({ ...answer, text: "fr k7ab xk7abz" }, ["k7ab"])).toMatchObject({ text: "fr [secret: meta short] xk7abz", values: [{ text: "[secret: meta short]" }], note: null });
    add("1", `${SITE}/api?k=k7ab`, "k7ab", { headers: { "x-k": "k7ab" } });
    expect(JSON.stringify(await network.detail("r1"))).not.toContain("k7ab");
  });

  it.each(["timeout", "silent", "marker"] as const)("hides the start of a short value that was sent at the end of a part: %s", async (end) => {
    await network.send("t", {} as never);
    const learn = sender.send.mock.lastCall?.[2] as (value: string, ref: RequestRef) => void;
    learn("k7ab", { ref: "meta", name: "short" });
    expect((await network.shown({ ...answer, end, text: "id 7, k7a" }, [])).text).toBe("id 7, [secret]");
  });

  it("tells the sender which kept value is a secret of the page", async () => {
    typed = ["hunter22"];
    await network.prepare({} as never, new Map());
    const isSecret = sender.prepare.mock.lastCall?.[2] as (value: string) => Promise<boolean>;
    expect(await Promise.all([SESSION, "hunter22", "order-12345"].map(isSecret))).toEqual([true, true, false]);
  });
});

describe("what may be written in a file", () => {
  it("nothing that the page or the browser keeps as a secret, however it is written", async () => {
    stores = [{ ...EMPTY, meta: [["csrf-token", TOKEN]] }];
    typed = ["pw1"];
    for (const text of [SESSION, encodeURIComponent(SESSION), `a ${TOKEN} b`, "my pw1", "4111 1111 1111 1111"]) {
      expect(await network.holdsSecret(["orders", text]), text).toBe(true);
    }
    expect(await network.holdsSecret(["orders", "2026-01-01", "x-csrf-token", ""])).toBe(false);
  });

  it("nor a value equal to a cookie, too short to be masked", async () => {
    cookies = [{ name: "sid", value: "ab12" }, { name: "lang", value: "fr-FR", httpOnly: false }];
    expect(await network.holdsSecret(["ab12"])).toBe(true);
    expect(await network.holdsSecret(["fr-FR", "ab123"])).toBe(false);
  });

  it("nothing at all when the page stores too much to know", async () => {
    stores = [{ ...EMPTY, isComplete: false }];
    expect(await network.holdsSecret(["orders"])).toBe(true);
  });
});

describe("the write a click sent", () => {
  const AT = 50_000_000;
  const click = (id: string, request: object, more: { seconds?: number; type?: string; documentURL?: string } = {}): void => {
    answers.set(id, "{}");
    recorder.onEvent("Network.requestWillBeSent", { requestId: id, documentURL: more.documentURL ?? PAGE, type: more.type ?? "Fetch", wallTime: (AT + (more.seconds ?? 0) * 1000) / 1000, request: { url: `${SITE}/api/orders`, method: "POST", headers: {}, ...request } }, "");
    recorder.onEvent("Network.responseReceived", { requestId: id, response: { status: 201, headers: { "content-type": "application/json" }, mimeType: "" } }, "");
    recorder.onEvent("Network.loadingFinished", { requestId: id, encodedDataLength: 1 }, "");
  };
  const body = (value: object): object => ({ headers: { "Content-Type": "application/json" }, postData: JSON.stringify(value) });

  it("is built with the secret as a reference to where the page keeps it, and no value of it", async () => {
    stores = [{ ...EMPTY, meta: [["csrf-token", TOKEN]] }];
    const mark = network.mark();
    click("1", { headers: { "Content-Type": "application/json", "X-CSRF-Token": TOKEN }, postData: '{"qty":2}' });
    const write = await network.writeSince(mark, AT, PAGE);
    expect(write).toMatchObject({ request: { request: { holes: [{ at: "/headers/x-csrf-token", value: { ref: "meta", name: "csrf-token" } }] } } });
    expect(JSON.stringify(write)).not.toContain(TOKEN);
  });

  it("counts only what was sent after the click, soon after it, by the page", async () => {
    click("1", body({ n: 1 }), { seconds: -10 });
    const mark = network.mark();
    click("2", body({ n: 2 }), { seconds: 10 });
    click("3", body({ n: 3 }), { documentURL: "https://ads.example/" });
    expect(await network.writeSince(mark, AT, PAGE)).toBeNull();
  });

  it("takes a header the page was already sending, and refuses one that only the write had", async () => {
    const headers = { authorization: "Bearer 9f8e7d6c5b4a" };
    let mark = network.mark();
    click("1", { headers, postData: "{}" });
    expect(await network.writeSince(mark, AT, PAGE)).toMatchObject({ reason: expect.stringContaining("secret") as string });
    network.forget();
    click("2", { method: "GET", headers }, { seconds: -10 });
    mark = network.mark();
    click("3", { headers, postData: "{}" });
    expect(await network.writeSince(mark, AT, PAGE)).toMatchObject({ request: { request: { holes: [{ at: "/headers/authorization", value: { ref: "header", name: "authorization" } }] } } });
  });

  it("refuses what was typed in a secret field, and a cookie the page cannot read", async () => {
    typed = ["pw9"];
    let mark = network.mark();
    click("1", body({ note: "pw9" }));
    expect(await network.writeSince(mark, AT, PAGE)).toHaveProperty("reason");
    mark = network.mark();
    click("2", body({ note: SESSION }));
    expect(await network.writeSince(mark, AT, PAGE)).toHaveProperty("reason");
  });

  it("says so when a form loaded a page", async () => {
    const mark = network.mark();
    click("1", { postData: "a=1" }, { type: "Document" });
    expect(await network.writeSince(mark, AT, PAGE)).toMatchObject({ reason: expect.stringContaining("form") as string });
  });

  it("refuses when what the page keeps cannot all be known", async () => {
    stores = [{ ...EMPTY, isComplete: false }];
    const mark = network.mark();
    click("1", body({ n: 1 }));
    expect(await network.writeSince(mark, AT, PAGE)).toHaveProperty("reason");
  });
});

// A secret that no reference names must not pass for plain text.
it("a short cookie that only the browser can read keeps the click", async () => {
  cookies = [{ name: "sid", value: "k3y9", domain: "shop.example", httpOnly: true }];
  const mark = network.mark();
  recorder.onEvent("Network.requestWillBeSent", { requestId: "1", documentURL: PAGE, type: "Fetch", wallTime: 1000, request: { url: `${SITE}/api`, method: "POST", headers: { "content-type": "application/json" }, postData: '{"v":"k3y9"}' } }, "");
  recorder.onEvent("Network.responseReceived", { requestId: "1", response: { status: 200, headers: {}, mimeType: "" } }, "");
  expect(await network.writeSince(mark, 1_000_000, PAGE)).toHaveProperty("reason");
});
