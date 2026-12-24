import { describe, expect, it } from "vitest";
import { PatternIndex, normalizePattern, normalizeRequestPath } from "./blocklist";

const isBlockedUrl = (url: string, patterns: readonly string[]): boolean =>
  URL.canParse(url) && PatternIndex.build(patterns).isBlocked(new URL(url));

describe("normalizePattern", () => {
  it.each([
    ["https://www.Evil.com/", "evil.com"],
    ["http://user:pw@evil.com:8080/a/b/?q=1#frag", "evil.com/a/b"],
    ["*.evil.com", "evil.com"],
    [".evil.com.", "evil.com"],
    ["www.www.evil.com", "evil.com"],
    ["EVIL.com/Path/", "evil.com/Path"],
    ["wss://evil.com/socket", "evil.com/socket"],
    ["evil.com\\admin", "evil.com/admin"],
  ])("%s is stored as %s", (input, stored) => {
    expect(normalizePattern(input)).toBe(stored);
  });

  it("www.com keeps its only label", () => {
    expect(normalizePattern("www.com")).toBe("www.com");
  });

  it("a host is stored in punycode", () => {
    expect(normalizePattern("bücher.example")).toBe("xn--bcher-kva.example");
  });

  it("an IPv6 literal is stored bracketed", () => {
    expect(normalizePattern("http://[::1]/x")).toBe("[::1]/x");
    expect(normalizePattern("::1")).toBe("[::1]");
  });

  it.each(["", "   ", "ftp://evil.com", "javascript:alert(1)", "evil .com", "evil\u0000.com", "http://", "evil..com"])(
    "%j is refused",
    (input) => {
      expect(normalizePattern(input)).toBeNull();
    },
  );

  it("is idempotent", () => {
    for (const input of ["https://www.Evil.com/A/", "*.x.y.example/p", "[::1]/z"]) {
      const once = normalizePattern(input);
      expect(once).not.toBeNull();
      expect(normalizePattern(once ?? "")).toBe(once);
    }
  });
});

describe("normalizeRequestPath", () => {
  it("decodes unreserved percent escapes in any hex case", () => {
    expect(normalizeRequestPath("/%62locked/%7Euser")).toBe("/blocked/~user");
  });

  it("keeps reserved and invalid escapes as they are", () => {
    expect(normalizeRequestPath("/a%2Fb/%zz/%2")).toBe("/a%2Fb/%zz/%2");
  });

  it("drops ;params from every segment", () => {
    expect(normalizeRequestPath("/blocked;x=1/sub;y")).toBe("/blocked/sub");
  });

  it("folds repeated slashes", () => {
    expect(normalizeRequestPath("/a//b///c")).toBe("/a/b/c");
  });
});

describe("isBlockedUrl", () => {
  const patterns = ["evil.com", "ads.example/track", "[::1]"];

  it("blocks the host and its subdomains, not look-alikes", () => {
    expect(isBlockedUrl("https://evil.com/x", patterns)).toBe(true);
    expect(isBlockedUrl("https://cdn.eu.evil.com/x", patterns)).toBe(true);
    expect(isBlockedUrl("https://www.evil.com/", patterns)).toBe(true);
    expect(isBlockedUrl("https://notevil.com/", patterns)).toBe(false);
    expect(isBlockedUrl("https://evil.com.attacker.org/", patterns)).toBe(false);
  });

  it("a path pattern blocks that path and its children, at a segment boundary", () => {
    expect(isBlockedUrl("https://ads.example/track", patterns)).toBe(true);
    expect(isBlockedUrl("https://ads.example/track/pixel.gif", patterns)).toBe(true);
    expect(isBlockedUrl("https://ads.example/tracking", patterns)).toBe(false);
    expect(isBlockedUrl("https://ads.example/", patterns)).toBe(false);
  });

  it("an encoded, parameterised or doubled-slash path does not slip past a path pattern", () => {
    expect(isBlockedUrl("https://ads.example/%74rack", patterns)).toBe(true);
    expect(isBlockedUrl("https://ads.example/track;jsessionid=1", patterns)).toBe(true);
    expect(isBlockedUrl("https://ads.example//track", patterns)).toBe(true);
  });

  it("WebSocket URLs are matched too", () => {
    expect(isBlockedUrl("wss://evil.com/socket", patterns)).toBe(true);
  });

  it("only web URLs can be blocked", () => {
    expect(isBlockedUrl("about:blank", patterns)).toBe(false);
    expect(isBlockedUrl("data:text/html,evil.com", patterns)).toBe(false);
    expect(isBlockedUrl("not a url", patterns)).toBe(false);
  });

  it("an IPv6 host is matched", () => {
    expect(isBlockedUrl("http://[::1]:8080/x", patterns)).toBe(true);
  });

  it("an empty list blocks nothing", () => {
    expect(isBlockedUrl("https://evil.com/", [])).toBe(false);
  });

  it("a host of thousands of labels does not stall the lookup", () => {
    const host = `${"a.".repeat(5000)}example.org`;
    const started = performance.now();
    expect(isBlockedUrl(`https://${host}/`, patterns)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("an index of 200 000 hosts builds without overflowing the stack", () => {
    const many = Array.from({ length: 200_000 }, (_, i) => `host${String(i)}.example`);
    const index = PatternIndex.build(many);
    expect(index.isBlocked(new URL("https://host199999.example/"))).toBe(true);
    expect(index.isBlocked(new URL("https://other.example/"))).toBe(false);
  });
});
