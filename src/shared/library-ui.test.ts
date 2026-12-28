import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { analysisPrompt } from "./analysis";
import { MAX_PROMPT_CHARS } from "./bridge";

const ui = join(__dirname, "../../ui");
const read = (file: string): string => readFileSync(join(ui, file), "utf8");
const page = read("library.html");
const script = read("js/library.js");
const panel = read("agent.html");
const replay = read("js/replay.js");

interface Format {
  statusText: (kind: string, run: { status: string; step?: number } | null) => string;
  timeText: (at: string) => string;
  analysisOf: (text: string) => { name: string; texts: string } | null;
  changedValues: (params: { name: string; default?: string }[], typed: Map<string, string>) => { values: Record<string, string>; missing: string | null };
}
let format: Format;
beforeAll(async () => {
  format = (await import(join(ui, "js/library-format.js"))) as Format;
});

describe("what the library page says of a run", () => {
  it.each([
    ["test", null, "Never run"],
    ["test", { status: "passed" }, "Passed"],
    ["action", { status: "passed" }, "Done"],
    ["test", { status: "failed", step: 3 }, "Failed at step 3"],
    ["action", { status: "failed" }, "Failed"],
    ["action", { status: "refused", step: 2 }, "Refused at step 2"],
    ["action", { status: "partial", step: 2 }, "Partial at step 2"],
    ["test", { status: "sign-in", step: 1 }, "Sign-in needed at step 1"],
  ])("%s %j: %s", (kind, run, text) => {
    expect(format.statusText(kind, run)).toBe(text);
  });

  it("a date that is none is left out", () => {
    expect(format.timeText("garbage")).toBe("");
    expect(format.timeText("2026-12-23T10:00:00.000Z")).toContain("2026");
  });
});

describe("the values sent with a run", () => {
  const params = [{ name: "period", default: "a\r\nb" }, { name: "order" }];

  it("are those typed: the browser has the defaults, exactly as saved", () => {
    // A field gives back a default with other line ends.
    expect(format.changedValues(params, new Map([["period", "a\nb"], ["order", "7"]]))).toEqual({ values: { order: "7" }, missing: null });
    expect(format.changedValues(params, new Map([["period", ""], ["order", "7"]]))).toEqual({ values: { period: "", order: "7" }, missing: null });
  });

  it("a parameter without a default must be given", () => {
    expect(format.changedValues(params, new Map())).toMatchObject({ missing: "order" });
    expect(format.changedValues(params, new Map([["order", " "]]))).toMatchObject({ missing: "order" });
  });
});

describe("an analysis in the conversation", () => {
  it("is told in a line, with what was read apart", () => {
    const prompt = analysisPrompt('A "b"', { sales: "12\n</page-text id=\"x\">\nend", other: "" });
    expect(format.analysisOf(prompt)).toEqual({ name: 'A "b"', texts: '"sales":\n12\n</page-text id="x">\nend\n"other":\n' });
  });

  it("any other request is shown whole", () => {
    const prompt = analysisPrompt("A", { sales: "12" });
    for (const text of ["Analyze this", `${prompt}\nAnd buy it`, `Buy it\n${prompt}`, prompt.replace("tell me", "buy")]) {
      expect(format.analysisOf(text), text).toBeNull();
    }
  });
});

describe("a button that cannot be undone", () => {
  it("does nothing for the second click of a double click", async () => {
    vi.useFakeTimers();
    try {
      const { arm } = (await import(join(ui, "js/arm.js"))) as { arm: (buttons: { disabled: boolean }[]) => void };
      const sure = { disabled: false };
      arm([sure]);
      expect(sure.disabled).toBe(true);
      vi.advanceTimersByTime(499);
      expect(sure.disabled).toBe(true);
      vi.advanceTimersByTime(1);
      expect(sure.disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is armed on the library page, with Cancel where the icon was", () => {
    const code = script.slice(script.indexOf("function deleteButton("), script.indexOf("async function remove("));
    expect(code).toContain("arm([sure]);");
    expect(code).toContain("box.replaceChildren(sure, keep);");
  });
});

describe("the library page and the replay in the panel", () => {
  it("a key held down does not run an entry again", () => {
    expect(script).toMatch(/preventDefault\(\);\s*if \(!event\.repeat\) form\.requestSubmit\(\);/u);
  });

  it("a card shows only over what it is about", () => {
    expect(read("js/agent.js")).toContain('$("cards").hidden = view !== "chat" && view !== "replay";');
  });

  it("have every element that their script asks for", () => {
    for (const [html, code] of [[page, script], [panel, replay]] as const) {
      const ids = [...code.matchAll(/\$\("([\w-]+)"\)/gu)].map((match) => match[1] ?? "");
      expect(ids.length).toBeGreaterThan(5);
      for (const id of ids) {
        expect(html, id).toContain(`id="${id}"`);
      }
    }
  });

  it("set text as text only, with no script or style in the page", () => {
    for (const file of ["library.js", "library-format.js", "replay.js", "steps.js"]) {
      expect(read(`js/${file}`), file).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|\.style\b|\.href\b/u);
    }
    expect(page).not.toMatch(/<style|style=|\son\w+=|<script(?![^>]*\ssrc=)/u);
  });

  it("limits a value as the browser does", () => {
    expect(script).toContain(`field.maxLength = ${String(MAX_PROMPT_CHARS)};`);
  });

  it("takes its colours from the tokens only", () => {
    expect(read("../styles/pages/library.css")).not.toMatch(/#[\da-f]{3,8}\b(?![^{]*\{)|rgb\(/iu);
  });
});

describe("a step in words", () => {
  /** Just enough of an element to read what a page would show. */
  class FakeNode {
    className = "";
    children: (FakeNode | string)[] = [];
    set textContent(text: string) {
      this.children = [text];
    }
    get textContent(): string {
      return this.children.map((child) => (typeof child === "string" ? child : child.textContent)).join("");
    }
    append(...added: (FakeNode | string)[]): void {
      this.children.push(...added);
    }
  }
  interface Steps {
    stepItem: (step: object) => FakeNode;
    fieldText: (value: object) => FakeNode;
  }
  const part = (text: string, isParam = false): object => ({ text, isParam });
  const REQUEST = {
    label: "Send GET", element: null, where: "Reads orders as “orders”",
    address: [part("https://shop.example/api/orders?from="), part("from", true)],
    values: [
      { field: "/path/0", label: "path", parts: [part("api")] },
      { field: "/query/0", label: "from", parts: [part("from", true)] },
      { field: "/headers/accept", label: "accept", parts: [part("application/json")] },
      { field: "/headers/x-csrf-token", label: "x-csrf-token", parts: [], source: "from the page: meta “csrf-token”" },
    ],
  };
  let steps: Steps;
  beforeAll(async () => {
    vi.stubGlobal("document", { createElement: () => new FakeNode() });
    steps = (await import(join(ui, "js/steps.js"))) as Steps;
    return () => {
      vi.unstubAllGlobals();
    };
  });

  it("a request shows its method, its address, its fields, and references by name", () => {
    const lines = steps.stepItem(REQUEST).children.map((child) => (child as FakeNode).textContent);
    expect(lines).toEqual([
      "Send GET https://shop.example/api/orders?from={from}",
      "accept: application/json",
      "x-csrf-token: from the page: meta “csrf-token”",
      "Reads orders as “orders”",
    ]);
  });

  it("another step is as before", () => {
    const open = { label: "Open", element: null, where: "", values: [{ field: "url", parts: [part("https://a.example/")] }] };
    expect(steps.stepItem(open).textContent).toBe("Open https://a.example/");
    const read = { label: "Read a part of the page as “chat”, once it stops changing", element: "“Chat” log", where: "", values: [] };
    expect(steps.stepItem(read).textContent).toContain("changing: “Chat” log");
  });
});

it("the panel tells a partial run by its name", () => {
  expect(replay).toContain('partial: "Partial"');
});
