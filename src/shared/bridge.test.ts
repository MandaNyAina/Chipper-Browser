import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BridgeError,
  MAX_INPUT_BYTES,
  MAX_MESSAGE_BYTES,
  MAX_PROMPT_CHARS,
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
    expect(ok({ op: "home.go", mode: "ask", text: " hi ", target: "web", url: "https://evil.example" })).toEqual({
      op: "home.go",
      mode: "ask",
      text: " hi ",
      target: "web",
    });
    expect(ok({ op: "home.go", mode: "search", text: "hi", target: "agent" })).toMatchObject({ mode: "search", target: null });
    expect(refusal('{"op":"home.go","mode":"web","text":"x"}')).toBe("field `mode` is out of range");
    expect(refusal('{"op":"home.go","mode":"ask","target":"web","text":"  "}')).toBe("field `text` is empty");
    expect(refusal('{"op":"home.go","mode":"ask","target":"web","text":"a\\u0001"}')).toBe("field `text` contains control characters");
  });

  it("home.go says where the page told the user an ask goes", () => {
    for (const target of [undefined, null, "", "claude.ai", 1]) {
      expect(() => ok({ op: "home.go", mode: "ask", text: "hi", target }), String(target)).toThrow("field `target` is out of range");
    }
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
    [{ op: "home.go", mode: "ask", text: "x", target: "web" }, "home-page"],
    [{ op: "home.state" }, "home-page"],
    [{ op: "home.settings" }, "home-page"],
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

const ID = "11111111-2222-3333-4444-555555555555";
const AGENT_OPS: readonly (readonly [ReturnType<typeof audience>, Record<string, unknown>])[] = [
  ["toolbar", { op: "agent.toggle" }],
  ["toolbar", { op: "update.install" }],
  ["agent-panel", { op: "agent.state" }],
  ["agent-panel", { op: "agent.ask", text: "buy it", conversationId: null }],
  ["agent-panel", { op: "agent.answer", requestId: ID, choice: "once", maxAmount: null, variable: [] }],
  ["agent-panel", { op: "agent.reply", requestId: ID, text: "yes" }],
  ["agent-panel", { op: "agent.stop" }],
  ["agent-panel", { op: "agent.resume" }],
  ["agent-panel", { op: "agent.close" }],
  ["agent-panel", { op: "agent.conversations" }],
  ["agent-panel", { op: "agent.open", id: ID }],
  ["agent-panel", { op: "agent.delete", id: ID }],
  ["agent-panel", { op: "agent.report", name: "2026-01-01-a.md" }],
  ["agent-panel", { op: "agent.reveal_report", name: "2026-01-01-a.md" }],
  ["agent-panel", { op: "library.draft", id: ID, choices: {} }],
  ["agent-panel", { op: "library.cleanup", id: ID, choices: {} }],
  ["agent-panel", { op: "library.save", id: ID, choices: {}, name: "a", kind: "action", description: "" }],
  ["agent-panel", { op: "library.open" }],
  ["agent-panel", { op: "library.analyze", runId: ID }],
  ["library-page", { op: "library.list" }],
  ["library-page", { op: "library.get", id: ID }],
  ["library-page", { op: "library.run", id: ID, values: {} }],
  ["library-page", { op: "library.delete", id: ID }],
  ["library-page", { op: "library.export", id: ID }],
  ["library-page", { op: "library.reveal_export", name: "a.spec.ts" }],
  ["agent-panel", { op: "settings.open" }],
  ["settings-page", { op: "settings.get" }],
  ["settings-page", { op: "settings.save", provider: "anthropic", model: "", region: "", baseUrl: "", apiKey: "k", accessKeyId: "", secretAccessKey: "" }],
  ["settings-page", { op: "settings.test" }],
  ["agent-panel", { op: "agent.models" }],
  ["agent-panel", { op: "agent.set_model", model: "m" }],
  ["settings-page", { op: "settings.models", provider: "openai", region: "", baseUrl: "", apiKey: "k", accessKeyId: "", secretAccessKey: "" }],
  ["settings-page", { op: "settings.accounts", hosts: ["a.com"] }],
  ["settings-page", { op: "settings.revoke", id: ID }],
  ["settings-page", { op: "settings.clear_memory" }],
];
const SENDERS = ["toolbar", "blocklist-page", "home-page", "history-page", "suggest-page", "agent-panel", "settings-page", "library-page"] as const;

describe("agent ops", () => {
  it("a tab page cannot send agent ops", () => {
    for (const [owner, message] of AGENT_OPS) {
      const op = ok(message);
      for (const sender of SENDERS) {
        expect(opAllowed(sender, op), `${sender} ${op.op}`).toBe(sender === owner);
      }
    }
  });

  it("library.save takes choices, a name and a kind, and refuses steps among them", () => {
    const save = { op: "library.save", id: ID, choices: { drop: [1] }, name: "a", kind: "test", description: "b\nc" };
    expect(ok({ ...save, steps: [] })).toEqual({ ...save, choices: { drop: [1], params: [], rows: [], cleared: [] } });
    for (const bad of [{ choices: { steps: [] } }, { choices: null }, { choices: { drop: ["1"] } }, { kind: "tests" }, { name: "a\nb" }, { description: "x".repeat(2001) }]) {
      expect(() => ok({ ...save, ...bad }), JSON.stringify(bad)).toThrow(BridgeError);
    }
  });

  it("library.run takes named values, bounded in number and length", () => {
    const start = (values: unknown) => ok({ op: "library.run", id: ID, values });
    const longest = "é".repeat(MAX_PROMPT_CHARS);
    expect(start({ note: "a\n\tb/?&#", "période_1": longest })).toEqual({ op: "library.run", id: ID, values: { note: "a\n\tb/?&#", "période_1": longest } });
    const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, n) => [`p${String(n)}`, ""]));
    expect(start(many(50))).toMatchObject({ values: { p49: "" } });
    for (const bad of [undefined, null, [], "a", many(51), { a: 1 }, { a: null }, { "two words": "" }, { "": "" }, { [`a${"b".repeat(64)}`]: "" }, { a: `${longest}é` }, { a: "\u0000" }]) {
      expect(() => start(bad), Object.keys(bad ?? {}).join().slice(0, 60)).toThrow(BridgeError);
    }
    expect(() => parseMessage(`{"op":"library.run","id":"${ID}","values":{"__proto__":"x"}}`)).toThrow(BridgeError);
  });

  it("agent.answer with an unknown choice is refused", () => {
    for (const choice of ["yes", "ALWAYS", "", 1, undefined]) {
      expect(() => ok({ op: "agent.answer", requestId: ID, choice, maxAmount: null }), String(choice)).toThrow(BridgeError);
    }
  });

  it("a maximum amount needs a positive number and a currency code", () => {
    const answer = (maxAmount: unknown) => ok({ op: "agent.answer", requestId: ID, choice: "always", maxAmount });
    expect(answer({ value: 12.5, currency: "EUR" })).toMatchObject({ maxAmount: { value: 12.5, currency: "EUR" } });
    for (const bad of [{ value: -1, currency: "EUR" }, { value: 0, currency: "EUR" }, { value: "1", currency: "EUR" }, { value: 1, currency: "eur" }, 5, []]) {
      expect(() => answer(bad), JSON.stringify(bad)).toThrow(BridgeError);
    }
  });

  it("the fields that may change are at most 50 places, and none when not told", () => {
    const answer = (variable: unknown) => ok({ op: "agent.answer", requestId: ID, choice: "always", maxAmount: null, variable });
    expect(answer(["/body/note", "/query/0"])).toMatchObject({ variable: ["/body/note", "/query/0"] });
    expect(answer(undefined)).toMatchObject({ variable: [] });
    expect(answer(Array.from({ length: 50 }, (_, index) => `/body/${String(index)}`))).toBeDefined();
    for (const bad of [null, "/body/a", { 0: "/body/a" }, [1], ["/body/\n"], [`/body/${"x".repeat(500)}`], Array.from({ length: 51 }, (_, index) => `/body/${String(index)}`)]) {
      expect(() => answer(bad), JSON.stringify(bad).slice(0, 60)).toThrow(BridgeError);
    }
  });

  it("a request keeps its lines, but no other control character", () => {
    expect(ok({ op: "agent.ask", text: "a\n\tb", conversationId: ID })).toMatchObject({ text: "a\n\tb", conversationId: ID });
    expect(() => ok({ op: "agent.ask", text: "a\u0000", conversationId: null })).toThrow(BridgeError);
  });

  it("a request as long as its field is accepted, whatever it is written in", () => {
    for (const character of ["a", "é", "語", "\n", "\ud83d"]) {
      const text = character.repeat(MAX_PROMPT_CHARS);
      expect(ok({ op: "agent.ask", text, conversationId: null }), character).toMatchObject({ text });
      expect(ok({ op: "agent.reply", requestId: ID, text }), character).toMatchObject({ text });
      expect(() => ok({ op: "agent.ask", text: `${text}a`, conversationId: null }), character).toThrow("too long");
    }
    const ui = join(__dirname, "../../ui");
    expect(readFileSync(join(ui, "agent.html"), "utf8")).toContain(`maxlength="${String(MAX_PROMPT_CHARS)}"`);
    expect(readFileSync(join(ui, "js/agent.js"), "utf8")).toContain(`field.maxLength = ${String(MAX_PROMPT_CHARS)};`);
  });

  it("the accounts are a list of strings", () => {
    for (const hosts of ["a.com", [1], null, Array.from({ length: 1000 }, () => "a.com")]) {
      expect(() => ok({ op: "settings.accounts", hosts })).toThrow(BridgeError);
    }
  });
});

describe("the MCP ops", () => {
  it("are only taken from the page they belong to", () => {
    const on = parseMessage('{"op":"settings.mcp","enabled":true}');
    expect(on).toEqual({ op: "settings.mcp", enabled: true });
    expect(opAllowed("settings-page", on)).toBe(true);
    expect(opAllowed("agent-panel", on)).toBe(false);
    expect(opAllowed("library-page", on)).toBe(false);
    const off = parseMessage('{"op":"agent.disconnect"}');
    expect(opAllowed("agent-panel", off)).toBe(true);
    expect(opAllowed("home-page", off)).toBe(false);
  });

  it("refuses a setting that is not a yes or a no", () => {
    expect(() => parseMessage('{"op":"settings.mcp"}')).toThrow("missing field");
    expect(() => parseMessage('{"op":"settings.mcp","enabled":"yes"}')).toThrow("wrong type");
  });
});
