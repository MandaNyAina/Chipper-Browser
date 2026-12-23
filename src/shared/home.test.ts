import { describe, expect, it } from "vitest";
import { HomeError, MAX_ENCODED_QUERY_BYTES, MAX_TEXT_CHARS, parseMode, submissionUrl, validateText } from "./home";

describe("submissionUrl", () => {
  it("ask mode encodes the question exactly", () => {
    expect(submissionUrl("ask", "hello")).toBe("https://claude.ai/new?q=hello");
    expect(submissionUrl("ask", "hello world")).toBe("https://claude.ai/new?q=hello%20world");
    expect(submissionUrl("ask", "café à l'été")).toBe("https://claude.ai/new?q=caf%C3%A9%20%C3%A0%20l'%C3%A9t%C3%A9");
    expect(submissionUrl("ask", "a&b=c")).toBe("https://claude.ai/new?q=a%26b%3Dc");
    expect(submissionUrl("ask", "C# 100%")).toBe("https://claude.ai/new?q=C%23%20100%25");
  });

  it("search mode folds the text onto one line", () => {
    expect(submissionUrl("search", "two\n  lines\there")).toBe("https://duckduckgo.com/?q=two%20lines%20here");
  });

  it("an overlong query is cut to the encoded cap, never mid-character", () => {
    const url = submissionUrl("ask", "é".repeat(MAX_TEXT_CHARS));
    const query = url.slice(url.indexOf("?q=") + 3);
    expect(query.length).toBeLessThanOrEqual(MAX_ENCODED_QUERY_BYTES);
    expect(() => decodeURIComponent(query)).not.toThrow();
  });
});

describe("validateText", () => {
  it("trims and keeps newlines and tabs inside", () => {
    expect(validateText("  a\tb\nc  ")).toBe("a\tb\nc");
  });

  it.each([
    ["", "empty"],
    ["  \n ", "empty"],
    ["x".repeat(MAX_TEXT_CHARS + 1), "too-long"],
    ["a\u0000b", "control-chars"],
    ["a\u001bb", "control-chars"],
  ])("%j is refused as %s", (text, kind) => {
    expect(() => validateText(text)).toThrow(HomeError);
    try {
      validateText(text);
    } catch (error) {
      expect((error as HomeError).kind).toBe(kind);
    }
  });

  it("the cap counts characters, not bytes", () => {
    expect(validateText("é".repeat(MAX_TEXT_CHARS))).toHaveLength(MAX_TEXT_CHARS);
  });
});

describe("parseMode", () => {
  it("only search and ask are modes", () => {
    expect(parseMode("search")).toBe("search");
    expect(parseMode("ask")).toBe("ask");
    expect(parseMode("Search")).toBeNull();
    expect(parseMode("")).toBeNull();
  });
});
