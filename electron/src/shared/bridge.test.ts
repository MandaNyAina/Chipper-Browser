import { describe, expect, it } from "vitest";
import {
  BridgeError,
  MAX_INPUT_BYTES,
  MAX_MESSAGE_BYTES,
  type audience,
  opAllowed,
  opTabId,
  parseMessage,
  type Op,
} from "./bridge";

const ok = (message: unknown): Op => parseMessage(JSON.stringify(message));
const refusal = (raw: string): string => {
  try {
    parseMessage(raw);
  } catch (error) {
    if (error instanceof BridgeError) {
      return error.message;
    }
    throw error;
  }
  throw new Error("expected a BridgeError");
};

describe("parseMessage: shape", () => {
  it("parses a navigation and ignores unknown fields", () => {
    expect(ok({ op: "tab.navigate", id: 2, input: "x.com", extra: { deep: [1, 2] } })).toEqual({
      op: "tab.navigate",
      id: 2,
      input: "x.com",
    });
  });

  it.each([
    ['{"op":"tab.new"', "invalid JSON"],
    ['"tab.new"', "message is not a JSON object"],
    ["[1]", "message is not a JSON object"],
    ["{}", "missing field `op`"],
    ['{"op":3}', "field `op` has the wrong type"],
    ['{"op":"tab.explode","id":1}', "unknown op"],
  ])("%s is refused: %s", (raw, reason) => {
    expect(refusal(raw)).toBe(reason);
  });

  it("a message over the cap is refused before parsing", () => {
    expect(refusal(`{"op":"tab.new","pad":"${"a".repeat(MAX_MESSAGE_BYTES)}"}`)).toBe("message too large");
  });
});

describe("parseMessage: tab ids", () => {
  it.each([-1, 1.5, 4294967296, 1e300, "2", null])("the id %j is refused", (id) => {
    expect(() => ok({ op: "tab.close", id })).toThrow(BridgeError);
  });

  it("the largest id is accepted, a missing one is refused", () => {
    expect(ok({ op: "tab.close", id: 4294967295 })).toEqual({ op: "tab.close", id: 4294967295 });
    expect(refusal('{"op":"tab.activate"}')).toBe("missing field `id`");
  });
});

describe("parseMessage: text fields", () => {
  it("tab.new takes an optional url", () => {
    expect(ok({ op: "tab.new" })).toEqual({ op: "tab.new", url: null });
    expect(ok({ op: "tab.new", url: null })).toEqual({ op: "tab.new", url: null });
    expect(ok({ op: "tab.new", url: "a.com" })).toEqual({ op: "tab.new", url: "a.com" });
  });

  it("tab.navigate needs an input within the byte cap", () => {
    expect(refusal('{"op":"tab.navigate","id":2}')).toBe("missing field `input`");
    expect(() => ok({ op: "tab.navigate", id: 2, input: 3 })).toThrow(BridgeError);
    expect(() => ok({ op: "tab.navigate", id: 2, input: "a".repeat(MAX_INPUT_BYTES) })).not.toThrow();
    expect(() => ok({ op: "tab.navigate", id: 2, input: "a".repeat(MAX_INPUT_BYTES + 1) })).toThrow(BridgeError);
    // 3000 euro signs are 9000 bytes: the cap counts bytes, not characters.
    expect(() => ok({ op: "tab.navigate", id: 2, input: "€".repeat(3000) })).toThrow(BridgeError);
  });

  it("a pattern refuses control characters and overlong text", () => {
    expect(ok({ op: "blocklist.add", pattern: "evil.com" })).toEqual({ op: "blocklist.add", pattern: "evil.com" });
    expect(refusal('{"op":"blocklist.add","pattern":"a\\u0000b"}')).toBe("field `pattern` contains control characters");
    expect(() => ok({ op: "blocklist.add", pattern: "a".repeat(2049) })).toThrow(BridgeError);
  });

  it("blocklist.set_enabled needs a boolean", () => {
    expect(ok({ op: "blocklist.set_enabled", pattern: "a.com", enabled: false })).toEqual({
      op: "blocklist.set_enabled",
      pattern: "a.com",
      enabled: false,
    });
    expect(() => ok({ op: "blocklist.set_enabled", pattern: "a.com", enabled: "no" })).toThrow(BridgeError);
    expect(() => ok({ op: "blocklist.set_enabled", pattern: "a.com" })).toThrow(BridgeError);
  });
});

describe("parseMessage: home, history and menu", () => {
  it("home.go reads only a mode and a text, never a url", () => {
    expect(ok({ op: "home.go", mode: "ask", text: " hi ", url: "https://evil.example" })).toEqual({
      op: "home.go",
      mode: "ask",
      text: " hi ",
    });
    expect(refusal('{"op":"home.go","mode":"web","text":"x"}')).toBe("field `mode` is out of range");
    expect(refusal('{"op":"home.go","mode":"ask","text":"  "}')).toBe("field `text` is empty");
    expect(refusal('{"op":"home.go","mode":"ask","text":"a\\u0001"}')).toBe("field `text` contains control characters");
  });

  it("history.list defaults to an empty query", () => {
    expect(ok({ op: "history.list" })).toEqual({ op: "history.list", query: "" });
    expect(ok({ op: "history.list", query: "cats" })).toEqual({ op: "history.list", query: "cats" });
  });

  it("row indexes stay below the number of suggestion rows", () => {
    expect(ok({ op: "history.pick", index: 5 })).toEqual({ op: "history.pick", index: 5 });
    expect(() => ok({ op: "history.pick", index: 6 })).toThrow(BridgeError);
    expect(ok({ op: "history.select", index: null })).toEqual({ op: "history.select", index: null });
    expect(ok({ op: "history.select" })).toEqual({ op: "history.select", index: null });
  });

  it("menu coordinates are bounded integers", () => {
    expect(ok({ op: "bookmark.menu", x: 10, y: 20 })).toEqual({ op: "bookmark.menu", x: 10, y: 20 });
    expect(() => ok({ op: "bookmark.menu", x: -1, y: 0 })).toThrow(BridgeError);
    expect(() => ok({ op: "bookmark.menu", x: 100_001, y: 0 })).toThrow(BridgeError);
  });
});

describe("who may send what", () => {
  const cases: readonly (readonly [Op, ReturnType<typeof audience>])[] = [
    [{ op: "tab.new", url: null }, "toolbar"],
    [{ op: "history.suggest", text: "", x: 0, y: 0, width: 0 }, "toolbar"],
    [{ op: "blocklist.list" }, "blocklist-page"],
    [{ op: "home.go", mode: "ask", text: "x" }, "home-page"],
    [{ op: "history.pick", index: 0 }, "suggest-page"],
    [{ op: "history.clear" }, "history-page"],
  ];

  it.each(cases)("%j is for %s only", (op, sender) => {
    expect(opAllowed(sender, op)).toBe(true);
    for (const other of ["toolbar", "blocklist-page", "home-page", "history-page", "suggest-page"] as const) {
      if (other !== sender) {
        expect(opAllowed(other, op)).toBe(false);
      }
    }
  });

  it("only the ops that name a tab report an id", () => {
    expect(opTabId({ op: "tab.reload", id: 7 })).toBe(7);
    expect(opTabId({ op: "history.clear" })).toBeNull();
  });
});

describe("parseMessage against hostile JSON", () => {
  it("does not let a __proto__ or constructor key change the op or pollute Object.prototype", () => {
    const op = parseMessage('{"op":"tab.reload","id":3,"__proto__":{"op":"blocklist.add","polluted":true},"constructor":{"prototype":{"polluted":true}}}');
    expect(op).toEqual({ op: "tab.reload", id: 3 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("refuses numbers JSON cannot carry and numbers that are not whole tab ids", () => {
    for (const raw of ['{"op":"tab.close","id":NaN}', '{"op":"tab.close","id":Infinity}', '{"op":"tab.close","id":-0.5}', '{"op":"tab.close","id":1e999}']) {
      expect(() => parseMessage(raw), raw).toThrow(BridgeError);
    }
  });

  it("refuses an oversized message by its length before encoding it", () => {
    expect(refusal(" ".repeat(MAX_MESSAGE_BYTES + 1))).toBe("message too large");
  });
});
