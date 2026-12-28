import { describe, expect, it } from "vitest";
import { HELPER_STOPPED, helperLine, MAX_PASSKEY_REQUEST, mayAskPasskey, parseHelperLine, parsePasskeyRequest } from "./passkey";

describe("parsePasskeyRequest", () => {
  it("reads a request", () => {
    expect(parsePasskeyRequest('{"id":"1","ceremony":{"type":"get"}}')).toEqual({ id: "1", ceremony: { type: "get" } });
  });

  it.each([null, {}, "", "x", "[]", '{"id":1,"ceremony":{}}', '{"id":"1","ceremony":[]}', `{"id":"${"a".repeat(65)}","ceremony":{}}`, " ".repeat(MAX_PASSKEY_REQUEST + 1)])("refuses %j", (raw) => {
    expect(parsePasskeyRequest(raw)).toBeNull();
  });
});

describe("helperLine", () => {
  it("is one line, whose origin is ours whatever the page wrote", () => {
    const line = helperLine("https://a.example", { origin: "https://b.example", text: "a\nb" });
    expect(line.indexOf("\n")).toBe(line.length - 1);
    expect(JSON.parse(line)).toEqual({ v: 1, origin: "https://a.example", ceremony: { origin: "https://b.example", text: "a\nb" } });
  });
});

describe("parseHelperLine", () => {
  it("reads each step", () => {
    expect(parseHelperLine('{"event":"qr","site":"a.example","size":21,"modules":"AA"}')).toEqual({ view: { step: "scan", site: "a.example", size: 21, modules: "AA" } });
    expect(parseHelperLine('{"event":"connecting"}')).toEqual({ view: { step: "connecting" } });
    expect(parseHelperLine('{"event":"approve"}')).toEqual({ view: { step: "approve" } });
    expect(parseHelperLine('{"event":"done","response":{"id":"AQ"}}')).toEqual({ reply: { ok: { id: "AQ" } }, text: null });
  });

  it("tells the user why, and the page only a known error name", () => {
    expect(parseHelperLine('{"event":"failed","error":"NotAllowedError","reason":"no_passkey"}')).toEqual({ reply: { error: "NotAllowedError" }, text: "There is no passkey for this site on that phone." });
    expect(parseHelperLine('{"event":"failed","error":"NotAllowedError","reason":"cancelled"}')).toEqual({ reply: { error: "NotAllowedError" }, text: null });
    expect(parseHelperLine('{"event":"failed","error":"<b>","reason":"constructor"}')).toEqual(HELPER_STOPPED);
  });

  it.each(["", "x", "[]", '{"event":"new"}', '{"event":"done"}', '{"event":"qr","site":"a","size":178,"modules":""}', '{"event":"qr","site":"a","size":1.5,"modules":""}'])("ends the request on %j", (line) => {
    expect(parseHelperLine(line)).toEqual(HELPER_STOPPED);
  });
});

describe("mayAskPasskey", () => {
  it("needs the page in front and something the user did a moment ago, since the last request", () => {
    const now = 1_000;
    expect(mayAskPasskey({ isActive: true, lastInputAt: 5, lastEndedAt: 0, now })).toBe(true);
    expect(mayAskPasskey({ isActive: false, lastInputAt: 5, lastEndedAt: 0, now })).toBe(false);
    expect(mayAskPasskey({ isActive: true, lastInputAt: 0, lastEndedAt: 0, now })).toBe(false);
    expect(mayAskPasskey({ isActive: true, lastInputAt: 5, lastEndedAt: 5, now })).toBe(false);
    expect(mayAskPasskey({ isActive: true, lastInputAt: 5, lastEndedAt: 0, now: 60_005 })).toBe(false);
  });
});
