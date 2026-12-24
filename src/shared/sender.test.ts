import { describe, expect, it } from "vitest";
import { classifySender } from "./sender";

const tab = (frameUrl: string, isMainFrame = true): ReturnType<typeof classifySender> =>
  classifySender({ isToolbar: false, isPanel: false, frameUrl, isMainFrame });

describe("classifySender", () => {
  it("the toolbar view's own page is the toolbar", () => {
    expect(classifySender({ isToolbar: true, isPanel: false, frameUrl: "chipper://ui/index.html", isMainFrame: true })).toBe("toolbar");
    expect(classifySender({ isToolbar: true, isPanel: false, frameUrl: "chipper://ui/", isMainFrame: true })).toBe("toolbar");
  });

  it("our pages in a tab are named by their address", () => {
    expect(tab("chipper://home/")).toBe("home-page");
    expect(tab("chipper://history/")).toBe("history-page");
    expect(tab("chipper://blocklist/")).toBe("blocklist-page");
  });

  it("a website is never one of ours", () => {
    expect(tab("https://chipper.example/")).toBeNull();
    expect(tab("https://home/")).toBeNull();
    expect(tab("http://localhost:8765/p.html")).toBeNull();
  });

  it("a subframe never speaks for its page, not even an embedded home page", () => {
    expect(tab("chipper://home/", false)).toBeNull();
    expect(classifySender({ isToolbar: true, isPanel: false, frameUrl: "chipper://ui/", isMainFrame: false })).toBeNull();
  });

  it("the toolbar page loaded in a tab is refused, and so is a tab page in the toolbar", () => {
    expect(tab("chipper://ui/index.html")).toBeNull();
    expect(classifySender({ isToolbar: true, isPanel: false, frameUrl: "chipper://home/", isMainFrame: true })).toBeNull();
  });

  it("a page of ours with a path of its own, or an unknown host, is refused", () => {
    expect(tab("chipper://home/css/home.css")).toBeNull();
    expect(tab("chipper://suggest/")).toBeNull();
    expect(tab("chipper://other/")).toBeNull();
  });

  it("an unparsable URL is refused", () => {
    expect(tab("")).toBeNull();
    expect(tab("not a url")).toBeNull();
  });

  it("the toolbar view is trusted only on the toolbar document, not on another file of ui/", () => {
    expect(classifySender({ isToolbar: true, isPanel: false, frameUrl: "chipper://ui/history.html", isMainFrame: true })).toBeNull();
    expect(classifySender({ isToolbar: true, isPanel: false, frameUrl: "chipper://ui/js/app.js", isMainFrame: true })).toBeNull();
  });
});

describe("the agent panel and the settings page", () => {
  const panel = (frameUrl: string, isMainFrame = true) => classifySender({ isToolbar: false, isPanel: true, frameUrl, isMainFrame });

  it("only the panel view is the agent panel", () => {
    expect(panel("chipper://agent/")).toBe("agent-panel");
    expect(tab("chipper://agent/")).toBeNull();
    expect(classifySender({ isToolbar: true, isPanel: false, frameUrl: "chipper://agent/", isMainFrame: true })).toBeNull();
  });

  it("the panel view speaks for nothing else", () => {
    expect(panel("chipper://settings/")).toBeNull();
    expect(panel("chipper://agent/", false)).toBeNull();
    expect(panel("chipper://agent/js/agent.js")).toBeNull();
    expect(panel("https://agent/")).toBeNull();
  });

  it("the library is its own sender, in a tab only", () => {
    expect(tab("chipper://library/")).toBe("library-page");
    expect(tab("chipper://library/", false)).toBeNull();
    expect(tab("chipper://library/js/library.js")).toBeNull();
    expect(panel("chipper://library/")).toBeNull();
    expect(tab("https://library/")).toBeNull();
  });

  it("settings in a tab is the settings page", () => {
    expect(tab("chipper://settings/")).toBe("settings-page");
  });
});

describe("the suggestion list's view", () => {
  const list = (frameUrl: string, isMainFrame = true) => classifySender({ isToolbar: false, isPanel: false, isSuggest: true, frameUrl, isMainFrame });

  it("is the only place the list page speaks from", () => {
    expect(list("chipper://suggest/")).toBe("suggest-page");
    expect(list("chipper://suggest/", false)).toBeNull();
    expect(list("chipper://home/")).toBeNull();
    expect(list("https://suggest/")).toBeNull();
    expect(tab("chipper://suggest/")).toBeNull();
  });
});
