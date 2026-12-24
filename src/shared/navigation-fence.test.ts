import { describe, expect, it } from "vitest";
import { type NavigationAttempt, NavigationFence } from "./navigation-fence";

const BANK = "https://bank.test";
const EVIL = "https://evil.test";

const main = (url: string, more: Partial<NavigationAttempt> = {}): NavigationAttempt => ({ url, method: "GET", isMainFrame: true, redirectedFrom: null, ...more });

function armed(taint: readonly string[] = [BANK], allowed: readonly string[] = []): NavigationFence {
  const fence = new NavigationFence();
  fence.arm(taint, allowed);
  return fence;
}

describe("NavigationFence", () => {
  it("lets everything through before an account was read", () => {
    expect(new NavigationFence().passes(main(`${EVIL}/?d=1`))).toBe(true);
    expect(armed([]).passes(main(`${EVIL}/?d=1`))).toBe(true);
  });

  it("stops the tab on its way from a read account to another site, and remembers where to", () => {
    const fence = armed();
    expect(fence.passes(main(`${EVIL}/?d=1`, { redirectedFrom: `${BANK}/out` }))).toBe(false);
    expect(fence.takeStopped()).toEqual({ url: `${EVIL}/?d=1`, method: "GET" });
    expect(fence.takeStopped()).toBeNull();
  });

  it("stops a navigation that is no redirect too: meta refresh, script, form", () => {
    expect(armed().passes(main(`${EVIL}/`, { method: "POST" }))).toBe(false);
  });

  it("sees what is read after it was armed", () => {
    const taint: string[] = [];
    const fence = armed(taint);
    taint.push(BANK);
    expect(fence.passes(main(`${EVIL}/`))).toBe(false);
  });

  it("lets through the read accounts, and what the action under way was allowed to reach", () => {
    const fence = armed([BANK, "https://admin.test"], [EVIL]);
    for (const url of [`${BANK}/a`, "https://admin.test/b", `${EVIL}/c`]) {
      expect(fence.passes(main(url))).toBe(true);
    }
    expect(fence.passes(main("https://third.test/"))).toBe(false);
  });

  it("takes back what the action before was allowed", () => {
    const fence = armed([BANK], [EVIL]);
    fence.arm([BANK], []);
    expect(fence.passes(main(`${EVIL}/`))).toBe(false);
  });

  it("tells a site from another by scheme, host and port", () => {
    for (const url of ["http://bank.test/", "https://bank.test:8443/", "https://www.bank.test/", "https://bank.test.evil.test/"]) {
      expect(armed().passes(main(url))).toBe(false);
    }
  });

  it("leaves a frame load alone, but not a redirect that takes a frame off a read account", () => {
    const frame = { isMainFrame: false };
    expect(armed().passes(main(`${EVIL}/ad`, frame))).toBe(true);
    expect(armed().passes(main(`${EVIL}/?d=1`, { ...frame, redirectedFrom: `${BANK}/out` }))).toBe(false);
    expect(armed().passes(main(`${EVIL}/b`, { ...frame, redirectedFrom: "https://ads.test/a" }))).toBe(true);
  });

  it("refuses what it cannot read", () => {
    expect(armed().passes(main("not an address"))).toBe(false);
  });

  it("is lifted while the user has the tab, until the agent acts again", () => {
    const fence = armed();
    fence.lift();
    expect(fence.passes(main(`${EVIL}/`))).toBe(true);
    fence.arm([BANK], []);
    expect(fence.passes(main(`${EVIL}/`))).toBe(false);
  });

  it("goes up again when the agent only looks, with what it had allowed", () => {
    const fence = armed([BANK], [EVIL]);
    fence.lift();
    fence.raise();
    expect(fence.passes(main(`${EVIL}/`))).toBe(true);
    expect(fence.passes(main("https://third.test/"))).toBe(false);
  });
});

describe("a redirect after the user said yes", () => {
  const SHOP = "https://shop.com";
  const yes = (): NavigationFence => {
    const fence = new NavigationFence();
    fence.arm([BANK], [SHOP], [SHOP]);
    return fence;
  };
  const hop = (to: string, from = `${SHOP}/a`): NavigationAttempt => main(to, { redirectedFrom: from });

  it("goes on within the same registered domain, hop after hop", () => {
    expect(yes().passes(hop("https://www.shop.com/a"))).toBe(true);
    expect(yes().passes(hop("https://login.shop.com/b", "https://www.shop.com/a"))).toBe(true);
  });

  it.each([
    ["another domain", "https://shop.com.evil.com/", `${SHOP}/a`],
    ["without encryption", "http://www.shop.com/", `${SHOP}/a`],
    ["from a site that was not approved", "https://www.shop.com/", `${BANK}/out`],
  ])("is stopped for %s", (_what, to, from) => {
    expect(yes().passes(hop(to, from))).toBe(false);
  });

  it("is stopped when it is no redirect, when nobody said yes, and for hosts that are each somebody's own", () => {
    expect(yes().passes(main("https://www.shop.com/a"))).toBe(false);
    expect(armed([BANK], [SHOP]).passes(hop("https://www.shop.com/a"))).toBe(false);
    const hosted = new NavigationFence();
    hosted.arm([BANK], ["https://a.github.io"], ["https://a.github.io"]);
    expect(hosted.passes(main("https://b.github.io/", { redirectedFrom: "https://a.github.io/" }))).toBe(false);
  });
});
