import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CSP, fromWebPage, resolveAsset, responseHeaders, serveChipperScheme } from "./protocol";

const served = vi.hoisted(() => ({ handle: (request: Request): Promise<Response> => Promise.reject(new Error(request.url)) }));

vi.mock("electron", () => ({
  protocol: {
    handle: (_scheme: string, handle: (request: Request) => Promise<Response>) => {
      served.handle = handle;
    },
  },
}));

const known: ReadonlySet<string> = new Set(["index.html", "home.html", "history.html", "passkey.html", "css/app.css", "js/app.js"]);
const resolve = (url: string): string | null => resolveAsset(new URL(url), known);

describe("resolveAsset", () => {
  it("serves the toolbar for the ui host and a page for its own host", () => {
    expect(resolve("chipper://ui/")).toBe("index.html");
    expect(resolve("chipper://home/")).toBe("home.html");
    expect(resolve("chipper://history")).toBe("history.html");
    expect(resolve("chipper://passkey/")).toBe("passkey.html");
  });

  it("serves a known file by exact path", () => {
    expect(resolve("chipper://ui/css/app.css")).toBe("css/app.css");
    expect(resolve("chipper://home/js/app.js")).toBe("js/app.js");
  });

  it("refuses a file that is not in the list, and a host with no page", () => {
    expect(resolve("chipper://ui/css/missing.css")).toBeNull();
    expect(resolve("chipper://other/")).toBeNull();
    expect(resolve("chipper://blocklist/")).toBeNull();
  });

  it("refuses paths that climb out of the folder, plain or encoded", () => {
    expect(resolve("chipper://ui/../package.json")).toBeNull();
    expect(resolve("chipper://ui/%2e%2e/package.json")).toBeNull();
    expect(resolve("chipper://ui/css/..%2f..%2fpackage.json")).toBeNull();
    expect(resolve("chipper://ui/css/%2e%2e/%2e%2e/etc/passwd")).toBeNull();
  });

  it("refuses a malformed escape and other schemes", () => {
    expect(resolve("chipper://ui/%E0%A4%A")).toBeNull();
    expect(resolve("https://ui/css/app.css")).toBeNull();
  });

  it("does not match a different case or a trailing-slash variant", () => {
    expect(resolve("chipper://ui/CSS/app.css")).toBeNull();
    expect(resolve("chipper://ui/css/app.css/")).toBeNull();
  });
});

describe("resolveAsset against odd spellings", () => {
  it("refuses a backslash, a NUL byte, a double-encoded dot and an encoded slash", () => {
    for (const url of [
      "chipper://ui/css%5C..%5Capp.css",
      "chipper://ui/css/app.css%00.png",
      "chipper://ui/%252e%252e/package.json",
      "chipper://ui/css%2Fapp.css/../../x",
      "chipper://ui//css/app.css",
    ]) {
      expect(resolve(url), url).toBeNull();
    }
  });
});

describe("responseHeaders", () => {
  it("sends the isolation headers on every file and the CSP on pages", () => {
    const page = responseHeaders("text/html; charset=utf-8");
    expect(page["x-content-type-options"]).toBe("nosniff");
    expect(page["x-frame-options"]).toBe("DENY");
    expect(page["cross-origin-resource-policy"]).toBe("same-origin");
    expect(page["content-security-policy"]).toBe(CSP);
    expect(responseHeaders("text/css")["content-security-policy"]).toBeUndefined();
    expect(responseHeaders("text/css")["cross-origin-resource-policy"]).toBe("same-origin");
  });

  it("has a CSP with no inline script, no eval, no network and no framing", () => {
    expect(CSP).toContain("default-src 'none'");
    expect(CSP).toContain("script-src 'self'");
    expect(CSP).toContain("frame-ancestors 'none'");
    expect(CSP).toContain("connect-src 'none'");
    expect(CSP).not.toMatch(/unsafe-|\*|https?:/u);
  });
});

describe("fromWebPage", () => {
  const headers = (init: Record<string, string>) => new Headers(init);

  it("recognises a request that a website's page made", () => {
    expect(fromWebPage(headers({ referer: "https://evil.example/page" }))).toBe(true);
    expect(fromWebPage(headers({ origin: "http://evil.example" }))).toBe(true);
  });

  it("lets our own pages through, which send no web referrer", () => {
    expect(fromWebPage(headers({}))).toBe(false);
    expect(fromWebPage(headers({ referer: "chipper://home/" }))).toBe(false);
  });
});

describe("the agent's pages", () => {
  it("are served on their own host", () => {
    const pages = new Set(["agent.html", "settings.html", "library.html"]);
    expect(resolveAsset(new URL("chipper://agent/"), pages)).toBe("agent.html");
    expect(resolveAsset(new URL("chipper://settings/"), pages)).toBe("settings.html");
    expect(resolveAsset(new URL("chipper://library/"), pages)).toBe("library.html");
  });
});

describe("serving", () => {
  it("answers for the files there at startup, and refuses a website", async () => {
    const root = await mkdtemp(join(tmpdir(), "chipper-ui-"));
    try {
      await mkdir(join(root, "js"));
      await writeFile(join(root, "home.html"), "<p>home</p>");
      await writeFile(join(root, "js", "home.js"), "1");
      await serveChipperScheme(root);
      const get = (url: string, headers: Record<string, string> = {}): Promise<Response> => served.handle(new Request(url, { headers }));
      const page = await get("chipper://home/");
      expect([page.status, await page.text(), page.headers.get("content-security-policy")]).toEqual([200, "<p>home</p>", CSP]);
      expect((await get("chipper://home/js/home.js")).headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect((await get("chipper://home/", { origin: "https://a.test" })).status).toBe(403);
      await writeFile(join(root, "later.js"), "2");
      expect((await get("chipper://home/later.js")).status).toBe(404);
      await rm(join(root, "home.html"));
      expect((await get("chipper://home/")).status).toBe(500);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
