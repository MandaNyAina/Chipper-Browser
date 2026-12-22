import { describe, expect, it } from "vitest";
import { isSearchUrl, resolveInput, searchUrl } from "./address";

describe("resolveInput", () => {
  it("an empty or blank input is about:blank", () => {
    expect(resolveInput("")).toBe("about:blank");
    expect(resolveInput("   ")).toBe("about:blank");
  });

  it("an http(s) URL is kept with its scheme lowercased", () => {
    expect(resolveInput("HTTPS://Example.com/A")).toBe("https://Example.com/A");
    expect(resolveInput("http://a.b")).toBe("http://a.b");
  });

  it("chipper:// pages and about:blank are kept", () => {
    expect(resolveInput("chipper://history")).toBe("chipper://history");
    expect(resolveInput("ABOUT:blank")).toBe("about:blank");
  });

  it.each([
    "javascript:alert(1)",
    "file:///etc/passwd",
    "data:text/html,hi",
    "chrome://settings",
    "devtools://devtools/x",
    "ftp://host/file",
    "view-source:https://a.com",
    "about:config",
    "http:example.com",
  ])("the dangerous scheme in %s becomes a search, never a navigation", (input) => {
    expect(resolveInput(input)).toBe(searchUrl(input));
  });

  it("localhost and IPv4 addresses get http://, with port and path", () => {
    expect(resolveInput("localhost")).toBe("http://localhost");
    expect(resolveInput("localhost:8765/p.html")).toBe("http://localhost:8765/p.html");
    expect(resolveInput("192.168.1.10:3000")).toBe("http://192.168.1.10:3000");
  });

  it("a dotted word without spaces gets https://", () => {
    expect(resolveInput("example.com")).toBe("https://example.com");
    expect(resolveInput("example.com:8080/x")).toBe("https://example.com:8080/x");
  });

  it("an out-of-range IPv4 is not a local address", () => {
    expect(resolveInput("256.1.1.1")).toBe("https://256.1.1.1");
  });

  it("anything else is a search, percent-encoded", () => {
    expect(resolveInput("hello world")).toBe("https://duckduckgo.com/?q=hello%20world");
    expect(resolveInput("a.b c")).toBe("https://duckduckgo.com/?q=a.b%20c");
    expect(resolveInput("cafe")).toBe("https://duckduckgo.com/?q=cafe");
  });
});

describe("search helpers", () => {
  it("searchUrl encodes like encodeURIComponent", () => {
    expect(searchUrl("a&b=c é")).toBe("https://duckduckgo.com/?q=a%26b%3Dc%20%C3%A9");
  });

  it("isSearchUrl recognises what searchUrl makes and nothing else", () => {
    expect(isSearchUrl(searchUrl("x"))).toBe(true);
    expect(isSearchUrl("https://example.com/?q=x")).toBe(false);
  });
});
