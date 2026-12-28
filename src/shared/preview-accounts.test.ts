import { describe, expect, it } from "vitest";
import { masker, parseAccounts } from "./preview-accounts";
import { LaunchError } from "./preview-launch";

const line = (accounts: unknown, more = {}): string => JSON.stringify({ accounts, ...more });

describe("parseAccounts", () => {
  it("reads the values by their names", () => {
    expect(parseAccounts(line({ "client.password": "a b" }))).toEqual(new Map([["client.password", "a b"]]));
  });

  it("gives null for a message of MCP: there are no accounts", () => {
    expect(parseAccounts('{"jsonrpc":"2.0","id":1,"method":"initialize"}')).toBeNull();
  });

  it.each(["", "{", line(null), line([]), line("x"), line({ a: 1 }), line({ a: "" }), line({ a: " " }), line({ a: "b\nc" }), line({ "a{{b}}": "c" }), line({ "": "c" }), line({}, { id: 1 }), line({ a: "x".repeat(1001) })])("refuses %s", (text) => {
    expect(() => parseAccounts(text)).toThrow(LaunchError);
  });

  it("does not repeat a value it refuses", () => {
    expect(() => parseAccounts(line({ "client.password": "hunter2\n" }))).toThrow(/^(?!.*hunter2)/u);
  });
});

describe("masker", () => {
  const value = 'Q&zz "xörk"/<1>';
  const mask = masker(new Map([["client.password", value]]));

  it.each([
    ["as it is", value],
    ["in JSON", JSON.stringify(value)],
    ["in an address", encodeURIComponent(value)],
    ["in a form", new URLSearchParams({ a: value }).toString()],
    ["in HTML", value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")],
    ["in base64", Buffer.from(value).toString("base64")],
  ])("hides a value %s", (_name, text) => {
    const masked = mask(`before ${text} after`);
    expect(masked).toContain("[account: client.password]");
    expect(masked).not.toMatch(/zz|rk/u);
  });

  it("hides the longest first, and changes nothing else", () => {
    const both = masker(new Map([["short", "abc"], ["long", "abcdef"]]));
    expect(both("abcdef abc xyz")).toBe("[account: long] [account: short] xyz");
    expect(masker(new Map())("abc")).toBe("abc");
  });
});
