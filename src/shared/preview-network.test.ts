import { describe, expect, it } from "vitest";
import { deadProxy, mayLeave, resolverRules } from "./preview-network";

const open = { preview: "http://127.0.0.1:4173", resources: ["https://fonts.gstatic.com", "https://cdn.example:8443"] };
const may = (url: string, resourceType = "xhr", method = "GET"): boolean => mayLeave({ url, method, resourceType }, open);

describe("mayLeave", () => {
  it.each(["mainFrame", "subFrame", "xhr", "image", "ping", "other"])("lets the preview have everything (%s)", (type) => {
    expect(may("http://127.0.0.1:4173/a?b", type, "POST")).toBe(true);
  });

  it("lets a socket to the preview, and what never leaves the page", () => {
    expect(may("ws://127.0.0.1:4173/live", "webSocket")).toBe(true);
    expect(["data:,x", "blob:http://127.0.0.1:4173/x", "about:blank"].every((url) => may(url))).toBe(true);
  });

  it.each([
    "http://127.0.0.1:4174/",
    "http://127.0.0.1/",
    "http://localhost:4173/",
    "http://[::1]:4173/",
    "https://127.0.0.1:4173/",
    "wss://127.0.0.1:4173/",
    "ws://127.0.0.1:4174/",
    "http://user:pass@127.0.0.1:4173/",
    "http://127.0.0.1:4173.evil.example/",
    "http://192.168.1.1/",
    "https://example.com/",
    "http://fonts.gstatic.com/",
    "https://fonts.gstatic.com.evil.example/",
    "file:///etc/passwd",
    "chipper://home/",
    "ftp://127.0.0.1:4173/",
    "not an address",
  ])("keeps %s", (url) => {
    expect(may(url)).toBe(false);
  });

  it("only takes files from the resources: nothing sent, no page", () => {
    expect(may("https://fonts.gstatic.com/a.woff2", "font")).toBe(true);
    expect(may("https://cdn.example:8443/a.js", "script", "HEAD")).toBe(true);
    expect(may("https://fonts.gstatic.com/", "xhr", "POST")).toBe(false);
    expect(may("https://fonts.gstatic.com/", "ping", "POST")).toBe(false);
    expect(["mainFrame", "subFrame", "object"].some((type) => may("https://fonts.gstatic.com/", type))).toBe(false);
    expect(may("wss://fonts.gstatic.com/", "webSocket")).toBe(false);
  });
});

describe("the two other barriers", () => {
  it("resolves no name but those", () => {
    expect(resolverRules(open)).toBe("MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE fonts.gstatic.com , EXCLUDE cdn.example");
  });

  it("sends all the rest to a proxy that is not there, this computer included", () => {
    expect(deadProxy(open)).toEqual({ proxyRules: "http://127.0.0.1:1", proxyBypassRules: "<-loopback>;127.0.0.1:4173;fonts.gstatic.com:443;cdn.example:8443" });
  });
});
