import { describe, expect, it } from "vitest";
import { mcpTools } from "./mcp";
import { parsePreviewCall, PREVIEW_GUIDES, PREVIEW_INSTRUCTIONS, previewTools } from "./preview-mcp";

describe("previewTools", () => {
  const names = previewTools(["client.password"]).map(({ name }) => name);

  it("are those of the everyday browser, but for asking somebody", () => {
    expect(names).toEqual(expect.arrayContaining(mcpTools().map(({ name }) => name).filter((name) => name !== "ask_user")));
    expect(names).not.toContain("ask_user");
    expect(new Set(names).size).toBe(names.length);
  });

  it("names the accounts, and says when there are none", () => {
    const of = (accounts: readonly string[]): string | undefined => previewTools(accounts).find(({ name }) => name === "fill_account")?.description;
    expect(of(["client.password"])).toContain("client.password");
    expect(of([])).toContain("No test account");
  });

  it("has no folder to choose for an export", () => {
    expect(JSON.stringify(previewTools([]).find(({ name }) => name === "export_test")?.inputSchema)).not.toContain("folder");
  });

  it("never speaks of asking or of a user who confirms", () => {
    expect(PREVIEW_GUIDES.testing).toContain("fill_account");
    expect(`${PREVIEW_INSTRUCTIONS}${PREVIEW_GUIDES.testing}`).not.toMatch(/ask_user|user confirms|asked for it|folder you give|folder of the project/u);
  });
});

describe("parsePreviewCall", () => {
  it("reads what only this browser has", () => {
    expect(parsePreviewCall("set_viewport", { width: 390, height: 844 })).toEqual({ kind: "set_viewport", size: { width: 390, height: 844 } });
    expect(parsePreviewCall("fill_account", { ref: "e1", name: "client.password" })).toEqual({ kind: "fill_account", ref: "e1", name: "client.password" });
    expect(parsePreviewCall("export_test", { id: "x" })).toEqual({ kind: "export_test", id: "x", folder: "", fileName: null });
  });

  it.each([
    ["ask_user", { question: "?" }],
    ["export_test", { id: "x", folder: "/tmp" }],
    ["set_viewport", { width: 319, height: 844 }],
    ["set_viewport", { width: 390, height: 2001 }],
    ["set_viewport", { width: 390.5, height: 844 }],
    ["set_viewport", { width: "390", height: 844 }],
    ["set_viewport", { width: 390, height: 844, mobile: true }],
    ["fill_account", { ref: "e1", name: "{{x}}" }],
    ["fill_account", { ref: "e1" }],
    ["fill_account", []],
    ["nothing", {}],
  ])("refuses %s %j", (name, args) => {
    expect(() => parsePreviewCall(name, args)).toThrow();
  });
});
