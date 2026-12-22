import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { guardContents } from "./web-contents-policy";

class FakeContents extends EventEmitter {
  denyOpen = false;
  constructor(
    readonly id: number,
    private url: string,
  ) {
    super();
  }
  getURL(): string {
    return this.url;
  }
  setWindowOpenHandler(handler: () => { action: "deny" }): void {
    handler();
    this.denyOpen = true;
  }
  /** Fires a navigation event and tells whether it was cancelled. */
  navigate(name: string, url: string, isMainFrame = true): boolean {
    let prevented = false;
    this.emit(name, {
      url,
      isMainFrame,
      preventDefault: () => {
        prevented = true;
      },
    });
    return prevented;
  }
}

const setup = (url: string, toolbarId = 1, id = 2): FakeContents => {
  const contents = new FakeContents(id, url);
  guardContents(contents, (candidate) => candidate === toolbarId);
  return contents;
};

describe("guardContents", () => {
  it("refuses a <webview> in every view", () => {
    const contents = setup("https://site.example/");
    let prevented = false;
    contents.emit("will-attach-webview", {
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(prevented).toBe(true);
  });

  it("opens no window by default, so a view nobody configured cannot open one", () => {
    expect(setup("https://site.example/").denyOpen).toBe(true);
  });

  it("cancels a page's own navigation to a file, an external protocol or one of our pages", () => {
    const tab = setup("https://site.example/");
    for (const event of ["will-navigate", "will-redirect", "will-frame-navigate"]) {
      for (const url of ["file:///etc/passwd", "zoommtg://x", "chipper://history/", "javascript:1", "view-source:https://a/"]) {
        expect(tab.navigate(event, url), `${event} ${url}`).toBe(true);
      }
    }
  });

  it("lets a page go to another web page", () => {
    expect(setup("https://site.example/").navigate("will-navigate", "https://other.example/")).toBe(false);
  });

  it("cancels a subframe navigation to an external protocol but not to a data document", () => {
    const tab = setup("https://site.example/");
    expect(tab.navigate("will-frame-navigate", "itms-services://?x", false)).toBe(true);
    expect(tab.navigate("will-frame-navigate", "data:text/html,x", false)).toBe(false);
  });

  it("never lets the toolbar navigate by itself, not even to a web page", () => {
    const toolbar = setup("chipper://ui/", 2, 2);
    expect(toolbar.navigate("will-navigate", "https://site.example/")).toBe(true);
    expect(toolbar.navigate("will-redirect", "chipper://home/")).toBe(true);
    expect(toolbar.navigate("will-frame-navigate", "about:blank", false)).toBe(true);
  });
});
