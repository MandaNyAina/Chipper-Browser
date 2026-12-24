import { describe, expect, it } from "vitest";
import { Suggestions, type SuggestionsDeps } from "./suggestions";

const NOW = 1_000_000_000;
const field = { text: "a", x: 100, y: 70, width: 600 };

function setup() {
  const calls: unknown[][] = [];
  const history = [{ url: "https://a.test/", title: "A page", visits: 1, last: NOW }];
  let time = NOW;
  const record =
    (name: string) =>
    (...args: unknown[]): void => {
      calls.push([name, ...args]);
    };
  const deps: SuggestionsDeps = {
    history: { all: () => history },
    bookmarks: { list: () => [{ url: "https://ab.test/", title: "Kept" }] },
    isBlocked: () => false,
    view: { show: record("show"), hide: record("hide"), send: record("send") },
    windowWidth: () => 1280,
    load: record("load"),
    picked: record("picked"),
    now: () => time,
  };
  const names = (): unknown[] => calls.map(([name]) => name);
  return { suggestions: new Suggestions(deps), history, calls, names, later: (ms: number) => (time += ms) };
}

describe("Suggestions", () => {
  it("answers the toolbar with the rows, and shows them under the field", () => {
    const { suggestions, calls } = setup();
    const reply = JSON.parse(suggestions.suggest(field)) as unknown;
    const items = [{ url: "https://a.test/", title: "A page" }, { url: "https://ab.test/", title: "Kept" }];
    expect(reply).toEqual({ items, completion: "a.test" });
    expect(calls).toEqual([
      ["send", { type: "suggest.render", items, selected: null, query: "a" }],
      ["show", { x: 100, y: 76, width: 600, height: 108 }],
    ]);
  });

  it("shows nothing when nothing matches", () => {
    const { suggestions, names } = setup();
    suggestions.suggest(field);
    expect(JSON.parse(suggestions.suggest({ ...field, text: "zzz" }))).toEqual({ items: [], completion: null });
    expect(names()).toEqual(["send", "show", "hide"]);
  });

  it("highlights a row that exists only", () => {
    const { suggestions, calls } = setup();
    suggestions.suggest(field);
    calls.length = 0;
    suggestions.select(1);
    suggestions.select(5);
    expect(calls).toEqual([["send", { type: "suggest.select", selected: 1 }]]);
  });

  it("loads the address it holds for a picked row, once, and tells the toolbar", () => {
    const { suggestions, calls, names } = setup();
    suggestions.suggest(field);
    calls.length = 0;
    suggestions.pick(1);
    suggestions.pick(1);
    expect(calls).toContainEqual(["load", "https://ab.test/"]);
    expect(names().filter((name) => name === "load")).toHaveLength(1);
    expect(names()).toContain("picked");
  });

  it("still takes a press that crossed the field's blur", () => {
    const { suggestions, calls, later } = setup();
    suggestions.suggest(field);
    suggestions.hide();
    later(100);
    suggestions.pick(0);
    expect(calls).toContainEqual(["load", "https://a.test/"]);
  });

  it("forgets the rows when the history goes: no stale row can be picked", () => {
    const { suggestions, history, names } = setup();
    suggestions.suggest(field);
    history.length = 0;
    suggestions.close();
    suggestions.pick(0);
    expect(names()).not.toContain("load");
    expect(names().at(-1)).toBe("hide");
    expect(suggestions.suggest(field)).not.toContain("a.test/");
  });
});
