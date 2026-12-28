import { describe, expect, it } from "vitest";
import { browserUserAgent, OPEN_AGENT_ARGUMENT, openAgentArgument, wantsOpenAgent } from "./user-agent";

const ELECTRON =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ChipperBrowser/0.1.0 Chrome/156.0.8078.159 Electron/45.8.2 Safari/537.36";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";

describe("browserUserAgent", () => {
  it("is exactly what Chrome sends", () => {
    expect(browserUserAgent(ELECTRON)).toBe(CHROME);
  });

  it("removes the Electron token and the app's own token", () => {
    const result = browserUserAgent(ELECTRON);
    expect(result).not.toContain("Electron");
    expect(result).not.toContain("ChipperBrowser");
  });

  it("removes the app token however the app name is spelled (a real run showed chipper-browser)", () => {
    for (const token of ["chipper-browser/0.1.0", "ChipperBrowser/0.1.0", "Chipper-Browser/0.1.0"]) {
      const input = ELECTRON.replace("ChipperBrowser/0.1.0", token);
      expect(browserUserAgent(input)).toBe(CHROME);
    }
  });

  it("keeps the Chrome major version so feature checks still work", () => {
    expect(browserUserAgent(ELECTRON)).toContain("Chrome/156.");
  });

  it("leaves a user agent that is already Chrome's unchanged", () => {
    expect(browserUserAgent(CHROME)).toBe(CHROME);
  });

  it("leaves a string without a Chrome token alone instead of throwing", () => {
    expect(browserUserAgent("curl/8.0")).toBe("curl/8.0");
  });
});

describe("wantsOpenAgent", () => {
  it.each(["https://accounts.google.com/v3/signin/identifier?x=1", "https://ACCOUNTS.google.com/", "https://accounts.youtube.com/accounts/CheckConnection"])("is true for %s", (url) => {
    expect(wantsOpenAgent(url)).toBe(true);
  });

  it.each([
    "https://www.google.com/",
    "https://mail.google.com/",
    "https://x.accounts.google.com/",
    "https://accounts.google.com.evil.example/",
    "https://evil.example/?u=https://accounts.google.com/",
    "https://accounts.google.com@evil.example/",
    "http://accounts.google.com/",
    "about:blank",
    "",
  ])("is false for %j", (url) => {
    expect(wantsOpenAgent(url)).toBe(false);
  });

  it("gives the preload the hosts and the user agent, whatever characters it has", () => {
    const argument = openAgentArgument(ELECTRON);
    expect(argument).not.toMatch(/\s/u);
    expect(JSON.parse(decodeURIComponent(argument.slice(OPEN_AGENT_ARGUMENT.length)))).toEqual({ hosts: ["accounts.google.com", "accounts.youtube.com"], userAgent: ELECTRON });
  });
});
