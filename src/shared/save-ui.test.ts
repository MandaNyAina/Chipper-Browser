import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_DESCRIPTION_CHARS } from "./cleanup";
import { MAX_NAME_CHARS } from "./library";

const ui = join(__dirname, "../../ui");
const html = readFileSync(join(ui, "agent.html"), "utf8");
const save = readFileSync(join(ui, "js/save.js"), "utf8");
const css = readFileSync(join(__dirname, "../../styles/pages/agent.css"), "utf8");

describe("the save screen", () => {
  it("has every element that its script asks for", () => {
    const ids = [...save.matchAll(/\$\("([\w-]+)"\)/gu)].map((match) => match[1] ?? "").filter((id) => id.startsWith("save-"));
    expect(ids.length).toBeGreaterThan(10);
    for (const id of ids) {
      expect(html, id).toContain(`id="${id}"`);
    }
  });

  it("gives each field a label, and its limits are those of the browser", () => {
    for (const id of ["save-name", "save-description"]) {
      expect(html).toContain(`<label for="${id}">`);
    }
    expect(html).toContain(`<input id="save-name" class="field" type="text" maxlength="${String(MAX_NAME_CHARS)}">`);
    expect(html).toMatch(new RegExp(`id="save-description"[^>]*maxlength="${String(MAX_DESCRIPTION_CHARS)}"`, "u"));
  });

  it("tells problems and results to assistive technology", () => {
    expect(html).toMatch(/id="save-problem"[^>]*role="alert"/u);
    expect(html).toMatch(/id="save-clean-status"[^>]*role="status"/u);
    expect(html).toMatch(/id="save-note"[^>]*role="status"/u);
  });

  it("sends no step of its own: only choices about the recorded ones", () => {
    const sent = [...save.matchAll(/send\(\{[^}]*\}/gu)].map((match) => match[0]);
    expect(sent.length).toBe(4);
    for (const message of sent) {
      expect(message).toMatch(/op: "library\.(?:draft|cleanup|save)"/u);
      expect(message).not.toContain("steps");
    }
  });

  it("cannot save while a change is on its way, and shows again what holds after a refused one", () => {
    expect(save).toMatch(/\$\("save-submit"\)\.disabled = isCleaning \|\| isPending/u);
    const change = save.slice(save.indexOf("async function change("), save.indexOf("function withParams"));
    expect(change.slice(change.indexOf("catch"))).toContain("render()");
    expect(save).toContain("may ask for your approval");
  });

  it("takes its colours from the tokens only", () => {
    expect(css).not.toMatch(/#[\da-f]{3,8}\b(?![^{]*\{)|rgb\(/iu);
  });
});

describe("a request on the save screen", () => {
  it("shows every field, those of the address too, and makes only whole values parameters", () => {
    expect(save).toMatch(/if \(step\.address\) item\.append\(fieldText\(value\)\)/u);
    expect(save).toMatch(/part\.readOnly = isWhole/u);
  });
});

it("a request that asks on every run says so", () => {
  expect(save).toContain("This request will ask for your approval on every run.");
});

describe("a click that sent a write", () => {
  it("can be saved as that request by the user's choice only, and says why when it cannot", () => {
    expect(save).toContain("Send the request it sent instead of clicking");
    expect(save).toContain("It asks for your approval on every run.");
    expect(save).toContain("Saved as a click: ");
    expect(save).toMatch(/const empty = \{[^}]*requests: \[\]/u);
  });
});
