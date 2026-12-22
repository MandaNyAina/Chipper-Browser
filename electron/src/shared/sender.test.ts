import { describe, expect, it } from "vitest";
import { classifySender } from "./sender";

const tab = (frameUrl: string, isMainFrame = true): ReturnType<typeof classifySender> =>
  classifySender({ isToolbar: false, frameUrl, isMainFrame });

describe("classifySender", () => {
  it("the toolbar view's own page is the toolbar", () => {
    expect(classifySender({ isToolbar: true, frameUrl: "chipper://ui/index.html", isMainFrame: true })).toBe("toolbar");
    expect(classifySender({ isToolbar: true, frameUrl: "chipper://ui/", isMainFrame: true })).toBe("toolbar");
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
    expect(classifySender({ isToolbar: true, frameUrl: "chipper://ui/", isMainFrame: false })).toBeNull();
  });

  it("the toolbar page loaded in a tab is refused, and so is a tab page in the toolbar", () => {
    expect(tab("chipper://ui/index.html")).toBeNull();
    expect(classifySender({ isToolbar: true, frameUrl: "chipper://home/", isMainFrame: true })).toBeNull();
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
    expect(classifySender({ isToolbar: true, frameUrl: "chipper://ui/history.html", isMainFrame: true })).toBeNull();
    expect(classifySender({ isToolbar: true, frameUrl: "chipper://ui/js/app.js", isMainFrame: true })).toBeNull();
  });
});
