import { describe, expect, it } from "vitest";
import { fill, LibraryError, parseEntry, type Entry, type LibraryStep } from "./library";

const target = { role: "button", name: "Date range", within: ["Analytics"], frame: "https://admin.example.com" };

const entry: Entry = {
  version: 1,
  name: "Sales report",
  kind: "action",
  description: "Reads the sales",
  params: [{ name: "period", default: "30 days" }, { name: "order" }],
  needsUser: false,
  steps: [
    { do: "open", url: "https://admin.example.com/sales?range={period}" },
    { do: "back" },
    { do: "scroll", direction: "down" },
    { do: "click", target: { ...target, row: "{order}" }, sensitive: true },
    { do: "type", target, text: "{period}" },
    { do: "select", target, value: "{period}" },
    { do: "press", target: null, key: "Enter" },
    { do: "press", target, key: "Tab" },
    { do: "read", target: null, as: "page" },
    { do: "read", target, as: "sales" },
    { do: "expect", text: "Sales for {period}" },
  ],
};

const withStep = (step: unknown): unknown => ({ ...entry, steps: [step] });

describe("parseEntry", () => {
  it("returns a copy of a well formed entry", () => {
    const parsed = parseEntry(JSON.parse(JSON.stringify(entry)));
    expect(parsed).toStrictEqual(entry);
    expect(parseEntry(entry).steps).not.toBe(entry.steps);
  });

  it.each([
    ["not an object", []],
    ["an unknown version", { ...entry, version: 2 }],
    ["a missing version", { ...entry, version: undefined }],
    ["an unknown field", { ...entry, approvals: [] }],
    ["an unknown kind", { ...entry, kind: "macro" }],
    ["an empty name", { ...entry, name: " " }],
    ["a long name", { ...entry, name: "a".repeat(201) }],
    ["a bad parameter name", { ...entry, params: [{ name: "a b" }] }],
    ["a parameter named __proto__", { ...entry, params: [{ name: "__proto__" }] }],
    ["two parameters named alike", { ...entry, params: [{ name: "a" }, { name: "a" }] }],
    ["more than 200 steps", { ...entry, steps: Array.from({ length: 201 }, () => ({ do: "back" })) }],
    ["an unknown step", withStep({ do: "eval", code: "1" })],
    ["an unknown field in a step", withStep({ do: "back", url: "https://a.example/" })],
    ["an unknown field in a target", withStep({ do: "click", target: { ...target, ref: "e1" } })],
    ["a missing target", withStep({ do: "click", target: null })],
    ["a nameless target", withStep({ do: "click", target: { ...target, name: "" } })],
    ["a frame that is not an origin", withStep({ do: "click", target: { ...target, frame: "https://a.example/path" } })],
    ["a file frame", withStep({ do: "click", target: { ...target, frame: "file://" } })],
    ["sensitive set to false", withStep({ do: "click", target, sensitive: false })],
    ["a key that is not allowed", withStep({ do: "press", target: null, key: "F12" })],
    ["a read into __proto__", withStep({ do: "read", target: null, as: "__proto__" })],
    ["a file url", withStep({ do: "open", url: "file:///etc/passwd" })],
    ["a javascript url", withStep({ do: "open", url: "javascript:alert(1)" })],
    ["a url with a user", withStep({ do: "open", url: "https://me:pw@a.example/" })],
    ["a url with a newline", withStep({ do: "open", url: "https://a.exa\nmple/" })],
    ["a url without a host", withStep({ do: "open", url: "https:////{period}/" })],
  ])("refuses %s", (_, raw) => {
    expect(() => parseEntry(raw)).toThrow(LibraryError);
  });

  it.each([
    "https://{host}/",
    "https://shop.{host}.com/",
    "https://example.com{path}",
    "https://example.com:{port}/",
    "https://{user}@example.com/",
    "{scheme}://example.com/",
    "https://example.com\\{path}",
  ])("a placeholder in the host is refused: %s", (url) => {
    expect(() => parseEntry(withStep({ do: "open", url }))).toThrow(LibraryError);
  });
});

describe("fill", () => {
  const open: LibraryStep = { do: "open", url: "https://example.com/{a}?q={a}#{a}" };

  it.each(["evil.com/#", "@evil.com", "//evil.com", "\\\\evil.com", "a\nb&c=d?"])(
    "never changes the host of a url (%j)",
    (value) => {
      const filled = fill(open, { a: value });
      const encoded = encodeURIComponent(value);
      expect(filled).toEqual({ do: "open", url: `https://example.com/${encoded}?q=${encoded}#${encoded}` });
    },
  );

  it("passes text as it is elsewhere, once", () => {
    const values = { period: "$& {order}/?", order: "42" };
    expect(fill({ do: "type", target, text: "p={period}" }, values)).toEqual({ do: "type", target, text: "p=$& {order}/?" });
    expect(fill({ do: "select", target, value: "{order}" }, values)).toEqual({ do: "select", target, value: "42" });
    expect(fill({ do: "expect", text: "#{order} {}" }, values)).toEqual({ do: "expect", text: "#42 {}" });
  });

  it("fills the row of a target and leaves its name alone", () => {
    const step: LibraryStep = { do: "click", target: { ...target, name: "{order}", row: "Order {order}" } };
    expect(fill(step, { order: "7" })).toEqual({ do: "click", target: { ...target, name: "{order}", row: "Order 7" } });
  });

  it.each([{ do: "open", url: "https://a.example/{x}" }, { do: "expect", text: "{constructor}" }] as const)(
    "throws when a value is missing (%j)",
    (step) => {
      expect(() => fill(step, {})).toThrow(LibraryError);
    },
  );

  it("throws on a value that cannot be encoded", () => {
    expect(() => fill(open, { a: "\ud800" })).toThrow(LibraryError);
  });
});
