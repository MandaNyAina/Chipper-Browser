import { describe, expect, it } from "vitest";
import { parseRequest } from "./request";

import { MAX_LARGE_MESSAGE_BYTES, MAX_MESSAGE_BYTES, parseAgentToMain, parseToolArgs, type ToolName } from "./agent-protocol";

const call = (name: string, args: unknown = {}) => ({ type: "tool-call", runId: "r1", callId: "c1", name, args });
const done = (text: string) => ({ type: "done", runId: "r1", text });

describe("parseAgentToMain", () => {
  it("accepts each message type", () => {
    const messages = [
      call("click", { ref: "e1" }),
      { type: "usage", runId: "r1", input: 0, output: 12 },
      done(""),
      { type: "cleaned", runId: "r1", proposal: { drop: [1] } },
      { type: "error", runId: "r1", message: "no network" },
    ];
    for (const message of messages) {
      expect(parseAgentToMain(message)).toEqual(message);
    }
  });

  it("refuses an unknown tool", () => {
    for (const name of ["execute", "write_file", "task", "toString", "__proto__", ""]) {
      expect(() => parseAgentToMain(call(name))).toThrow("unknown tool");
    }
  });

  it("refuses anything that is not one of the messages", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const bad: unknown[] = [
      null,
      undefined,
      "done",
      42,
      [],
      cyclic,
      { type: "start", runId: "r1" },
      { type: "toString", runId: "r1" },
      { runId: "r1", text: "" },
      { type: "done", text: "" },
      { type: "done", runId: "", text: "" },
      { type: "done", runId: "x".repeat(201), text: "" },
      { type: "done", runId: "r1", text: 1 },
      { type: "done", runId: "r1", text: "", extra: true },
      { type: "cleaned", runId: "r1", proposal: [] },
      { type: "cleaned", runId: "r1", proposal: {}, steps: [] },
      { type: "error", runId: "r1" },
      { type: "usage", runId: "r1", input: -1, output: 0 },
      { type: "usage", runId: "r1", input: 1.5, output: 0 },
      { type: "usage", runId: "r1", input: 0, output: Number.NaN },
      { type: "tool-call", runId: "r1", name: "snapshot", args: {} },
      call("snapshot", null),
      call("snapshot", []),
      call("snapshot", "x"),
    ];
    for (const message of bad) {
      expect(() => parseAgentToMain(message)).toThrow();
    }
  });

  it("returns plain data, not the objects it was given", () => {
    const message = call("click", { ref: "e1", blob: new ArrayBuffer(8) });
    expect(parseAgentToMain(message)).toEqual(call("click", { ref: "e1", blob: {} }));
  });

  it("refuses an oversized message", () => {
    const big = "a".repeat(MAX_MESSAGE_BYTES);
    expect(() => parseAgentToMain({ type: "error", runId: "r1", message: big })).toThrow("too large");
    expect(() => parseAgentToMain(call("type", { ref: "e1", text: big }))).toThrow("too large");
    // Under the cap in characters, over it in bytes.
    expect(() => parseAgentToMain(call("remember", { note: "é".repeat(MAX_MESSAGE_BYTES / 2) }))).toThrow("too large");
  });

  it("gives a report and a final answer the larger cap", () => {
    const report = "a".repeat(1024 * 1024);
    expect(parseAgentToMain(done(report))).toEqual(done(report));
    const save = call("save_report", { title: "t", markdown: report });
    expect(parseAgentToMain(save)).toEqual(save);
    const huge = "a".repeat(MAX_LARGE_MESSAGE_BYTES);
    expect(() => parseAgentToMain(done(huge))).toThrow("too large");
    expect(() => parseAgentToMain(call("save_report", { title: "t", markdown: huge }))).toThrow("too large");
  });
});

describe("parseToolArgs", () => {
  it("accepts each tool with its arguments", () => {
    const cases: [ToolName, Record<string, unknown>, Record<string, unknown>?][] = [
      ["open_url", { url: "https://example.com/" }],
      ["snapshot", {}],
      ["read_text", {}],
      ["read", { ref: "e1", as: "sales" }, { ref: "e1", as: "sales", settled: false }],
      ["read", { ref: "e1", as: "chat", settled: true }],
      ["expect", { text: "Order sent" }],
      ["click", { ref: "e1" }, { ref: "e1", sensitive: false }],
      ["click", { ref: "e1", sensitive: true }],
      ["type", { ref: "e1", text: "a\nb" }, { ref: "e1", text: "a\nb", sensitive: false }],
      ["type", { ref: "e1", text: "", sensitive: true }],
      ["select", { ref: "e1", value: "" }, { ref: "e1", value: "", sensitive: false }],
      ["press_key", { key: "Enter" }],
      ["press_key", { key: "ArrowLeft" }],
      ["press_key", { key: "PageDown" }],
      ["scroll", { direction: "up" }],
      ["scroll", { direction: "down" }],
      ["wait", { seconds: 2.5 }],
      ["go_back", {}],
      ["screenshot", {}],
      ["ask_user", { question: "Log in, then tell me." }],
      ["save_report", { title: "Prices", markdown: "# Prices\n" }],
      ["remember", { note: "Prefers euros." }],
      ["list_actions", {}],
      ["list_requests", {}],
      ["read_request", { id: "r12" }],
      ["request", { method: "GET", url: "https://a.example/x" }, { request: parseRequest({ method: "GET", url: "https://a.example/x" }), extract: [], endMarker: null, timeoutMs: 60_000 }],
      [
        "request",
        { method: "GET", url: "https://a.example/x", extract: [{ path: "data.id", as: "id" }], end_marker: "[DONE]", timeout_seconds: 900 },
        { request: parseRequest({ method: "GET", url: "https://a.example/x" }), extract: [{ path: "data.id", as: "id" }], endMarker: "[DONE]", timeoutMs: 300_000 },
      ],
      ["run_action", { id: "a1" }, { id: "a1", values: {} }],
      ["run_action", { id: "a1", values: { order: "#1002", "période": "a\nb", empty: "" } }],
    ];
    for (const [name, args, expected] of cases) {
      expect(parseToolArgs(name, args)).toEqual({ name, ...(expected ?? args) });
    }
  });

  it("refuses a key outside the list", () => {
    for (const key of ["a", "Delete", "F5", "Meta+L", "enter", ""]) {
      expect(() => parseToolArgs("press_key", { key })).toThrow();
    }
  });

  it("clamps wait to 10 seconds", () => {
    expect(parseToolArgs("wait", { seconds: 600 })).toEqual({ name: "wait", seconds: 10 });
    for (const seconds of [-1, Number.NaN, Number.POSITIVE_INFINITY, "5", undefined]) {
      expect(() => parseToolArgs("wait", { seconds })).toThrow();
    }
  });

  it("refuses missing, mistyped and unexpected arguments", () => {
    const bad: [ToolName, Record<string, unknown>][] = [
      ["open_url", {}],
      ["open_url", { url: "" }],
      ["open_url", { url: "https://a.com/\n" }],
      ["open_url", { url: `https://a.com/${"a".repeat(9000)}` }],
      ["snapshot", { ref: "e1" }],
      ["click", {}],
      ["click", { ref: 1 }],
      ["click", { ref: "e1", sensitive: "no" }],
      ["click", { ref: "e1", sensitive: null }],
      ["type", { ref: "e1" }],
      ["type", { ref: "e1", text: "a\u0000" }],
      ["select", { ref: "e1", value: 2 }],
      ["scroll", { direction: "left" }],
      ["read", { ref: "e1" }],
      ["read", { ref: "e1", as: " " }],
      ["read", { ref: "e1", as: "a", settled: "yes" }],
      ["read", { ref: "e1", as: "a", settled: null }],
      ["read", { ref: "e1", as: "a\nb" }],
      ["read", { ref: "e1", as: "__proto__" }],
      ["read", { ref: "e1", as: "a".repeat(101) }],
      ["expect", { text: " " }],
      ["expect", { text: "a".repeat(1001) }],
      ["ask_user", { question: "  " }],
      ["save_report", { title: "a\nb", markdown: "x" }],
      ["save_report", { title: "t", markdown: "é".repeat(600 * 1024) }],
      ["remember", { note: "" }],
      ["list_actions", { kind: "test" }],
      ["list_requests", { url: "x" }],
      ["read_request", {}],
      ["read_request", { id: "r".repeat(100) }],
      ["request", {}],
      ["request", { method: "GET", url: "https://a.example/x", more: 1 }],
      ["request", { method: "GET", url: "https://a.example/x?t=", holes: [{ at: "/query/0", value: { ref: "meta", name: "t" } }] }],
      ["request", { method: "GET", url: "https://a.example/x?t=", holes: [{ at: "/query/0", param: "t" }] }],
      ["request", { method: "GET", url: "https://a.example/x", timeout_seconds: 0 }],
      ["request", { method: "GET", url: "https://a.example/x", extract: [{ path: "a", as: "x" }, { path: "b", as: "x" }] }],
      ["request", { method: "GET", url: "https://a.example/x", extract: [{ path: "a", as: "__proto__" }] }],
      ["run_action", {}],
      ["run_action", { id: "" }],
      ["run_action", { id: "a1", values: [] }],
      ["run_action", { id: "a1", values: null }],
      ["run_action", { id: "a1", values: { order: 2 } }],
      ["run_action", { id: "a1", values: { order: "a\u0000" } }],
      ["run_action", { id: "a1", values: { order: "a".repeat(8193) } }],
      ["run_action", { id: "a1", values: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`p${String(i)}`, ""])) }],
      ["run_action", { id: "a1", steps: [] }],
    ];
    for (const [name, args] of bad) {
      expect(() => parseToolArgs(name, args), `${name} ${Object.keys(args).join()}`).toThrow();
    }
  });
});
