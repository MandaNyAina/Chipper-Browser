import { beforeEach, describe, expect, it } from "vitest";
import { parseRequest } from "../../shared/request";
import { RequestRecorder } from "./request-recorder";

const SITE = "https://shop.example";
const PAGE = `${SITE}/app`;
const KIB = 1024;

let recorder: RequestRecorder;
let pageUrl: string;
let bodies: Map<string, { body: string; base64Encoded: boolean }>;
let posts: Map<string, string>;
let asked: string[];

beforeEach(() => {
  pageUrl = PAGE;
  bodies = new Map();
  posts = new Map();
  asked = [];
  recorder = new RequestRecorder(
    (method, { requestId }) => {
      asked.push(`${method} ${requestId}`);
      const post = posts.get(requestId);
      const answer = method === "Network.getResponseBody" ? bodies.get(requestId) : post === undefined ? undefined : { postData: post };
      return answer === undefined ? Promise.reject(new Error("No resource with given identifier found")) : Promise.resolve(answer);
    },
    () => pageUrl,
  );
});

interface Options {
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly postData?: string;
  readonly hasPostData?: boolean;
  readonly urlFragment?: string;
  readonly type?: string;
  readonly documentURL?: string;
  readonly redirectResponse?: object;
  readonly sessionId?: string;
}

function begin(requestId: string, url: string, options: Options = {}): void {
  const { method = "GET", headers = {}, type = "Fetch", documentURL = PAGE, redirectResponse, sessionId = "", ...rest } = options;
  recorder.onEvent(
    "Network.requestWillBeSent",
    { requestId, documentURL, type, request: { url, method, headers, ...rest }, ...(redirectResponse === undefined ? {} : { redirectResponse }) },
    sessionId,
  );
}
/** The headers as sent, which alone tell the size of a body. */
function sent(requestId: string, length: number | null): void {
  recorder.onEvent("Network.requestWillBeSentExtraInfo", { requestId, headers: length === null ? {} : { "Content-Length": String(length) } }, "");
}
function end(requestId: string, body = "{}", headers: Record<string, string> = { "Content-Type": "application/json" }): void {
  bodies.set(requestId, { body, base64Encoded: false });
  recorder.onEvent("Network.responseReceived", { requestId, response: { status: 200, headers, mimeType: "application/json" } }, "");
  recorder.onEvent("Network.loadingFinished", { requestId, encodedDataLength: 10 }, "");
}
const urls = (): string[] => recorder.exchanges().map(({ url }) => url);
const get = (path: string, headers = {}): boolean => recorder.hasSent(parseRequest({ method: "GET", url: SITE + path, headers }));

describe("what is kept", () => {
  it("keeps a request with its answer", async () => {
    begin("1", `${SITE}/api/orders?a=1`, { headers: { "X-Csrf-Token": "abc" }, method: "POST", postData: '{"a":1}', hasPostData: true });
    end("1", '{"orders":[]}');
    await recorder.settled();
    expect(recorder.exchanges()).toEqual([
      {
        id: "r1", method: "POST", url: `${SITE}/api/orders?a=1`, documentUrl: PAGE, status: 200, contentType: "application/json", size: 13,
        requestHeaders: { "x-csrf-token": "abc" }, requestBody: '{"a":1}', responseHeaders: { "content-type": "application/json" }, responseBody: '{"orders":[]}', notes: [],
      },
    ]);
  });

  it("keeps XHR and fetch only, of web addresses", () => {
    for (const type of ["Document", "Script", "Image", "Preflight", "Ping", "EventSource"]) {
      begin(type, `${SITE}/${type}`, { type });
    }
    begin("data", "data:text/plain,hello");
    begin("blank", `${SITE}/blank`, { documentURL: "about:srcdoc" });
    begin("xhr", `${SITE}/xhr`, { type: "XHR" });
    expect(urls()).toEqual([`${SITE}/xhr`]);
  });

  it("a frame of another site is not covered", () => {
    begin("1", "https://other.example/api", { sessionId: "s1", documentURL: "https://other.example/" });
    expect(urls()).toEqual([]);
  });

  it("the 201st request puts the oldest out", () => {
    for (let index = 0; index < 201; index++) {
      begin(String(index), `${SITE}/${String(index)}`);
    }
    expect(urls()).toHaveLength(200);
    expect(urls()[0]).toBe(`${SITE}/1`);
    expect(get("/0")).toBe(false);
  });

  it("a body over 512 KiB is left out, and 16 MiB in all put the oldest out", async () => {
    begin("big", `${SITE}/big`, { method: "POST", postData: "x".repeat(512 * KIB + 1) });
    end("big", "é".repeat(256 * KIB + 1));
    await recorder.settled();
    expect(recorder.exchanges()[0]).toMatchObject({ requestBody: null, responseBody: null, size: 512 * KIB + 2 });
    expect(recorder.exchanges()[0]?.notes).toHaveLength(2);
    for (let index = 0; index < 40; index++) {
      begin(String(index), `${SITE}/${String(index)}`);
      end(String(index), "x".repeat(512 * KIB));
      await recorder.settled();
    }
    const kept = recorder.exchanges();
    expect(kept.length).toBeLessThan(32);
    expect(kept.length).toBeGreaterThan(29);
    expect(kept.at(-1)?.url).toBe(`${SITE}/39`);
  });

  it("asks for a request body the event leaves out, and says when there is none", async () => {
    posts.set("1", "whole");
    begin("1", `${SITE}/1`, { method: "POST", hasPostData: true });
    sent("1", 5);
    sent("2", 5); // It may come first.
    begin("2", `${SITE}/2`, { method: "POST", hasPostData: true });
    await recorder.settled();
    expect(recorder.exchanges().map(({ requestBody }) => requestBody)).toEqual(["whole", null]);
    expect(recorder.exchanges()[1]?.notes.join()).toContain("request body");
  });

  it("does not ask for a request body that is too large, or of an unknown size", async () => {
    for (const [id, length] of [["large", 512 * KIB + 1], ["unknown", null]] as const) {
      begin(id, `${SITE}/${id}`, { method: "POST", hasPostData: true });
      sent(id, length);
    }
    begin("untold", `${SITE}/untold`, { method: "POST", hasPostData: true });
    await recorder.settled();
    expect(asked).toEqual([]);
    for (const { requestBody, notes } of recorder.exchanges()) {
      expect(requestBody).toBeNull();
      expect(notes.join()).toContain("request body");
    }
  });

  it("does not ask for an answer that is too large", async () => {
    begin("1", `${SITE}/1`);
    for (let index = 0; index < 3; index++) {
      recorder.onEvent("Network.dataReceived", { requestId: "1", dataLength: 200 * KIB }, "");
    }
    end("1");
    await recorder.settled();
    expect(asked).toEqual([]);
    expect(recorder.exchanges()[0]).toMatchObject({ status: 200, responseBody: null, size: 600 * KIB, notes: [expect.stringContaining("512 KiB")] });
  });

  it("asks for few bodies at once, and few bytes", async () => {
    const finish = (id: string, bytes: number): void => {
      begin(id, `${SITE}/${id}`);
      recorder.onEvent("Network.dataReceived", { requestId: id, dataLength: bytes }, "");
      end(id);
    };
    for (let index = 0; index < 100; index++) {
      finish(`s${String(index)}`, 10);
    }
    expect(asked).toHaveLength(32);
    await recorder.settled();
    expect(recorder.exchanges().at(-1)?.notes.join()).toContain("too many");
    asked.length = 0;
    for (let index = 0; index < 32; index++) {
      finish(`b${String(index)}`, 512 * KIB);
    }
    expect(asked).toHaveLength(16);
    await recorder.settled();
    asked.length = 0;
    finish("last", 10);
    expect(asked).toHaveLength(1);
  });

  it("reads text sent as base64, and leaves out what is no text", async () => {
    for (const [id, bytes] of [["text", Buffer.from('{"é":1}')], ["binary", Buffer.from([0, 255, 1])]] as const) {
      begin(id, `${SITE}/${id}`);
      bodies.set(id, { body: bytes.toString("base64"), base64Encoded: true });
      recorder.onEvent("Network.loadingFinished", { requestId: id, encodedDataLength: 1 }, "");
    }
    await recorder.settled();
    expect(recorder.exchanges().map(({ responseBody }) => responseBody)).toEqual(['{"é":1}', null]);
  });

  it("a redirect is two requests, and only the first was sent by the page", async () => {
    begin("1", `${SITE}/old`, { headers: { "x-csrf-token": "abc" } });
    begin("1", `${SITE}/new`, { headers: { "x-csrf-token": "abc" }, redirectResponse: { status: 302, headers: { Location: "/new" } } });
    end("1", "new");
    await recorder.settled();
    expect(recorder.exchanges().map(({ status, responseBody }) => [status, responseBody])).toEqual([[302, null], [200, "new"]]);
    expect(get("/old", { "x-csrf-token": "abc" })).toBe(true);
    expect(get("/new", { "x-csrf-token": "abc" })).toBe(false);
  });

  it("a request that failed says so", () => {
    begin("1", `${SITE}/1`);
    recorder.onEvent("Network.loadingFailed", { requestId: "1", errorText: "net::ERR_FAILED" }, "");
    expect(recorder.exchanges()[0]).toMatchObject({ status: null, notes: ["the request failed"] });
  });
});

describe("a request of ours", () => {
  it("is not listed and not seen, nor where it is redirected", () => {
    begin("1", `${SITE}/api`, { urlFragment: "#chipper-4f1d", headers: { "x-csrf-token": "abc" } });
    begin("1", `${SITE}/hop`, { urlFragment: "#other", redirectResponse: { status: 302, headers: {} }, headers: { "x-csrf-token": "abc" } });
    end("1");
    expect(urls()).toEqual([]);
    expect(get("/api", { "x-csrf-token": "abc" })).toBe(false);
    expect(recorder.lastHeader(SITE, "x-csrf-token")).toBeNull();
    expect(recorder.hasSentValue("abc", SITE, "/headers/x-csrf-token")).toBe(false);
    expect(asked).toEqual([]);
  });
});

describe("a hold", () => {
  it("a request begun during a hold is dropped, even when it ends after", async () => {
    recorder.hold(true);
    begin("1", `${SITE}/login`, { method: "POST", postData: "password", hasPostData: true, headers: { authorization: "typed" } });
    recorder.hold(false);
    begin("1", `${SITE}/home`, { redirectResponse: { status: 302, headers: { "x-token": "from-login" } } });
    end("1");
    await recorder.settled();
    expect(urls()).toEqual([]);
    expect(asked).toEqual([]);
    expect(recorder.takeSecrets()).toEqual([]);
  });

  it("the answer that comes during a hold is not kept", async () => {
    begin("1", `${SITE}/poll`);
    recorder.hold(true);
    end("1", "secret");
    recorder.hold(false);
    recorder.onEvent("Network.loadingFinished", { requestId: "1", encodedDataLength: 1 }, "");
    await recorder.settled();
    expect(recorder.exchanges()).toMatchObject([{ status: null, responseBody: null, responseHeaders: {} }]);
    expect(asked).toEqual([]);
  });

  it("records again after", () => {
    recorder.hold(true);
    recorder.hold(false);
    begin("1", `${SITE}/1`);
    expect(urls()).toEqual([`${SITE}/1`]);
  });
});

describe("hasSent", () => {
  it("needs the same method, origin, path, names of parameters and headers", () => {
    begin("1", `${SITE}/api/orders?from=2026-01-01&page=1`, { headers: { "X-Csrf-Token": "abc", "User-Agent": "x", Referer: PAGE, "sec-ch-ua": "x", Accept: "*/*" } });
    const headers = { "x-csrf-token": "other" };
    expect(get("/api/orders?from=2025-01-01&page=2", headers)).toBe(true);
    expect(get("/api/orders?page=2&from=2025-01-01", { ...headers, accept: "text/csv" })).toBe(true);
    expect(get("/api/orders?from=1", headers)).toBe(false);
    expect(get("/api/orders?from=1&page=2&all=1", headers)).toBe(false);
    expect(get("/api/orders/?from=1&page=2", headers)).toBe(false);
    expect(get("/api/orders?from=1&page=2")).toBe(false);
    expect(get("/api/orders?from=1&page=2", { ...headers, "x-other": "1" })).toBe(false);
    expect(recorder.hasSent(parseRequest({ method: "POST", url: `${SITE}/api/orders?from=1&page=2`, headers }))).toBe(false);
    expect(recorder.hasSent(parseRequest({ method: "GET", url: "https://api.shop.example/api/orders?from=1&page=2", headers }))).toBe(false);
  });

  it.each(["query", "operationName", "variables", "extensions"])("the value of the GraphQL parameter %s is frozen", (name) => {
    begin("1", `${SITE}/graphql?${name}=a&n=1`);
    expect(get(`/graphql?${name}=a&n=2`)).toBe(true);
    expect(get(`/graphql?${name}=b&n=1`)).toBe(false);
  });

  it("what another site's page sent does not count", () => {
    begin("1", `${SITE}/api`, { documentURL: "https://evil.example/", headers: { "x-csrf-token": "abc" } });
    expect(get("/api", { "x-csrf-token": "abc" })).toBe(false);
    expect(recorder.lastHeader(SITE, "x-csrf-token")).toBeNull();
    pageUrl = "https://evil.example/other";
    expect(get("/api", { "x-csrf-token": "abc" })).toBe(true);
    pageUrl = "";
    expect(get("/api", { "x-csrf-token": "abc" })).toBe(false);
  });
});

describe("the values seen", () => {
  it("gives the last value of a header at an origin", () => {
    begin("1", `${SITE}/1`, { headers: { Authorization: "Bearer one" } });
    begin("2", `${SITE}/2`, { headers: { Authorization: "Bearer two" } });
    begin("3", "https://api.example/3", { headers: { Authorization: "Bearer three" } });
    begin("4", `${SITE}/4`);
    expect(recorder.lastHeader(SITE, "Authorization")).toBe("Bearer two");
    expect(recorder.lastHeader(SITE, "x-none")).toBeNull();
  });

  it("knows a value by its exact place", () => {
    const at = (value: string, place: string, origin = SITE): boolean => recorder.hasSentValue(value, origin, place);
    begin("1", `${SITE}/1`, { headers: { "X-Csrf-Token": "abc" }, method: "POST", postData: '{"token":"def","list":[{"a/b":"ghi"}]}' });
    begin("2", `${SITE}/2`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, postData: "csrf=j%2Bk&csrf=second" });
    expect(at("abc", "/headers/x-csrf-token")).toBe(true);
    expect(at("def", "/body/token")).toBe(true);
    expect(at("ghi", "/body/list/0/a~1b")).toBe(true);
    expect(at("j+k", "/body/csrf")).toBe(true);
    expect(at("second", "/body/csrf")).toBe(true);
    expect(at("abc", "/body/token")).toBe(false);
    expect(at("abc", "/headers/x-other")).toBe(false);
    expect(at("def", "/body/list")).toBe(false);
    expect(at("abc", "/headers/x-csrf-token", "https://api.shop.example")).toBe(false);
    expect(at("abc", "/query/0")).toBe(false);
  });
});

describe("the secrets of headers", () => {
  it("gives each cookie by itself and the headers named as secrets, once", () => {
    begin("1", `${SITE}/1`, { headers: { "X-Csrf-Token": "csrf-value", Accept: "text/plain" } });
    recorder.onEvent("Network.requestWillBeSentExtraInfo", { requestId: "1", headers: { Cookie: 'sid=sid-value; b="b=value"', ":authority": "shop.example" } }, "");
    recorder.onEvent("Network.responseReceivedExtraInfo", { requestId: "1", headers: { "Set-Cookie": "new=new-value; Path=/\nlast=last-value" } }, "");
    expect(recorder.takeSecrets()).toEqual([
      { value: "csrf-value", ref: { ref: "header", name: "x-csrf-token" } },
      ...["sid-value", "b=value", "new-value", "last-value"].map((value) => ({ value, ref: null })),
    ]);
    expect(recorder.takeSecrets()).toEqual([]);
  });
});

it("knows where the page sends cookies, whichever event comes first", () => {
  const extra = (requestId: string, headers: object): void => {
    recorder.onEvent("Network.requestWillBeSentExtraInfo", { requestId, headers }, "");
  };
  begin("1", "https://api.example/1");
  extra("1", { Cookie: "a=1" });
  extra("2", { cookie: "a=1" });
  begin("2", "https://cdn.example/1");
  begin("3", "https://none.example/1");
  extra("3", { accept: "*/*" });
  expect(["https://api.example", "https://cdn.example", "https://none.example", "https://other.example"].map((origin) => recorder.hasSentCookies(origin))).toEqual([true, true, false, false]);
});
