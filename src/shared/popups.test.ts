import { describe, expect, it } from "vitest";
import { PatternIndex } from "./blocklist";
import { closeOnBlockedNavigation, decideOpen, tabToActivateAfterClose } from "./popups";

const index = PatternIndex.build(["ads.example"]);
const patterns = (url: URL): boolean => index.isBlocked(url);

describe("decideOpen", () => {
  it("an http(s) target that is not listed opens a tab", () => {
    expect(decideOpen("https://fine.example/page", patterns)).toBe("open-tab");
    expect(decideOpen("http://fine.example", patterns)).toBe("open-tab");
  });

  it("a listed target is denied", () => {
    expect(decideOpen("https://ads.example/x", patterns)).toBe("deny");
    expect(decideOpen("https://cdn.ads.example/x", patterns)).toBe("deny");
  });

  it.each(["", "about:blank", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "chrome://flags", "/relative"])(
    "the non-web or blank target %j is denied",
    (url) => {
      expect(decideOpen(url, patterns)).toBe("deny");
    },
  );
});

describe("closeOnBlockedNavigation", () => {
  it.each([
    [{ loaded: false, untouchedPopup: false }, true],
    [{ loaded: false, untouchedPopup: true }, true],
    [{ loaded: true, untouchedPopup: true }, true],
    [{ loaded: true, untouchedPopup: false }, false],
  ])("%j -> %s", (facts, closes) => {
    expect(closeOnBlockedNavigation(facts)).toBe(closes);
  });
});

describe("tabToActivateAfterClose", () => {
  it("the opener takes the focus back when the foreground tab closes and it still exists", () => {
    expect(tabToActivateAfterClose({ closedWasActive: true, opener: 3, openerExists: true })).toBe(3);
  });

  it("a background tab closing never changes the active tab", () => {
    expect(tabToActivateAfterClose({ closedWasActive: false, opener: 3, openerExists: true })).toBeNull();
  });

  it("a vanished or absent opener keeps the default neighbour", () => {
    expect(tabToActivateAfterClose({ closedWasActive: true, opener: 3, openerExists: false })).toBeNull();
    expect(tabToActivateAfterClose({ closedWasActive: true, opener: null, openerExists: false })).toBeNull();
  });
});
