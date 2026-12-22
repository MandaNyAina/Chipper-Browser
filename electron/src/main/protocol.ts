/**
 * The `chipper://` scheme: our own pages (toolbar, home, history, blocklist) and their assets,
 * served from the packaged `ui/` folder.
 *
 * Ported from `chipper-app::scheme`. Only files that exist under `ui/` at startup are served
 * (exact-match lookup: no path built from the request ever reaches the disk), with a strict
 * Content-Security-Policy on the pages.
 */

import { readFile, readdir } from "node:fs/promises";
import { extname, join, posix } from "node:path";
import { protocol } from "electron";

/** The hosts that map to a page of their own (`chipper://home` -> `home.html`). */
const PAGE_HOSTS: ReadonlySet<string> = new Set(["home", "history", "blocklist", "suggest"]);

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
};

/** No inline script, no network, no framing: our pages only load their own files. */
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * Declares the scheme. Must run before the `ready` event, once.
 */
export function registerChipperScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: "chipper", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

/** Every file under `root`, as `/`-separated paths relative to it. */
async function listFiles(root: string, relative = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
    const path = posix.join(relative, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, path)));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

/** Which file of `ui/` a `chipper://` URL names, or `null`. Pure, so it is unit tested. */
export function resolveAsset(url: URL, known: ReadonlySet<string>): string | null {
  if (url.protocol !== "chipper:") {
    return null;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (pathname === "" || pathname === "/") {
    if (url.hostname === "ui") {
      return known.has("index.html") ? "index.html" : null;
    }
    const page = `${url.hostname}.html`;
    return PAGE_HOSTS.has(url.hostname) && known.has(page) ? page : null;
  }
  const file = pathname.slice(1);
  return known.has(file) ? file : null;
}

/** Starts serving `chipper://` from `uiRoot`. Call after `app.whenReady()`. */
export async function serveChipperScheme(uiRoot: string): Promise<void> {
  const known: ReadonlySet<string> = new Set(await listFiles(uiRoot));
  protocol.handle("chipper", async (request) => {
    const file = resolveAsset(new URL(request.url), known);
    if (file === null) {
      return new Response("Not found", { status: 404 });
    }
    const type = MIME[extname(file)] ?? "application/octet-stream";
    const headers: Record<string, string> = {
      "content-type": type,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    };
    if (type.startsWith("text/html")) {
      headers["content-security-policy"] = CSP;
    }
    try {
      return new Response(new Uint8Array(await readFile(join(uiRoot, file))), { headers });
    } catch {
      // The file was listed at startup but cannot be read now. The answer names no path.
      return new Response("Unavailable", { status: 500 });
    }
  });
}
