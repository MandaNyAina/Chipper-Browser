/**
 * What must not move in the everyday browser when the engine it shares with Chipper Agent Browser
 * does (`docs/development.md`). The snapshot was taken before that application existed: a change to it
 * is a change to what the user's own browser tells programs, and must be wanted for itself.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isAllowedTarget } from "./agent-policy";
import { parseEntry } from "./library";
import { claudeCommand, GUIDES, INSTRUCTIONS, mcpTools, parseMcpCall } from "./mcp";

const src = join(__dirname, "..");

describe("the everyday browser", () => {
  it("tells programs the same tools, in the same words, with the same arguments", () => {
    expect({ tools: mcpTools(), INSTRUCTIONS, GUIDES, command: claudeCommand("/x/chipper.sock") }).toMatchSnapshot();
  });

  it.each(["set_viewport", "fill_account"])("does not know %s", (name) => {
    expect(() => parseMcpCall(name, {})).toThrow("unknown tool");
  });

  it("still asks where to export to", () => {
    expect(() => parseMcpCall("export_test", { id: "x" })).toThrow("folder");
  });

  it.each(["http://localhost:4173/", "http://127.0.0.1:4173/", "http://[::1]/", "http://192.168.1.2/"])("keeps the agent away from %s", (url) => {
    expect(isAllowedTarget(new URL(url), false)).toBe(false);
  });

  it("refuses the tests of the other application", () => {
    const entry = { version: 1, name: "t", kind: "test", description: "", params: [], needsUser: false, steps: [] };
    const target = { role: "textbox", name: "Password", within: [], frame: "https://a.example" };
    expect(parseEntry(entry)).toStrictEqual(entry);
    expect(() => parseEntry({ ...entry, viewport: { width: 390, height: 844 } })).toThrow();
    expect(() => parseEntry({ ...entry, steps: [{ do: "type", target, text: "client.password", account: true }] })).toThrow();
  });

  it("holds nothing of the other application: neither its code nor its launch file", () => {
    const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("agent-browser/") && !file.startsWith("shared/preview-"),
    );
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((file) => /from "[^"]*(?:agent-browser\/|\/preview-)/u.test(readFileSync(join(src, file), "utf8")))).toEqual([]);
    // It takes no argument of any kind.
    expect(readFileSync(join(src, "main/main.ts"), "utf8")).not.toContain("process.argv");
  });
});
