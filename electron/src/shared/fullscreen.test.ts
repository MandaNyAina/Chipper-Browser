import { describe, expect, it } from "vitest";
import { INITIAL_FULLSCREEN, reduceFullscreen, type FullscreenEffects, type FullscreenEvent, type FullscreenState } from "./fullscreen";

const none: FullscreenEffects = { exitHtmlOf: null, setOs: null, chromeHidden: null };
const inHtml = (htmlTab: number, osBefore: boolean): FullscreenState => ({ htmlTab, osBefore });

describe("reduceFullscreen", () => {
  const table: readonly (readonly [string, FullscreenState, FullscreenEvent, FullscreenState, FullscreenEffects])[] = [
    [
      "a video enters fullscreen from a window",
      INITIAL_FULLSCREEN,
      { kind: "html-enter", tab: 1, osNow: false },
      inHtml(1, false),
      { exitHtmlOf: null, setOs: true, chromeHidden: true },
    ],
    [
      "a video enters fullscreen from the user's own fullscreen",
      INITIAL_FULLSCREEN,
      { kind: "html-enter", tab: 1, osNow: true },
      inHtml(1, true),
      { exitHtmlOf: null, setOs: null, chromeHidden: true },
    ],
    [
      "leaving the video returns to a window when it came from one",
      inHtml(1, false),
      { kind: "html-leave", tab: 1 },
      INITIAL_FULLSCREEN,
      { exitHtmlOf: null, setOs: false, chromeHidden: false },
    ],
    [
      "leaving the video keeps the user's own fullscreen",
      inHtml(1, true),
      { kind: "html-leave", tab: 1 },
      INITIAL_FULLSCREEN,
      { exitHtmlOf: null, setOs: null, chromeHidden: false },
    ],
    ["a leave from a tab that does not own it is ignored", inHtml(1, false), { kind: "html-leave", tab: 2 }, inHtml(1, false), none],
    [
      "closing the owner ends it",
      inHtml(1, false),
      { kind: "tab-closed", tab: 1 },
      INITIAL_FULLSCREEN,
      { exitHtmlOf: null, setOs: false, chromeHidden: false },
    ],
    ["closing another tab changes nothing", inHtml(1, false), { kind: "tab-closed", tab: 2 }, inHtml(1, false), none],
    [
      "activating another tab exits the owner's fullscreen",
      inHtml(1, true),
      { kind: "tab-activated", tab: 2 },
      INITIAL_FULLSCREEN,
      { exitHtmlOf: 1, setOs: null, chromeHidden: false },
    ],
    ["activating the owner changes nothing", inHtml(1, false), { kind: "tab-activated", tab: 1 }, inHtml(1, false), none],
    ["activating a tab with no fullscreen changes nothing", INITIAL_FULLSCREEN, { kind: "tab-activated", tab: 3 }, INITIAL_FULLSCREEN, none],
    [
      "a second tab asking takes over and the first is asked to exit",
      inHtml(1, false),
      { kind: "html-enter", tab: 2, osNow: true },
      inHtml(2, false),
      { exitHtmlOf: 1, setOs: null, chromeHidden: null },
    ],
    ["the owner asking again changes nothing", inHtml(1, false), { kind: "html-enter", tab: 1, osNow: true }, inHtml(1, false), none],
  ];

  it.each(table)("%s", (_name, state, event, nextState, effects) => {
    expect(reduceFullscreen(state, event)).toEqual({ state: nextState, effects });
  });

  it("the late leave of a tab that was replaced does not end the new owner's fullscreen", () => {
    const taken = reduceFullscreen(inHtml(1, false), { kind: "html-enter", tab: 2, osNow: true });
    const late = reduceFullscreen(taken.state, { kind: "html-leave", tab: 1 });
    expect(late).toEqual({ state: inHtml(2, false), effects: none });
  });
});
