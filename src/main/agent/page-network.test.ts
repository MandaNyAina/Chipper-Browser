import { beforeEach, describe, expect, it } from "vitest";
import { MAX_PAGE_TEXT_CHARS } from "../../shared/ax-snapshot";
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
  });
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
    network = new RecordedNetwork(recorder, { cookies: () => Promise.reject(new Error("no")), isAllowed: () => true, pageUrl: () => PAGE, secrets: () => Promise.resolve({ stores, typed }) });
    add("1", `${SITE}/api`);
    await expect(network.list()).rejects.toThrow();
  });
});
