import { describe, expect, it } from "vitest";
import { allowMainFrameNavigation, allowSubframeNavigation } from "./navigation-policy";

const web = "https://site.example/";

describe("allowMainFrameNavigation", () => {
  it("lets a page go to another web page", () => {
    expect(allowMainFrameNavigation("https://other.example/a", web)).toBe(true);
    expect(allowMainFrameNavigation("http://other.example/a", web)).toBe(true);
  });

  it("refuses a page that sends its tab to a scheme that is not a web page", () => {
    for (const target of [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<script>1</script>",
      "blob:https://site.example/1",
      "view-source:https://site.example/",
      "zoommtg://join?x=1",
      "ms-msdt:/id",
      "devtools://devtools/bundled/inspector.html",
      "about:blank",
      "not a url",
    ]) {
      expect(allowMainFrameNavigation(target, web), target).toBe(false);
    }
  });

  it("refuses a website that sends its tab to one of our pages", () => {
    for (const page of ["chipper://history/", "chipper://library/", "chipper://blocklist/", "chipper://home/", "chipper://ui/"]) {
      expect(allowMainFrameNavigation(page, web), page).toBe(false);
    }
  });

  it("lets one of our pages go to another page of ours, but never to the toolbar page", () => {
    expect(allowMainFrameNavigation("chipper://history/", "chipper://home/")).toBe(true);
    expect(allowMainFrameNavigation("chipper://ui/", "chipper://home/")).toBe(false);
    expect(allowMainFrameNavigation("chipper://suggest/", "chipper://home/")).toBe(false);
  });
});

describe("allowSubframeNavigation", () => {
  it("keeps the documents players and ad frames use", () => {
    for (const target of ["https://cdn.example/p.html", "about:blank", "about:srcdoc", "data:text/html,x", "blob:https://a.example/1"]) {
      expect(allowSubframeNavigation(target), target).toBe(true);
    }
  });

  it("refuses our scheme, local files and external protocol handlers in a frame", () => {
    for (const target of ["chipper://history/", "file:///etc/passwd", "zoommtg://x", "itms-services://?x", "bad url"]) {
      expect(allowSubframeNavigation(target), target).toBe(false);
    }
  });
});
