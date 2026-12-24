import { describe, expect, it } from "vitest";
import { type Observed, type Secrets, writeOf } from "./observed-write";
import type { RequestRef } from "./request";

const SHOP = "https://shop.example";
const AT = Date.UTC(2026, 0, 2);

const post = (body: unknown, more: Partial<Observed> = {}): Observed => ({
  method: "POST",
  url: `${SHOP}/api/orders`,
  documentUrl: `${SHOP}/cart`,
  status: 201,
  contentType: "application/json",
  requestHeaders: { "content-type": "application/json", "user-agent": "Chrome", "sec-ch-ua": "x", accept: "*/*", referer: `${SHOP}/cart` },
  requestBody: typeof body === "string" ? body : JSON.stringify(body),
  responseBody: '{"id":7}',
  ...more,
});

const REFS = new Map<string, RequestRef | null>([
  ["meta-token-value", { ref: "meta", name: "csrf-token" }],
  ["Bearer stored-elsewhere", { ref: "header", name: "authorization" }],
  ["httponly-session-value", null],
]);
const secrets: Secrets = {
  refOf: (value) => REFS.get(value),
  holds: (text) => [...REFS.keys()].some((value) => text.includes(value)),
};

const write = (sent: Observed[], options: { forms?: boolean } = {}): ReturnType<typeof writeOf> => writeOf(sent, { secrets, at: AT, loadedForm: options.forms === true });
const reason = (sent: Observed[], options: { forms?: boolean } = {}): string => {
  const made = write(sent, options);
  return made !== null && "reason" in made ? made.reason : "";
};

describe("a write sent by a click, as a request step", () => {
  it("is built from what was recorded, with references in place of the secrets", () => {
    const sent = post({ product: 12, note: "hi" }, { requestHeaders: { "content-type": "application/json", "x-csrf-token": "meta-token-value", "x-requested-with": "XMLHttpRequest" } });
    expect(write([sent])).toEqual({
      request: {
        do: "request",
        answer: "json",
        extract: [],
        request: {
          method: "POST",
          url: `${SHOP}/api/orders`,
          headers: { "content-type": "application/json", "x-csrf-token": "", "x-requested-with": "XMLHttpRequest" },
          body: { type: "json", value: { product: 12, note: "hi" } },
          holes: [{ at: "/headers/x-csrf-token", value: { ref: "meta", name: "csrf-token" } }],
        },
      },
    });
    expect(JSON.stringify(write([sent]))).not.toContain("meta-token-value");
  });

  it("takes a secret of a form and of a JSON body by reference, and leaves out the browser's headers", () => {
    const json = write([post({ a: { token: "meta-token-value" } })]);
    expect(json).toMatchObject({ request: { request: { body: { value: { a: { token: "" } } }, holes: [{ at: "/body/a/token" }] } } });
    const form = write([post("authenticity_token=meta-token-value&qty=2", { requestHeaders: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8", origin: SHOP } })]);
    expect(form).toMatchObject({ request: { request: { headers: {}, body: { type: "form", fields: [["authenticity_token", ""], ["qty", "2"]] }, holes: [{ at: "/body/0" }] } } });
  });

  it("is nothing when the click only read", () => {
    expect(write([post(null, { method: "GET", requestBody: null })])).toBeNull();
    expect(write([])).toBeNull();
    expect(write([post({ query: "query Cart { cart { id } }" }, { url: `${SHOP}/graphql` })])).toBeNull();
  });

  it("is picked among the reads that came with it", () => {
    const made = write([post({ n: 1 }), post(null, { method: "GET", requestBody: null }), post({ query: "query A { a }" }, { url: `${SHOP}/graphql` })]);
    expect(made).toHaveProperty("request");
  });

  it.each([
    ["several writes", [post({ n: 1 }), post({ n: 2 })], /several/u],
    ["no answer", [post({ n: 1 }, { status: null })], /not confirmed/u],
    ["a failure", [post({ n: 1 }, { status: 500 })], /not confirmed/u],
    ["a redirect", [post({ n: 1 }, { status: 302 })], /not confirmed/u],
    ["GraphQL errors", [post({ query: "mutation M { m }" }, { url: `${SHOP}/graphql`, status: 200, responseBody: '{"errors":[{}]}' })], /not confirmed/u],
    ["a GraphQL answer that was not seen", [post({ query: "mutation M { m }" }, { url: `${SHOP}/graphql`, status: 200, responseBody: null })], /not confirmed/u],
    ["a body that was not kept", [post({ n: 1 }, { requestBody: null })], /body was not kept/u],
    ["a file or parts", [post("--x\r\n", { requestHeaders: { "content-type": "multipart/form-data; boundary=x" } })], /parts|file/u],
    ["a body of another kind", [post("abc", { requestHeaders: { "content-type": "application/octet-stream" } })], /neither JSON nor a form/u],
    ["another site", [post({ n: 1 }, { url: "https://other.example/api" })], /another site/u],
    ["a number too long to keep", [post('{"id":12345678901234567890}')], /number/u],
    ["a secret with no source", [post({ x: "httponly-session-value" })], /secret/u],
    ["a secret inside a text", [post({ x: "id=meta-token-value;" })], /secret/u],
    ["a field named as a secret", [post({ password: "hunter2" })], /secret/u],
    ["a header named as a secret", [post({}, { requestHeaders: { "x-api-key": "plain" } })], /secret/u],
    ["a secret in the address", [post({}, { url: `${SHOP}/api/meta-token-value` })], /address/u],
    ["a one-time header", [post({}, { requestHeaders: { "idempotency-key": "abc" } })], /one time/u],
    ["a one-time field", [post({ data: { nonce: "abc" } })], /one time/u],
    ["a one-time parameter", [post({}, { url: `${SHOP}/api/orders?requestId=1` })], /one time/u],
    ["the time of the click", [post({ sentAt: AT + 2000 })], /one time/u],
    ["the time of the click in seconds", [post({ t: String(AT / 1000) })], /one time/u],
    ["a header that cannot be sent", [post({}, { requestHeaders: { "x-http-method-override": "DELETE" } })], /cannot/u],
  ])("keeps the click and says why: %s", (_what, sent, expected) => {
    expect(reason(sent)).toMatch(expected);
  });

  it("keeps the click for a form that loaded a page", () => {
    expect(reason([], { forms: true })).toMatch(/form/u);
  });
});

describe("a secret held in a text of the body", () => {
  const form = { requestHeaders: { "content-type": "application/x-www-form-urlencoded" } };
  it.each([
    ["JSON in a string of JSON", post({ payload: JSON.stringify({ password: "hunter2pass" }) })],
    ["JSON twice over", post({ a: JSON.stringify({ b: JSON.stringify({ csrfToken: "hunter2pass" }) }) })],
    ["JSON in a form field", post(`data=${encodeURIComponent('{"session":"hunter2pass"}')}`, form)],
    ["a form in a string of JSON", post({ query_string: "access_token=hunter2pass&a=1" })],
  ])("keeps the click: %s", (_what, sent) => {
    expect(reason([sent])).toMatch(/secret/u);
    expect(JSON.stringify(write([sent]))).not.toContain("hunter2pass");
  });

  it("still takes a text that names no secret", () => {
    expect(write([post({ payload: JSON.stringify({ note: "token of thanks" }), note: "a=b" })])).toHaveProperty("request");
  });
});
