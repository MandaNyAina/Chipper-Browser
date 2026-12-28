/** What Chipper Agent Browser adds to the format of a test, to where the agent may go and to the export. */

import { describe, expect, it } from "vitest";
import { decide, isAllowedTarget } from "./agent-policy";
import type { ActionFacts } from "./agent-types";
import { type Entry, isAccountName, parseEntry } from "./library";
import { toPlaywright } from "./playwright";

const origin = "http://127.0.0.1:4173";
const PLAIN = { role: "textbox", name: "Password", tag: "input", href: null, inForm: true, searchField: false, expandable: false, unique: true };
const target = { role: "textbox", name: "Password", within: [], frame: origin };
const entry: Entry = {
  version: 1,
  name: "Sign in",
  kind: "test",
  description: "",
  params: [],
  needsUser: false,
  steps: [
    { do: "open", url: `${origin}/login` },
    { do: "type", target, text: "client.password", account: true },
    { do: "expect", text: "Hello" },
  ],
  viewport: { width: 390, height: 844 },
};

describe("a test of Chipper Agent Browser", () => {
  it("is read there, and only there", () => {
    expect(parseEntry(entry, { forPreview: true })).toStrictEqual(entry);
    expect(() => parseEntry(entry)).toThrow();
  });

  it.each([{ width: 100, height: 844 }, { width: 390 }, { width: 390, height: 844, scale: 2 }, null])("is refused with the size %j", (viewport) => {
    expect(() => parseEntry({ ...entry, viewport }, { forPreview: true })).toThrow();
  });

  it.each([{ account: false }, { account: "yes" }, { text: "{{name}}" }, { text: "" }])("is refused with an account step that has %j", (changes) => {
    expect(() => parseEntry({ ...entry, steps: [{ ...entry.steps[1], ...changes }] }, { forPreview: true })).toThrow();
  });

  it("names an account without a brace", () => {
    expect(["client.password", "a", "é_1-b"].every(isAccountName)).toBe(true);
    expect(["", ".a", "a b", "{{a}}", "a".repeat(65)].some(isAccountName)).toBe(false);
  });

  it("is exported with its size, its accounts by name, and its dialogs accepted", () => {
    const { code } = toPlaywright(entry, { acceptsDialogs: true });
    expect(code).toContain("test.use({ viewport: { width: 390, height: 844 } });");
    expect(code).toContain('.fill(value("CHIPPER_ACCOUNT_CLIENT_PASSWORD"));');
    expect(code).toContain('.on("dialog"');
    expect(code).not.toContain("CHIPPER_PARAM_");
  });

  it("the everyday browser exports neither", () => {
    const { code } = toPlaywright({ version: 1, name: "Open", kind: "test", description: "", params: [], needsUser: false, steps: [{ do: "open", url: `${origin}/` }, { do: "expect", text: "Hello" }] });
    expect(code).not.toMatch(/viewport|dialog/u);
  });
});

describe("one origin and nothing else", () => {
  const reach = { only: origin };

  it.each([[`${origin}/a`, true], ["http://127.0.0.1:4174/", false], ["http://localhost:4173/", false], ["https://example.com/", false]])("%s: %s", (url, isAllowed) => {
    expect(isAllowedTarget(new URL(url), reach)).toBe(isAllowed);
  });

  it("a secret field is filled with an account, never with a text", () => {
    const element: NonNullable<ActionFacts["element"]> = { ...PLAIN, inputType: "password", secret: true };
    const facts: ActionFacts = {
      kind: "type", pageUrl: `${origin}/`, targetUrl: null, element, key: null, input: "x", place: "alone", visitedOrigins: [], taintedOrigins: [], accounts: [],
      modelFlaggedSensitive: false, total: null, totalUnknown: false, request: null, allowLoopback: reach,
    };
    expect(decide(facts)).toMatchObject({ reason: "secret-field" });
    expect(decide({ ...facts, isAccount: true })).not.toMatchObject({ reason: "secret-field" });
  });
});
