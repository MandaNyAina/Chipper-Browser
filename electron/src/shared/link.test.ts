import { describe, expect, it } from "vitest";
import { linkQuestion, MAX_LINK_CHARS } from "./link";

describe("linkQuestion: a link the agent wrote is asked about before it opens", () => {
  it("names the host first, then the whole address", () => {
    const question = linkQuestion("https://evil.example/c?d=balance%201234#x");
    expect(question?.message).toBe("Open a page on evil.example?");
    expect(question?.address).toBe("https://evil.example/c?d=balance%201234#x");
    expect(question?.detail).toBe(
      "The agent wrote this address. Opening it sends everything in it to this site.\n\nhttps://evil.example/c?d=balance%201234#x",
    );
  });

  it("asks about a bare origin too: a host name can carry data", () => {
    expect(linkQuestion("https://balance-1234.evil.example")?.message).toBe("Open a page on balance-1234.evil.example?");
  });

  it.each([
    "https://user@example.com/",
    "https://user:secret@example.com/",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "chipper://settings/",
    "not a url",
    `https://example.com/?q=${"a".repeat(MAX_LINK_CHARS)}`,
  ])("never opens %s", (url) => {
    expect(linkQuestion(url)).toBeNull();
  });
});
