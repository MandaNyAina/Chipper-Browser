/**
 * Turns what the user typed in the address bar into a URL to load.
 *
 * Ported from `chipper-core::address`. Pure: no Electron, no I/O.
 */

const SEARCH_BASE = "https://duckduckgo.com/?q=";

const SCHEME_START = /^[A-Za-z]$/;
const SCHEME_REST = /^[A-Za-z0-9+.-]*$/;
const DIGITS = /^\d+$/;
const WHITESPACE = /\p{White_Space}/u;

/** The default engine's search URL for `query` (percent-encoded). */
export function searchUrl(query: string): string {
  return `${SEARCH_BASE}${encodeURIComponent(query)}`;
}

/** True if `url` is a results page of the default search engine. */
export function isSearchUrl(url: string): boolean {
  return url.startsWith(SEARCH_BASE);
}

/**
 * Resolves address-bar input to a URL string.
 *
 * The input is trimmed, then:
 * - empty -> `about:blank`;
 * - `http://` / `https://` (any case) -> kept, with the scheme lowercased;
 * - `about:blank` (any case) -> `about:blank`; `chipper://...` is kept;
 * - any other scheme (`javascript:`, `file:`, `data:`, `chrome:`, `devtools:`, `ftp:`,
 *   `view-source:`, other `about:` pages, `http:` without `//`...) is never loaded: the whole
 *   input becomes a search query;
 * - `localhost` or an IPv4 address, with optional port/path -> `http://` prefix;
 * - no whitespace and a dot (`example.com`, `example.com:8080/x`) -> `https://` prefix;
 * - anything else -> a search.
 */
export function resolveInput(input: string): string {
  const value = input.trim();
  if (value === "") {
    return "about:blank";
  }

  const split = splitScheme(value);
  if (split !== null) {
    const scheme = split.scheme.toLowerCase();
    const { rest } = split;
    if ((scheme === "http" || scheme === "https" || scheme === "chipper") && rest.startsWith("//")) {
      return `${scheme}:${rest}`;
    }
    if (scheme === "about" && rest.toLowerCase() === "blank") {
      return "about:blank";
    }
    return searchUrl(value);
  }

  const hasSpace = WHITESPACE.test(value);
  if (!hasSpace && isLocalHost(authorityHost(value))) {
    return `http://${value}`;
  }
  if (!hasSpace && value.includes(".")) {
    return `https://${value}`;
  }
  return searchUrl(value);
}

interface SchemeSplit {
  readonly scheme: string;
  readonly rest: string;
}

/**
 * Splits `scheme:rest` when `value` starts with a URL scheme. `host:port` forms (the part
 * after the colon, up to `/?#`, is all digits) are not schemes.
 */
function splitScheme(value: string): SchemeSplit | null {
  const colon = value.indexOf(":");
  if (colon <= 0) {
    return null;
  }
  const scheme = value.slice(0, colon);
  if (!SCHEME_START.test(scheme.charAt(0)) || !SCHEME_REST.test(scheme)) {
    return null;
  }
  const rest = value.slice(colon + 1);
  const port = rest.split(/[/?#]/, 1)[0] ?? "";
  if (port !== "" && DIGITS.test(port)) {
    return null;
  }
  return { scheme, rest };
}

/** The host part of scheme-less input: up to the first `/?#`, minus a `:port` suffix. */
function authorityHost(value: string): string {
  const end = value.search(/[/?#]/);
  const authority = end === -1 ? value : value.slice(0, end);
  const lastColon = authority.lastIndexOf(":");
  if (lastColon !== -1) {
    const port = authority.slice(lastColon + 1);
    if (port !== "" && DIGITS.test(port)) {
      return authority.slice(0, lastColon);
    }
  }
  return authority;
}

function isLocalHost(host: string): boolean {
  return host.toLowerCase() === "localhost" || isIpv4(host);
}

function isIpv4(host: string): boolean {
  const parts = host.split(".");
  return (
    parts.length === 4 &&
    parts.every((part) => part.length >= 1 && part.length <= 3 && DIGITS.test(part) && Number(part) <= 255)
  );
}
