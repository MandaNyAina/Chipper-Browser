/**
 * Host/URL blocklist patterns: how a pasted URL becomes a stored pattern, and how a request
 * is matched against a list of patterns.
 *
 * Ported from `chipper-core::blocklist`. Pure: no Electron, no file access (the file-backed
 * store lives in `main/stores`).
 *
 * A pattern is `host` or `host/path`. It matches the host itself or any subdomain
 * (`notevil.com` does not match `evil.com`); a pattern with a path also needs the request path
 * to equal it or continue it at a segment boundary.
 */

const WEB_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "ws", "wss"]);

const WHITESPACE_OR_CONTROL = /[\p{White_Space}\p{Cc}]/u;
const SCHEME_NAME = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const HOST_LABEL_CHARS = /^[a-z0-9_-]+$/;

/** Strips leading `www.` labels, never down to a single label (`www.com` stays). */
function stripWww(host: string): string {
  let current = host;
  while (current.startsWith("www.")) {
    const rest = current.slice(4);
    if (!rest.includes(".")) {
      break;
    }
    current = rest;
  }
  return current;
}

function trimTrailingChar(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text.charAt(end - 1) === char) {
    end -= 1;
  }
  return text.slice(0, end);
}

function isValidHost(host: string): boolean {
  if (host.startsWith("[")) {
    return host.endsWith("]");
  }
  return host !== "" && host.split(".").every((label) => HOST_LABEL_CHARS.test(label));
}

/**
 * Turns a pasted URL or bare pattern into the stored form `host` or `host/path`.
 *
 * Only http/https/ws/wss schemes are accepted (and stripped). Userinfo, port, query,
 * fragment, a leading `*.`/`.`, leading `www.` labels, a trailing dot and trailing slashes are
 * removed; the host is canonical (lowercase, punycode, `[::1]` for IPv6) and the path keeps
 * its case. Returns `null` for anything unusable, including whitespace or control
 * characters. Idempotent.
 */
export function normalizePattern(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed === "" || WHITESPACE_OR_CONTROL.test(trimmed)) {
    return null;
  }
  let value = trimmed.replaceAll("\\", "/");

  const schemeEnd = value.indexOf("://");
  if (schemeEnd !== -1) {
    const scheme = value.slice(0, schemeEnd);
    if (SCHEME_NAME.test(scheme)) {
      if (!WEB_SCHEMES.has(scheme.toLowerCase())) {
        return null;
      }
      value = value.slice(schemeEnd + 3);
    }
  }
  if (value.startsWith("//")) {
    value = value.slice(2);
  }

  const cut = value.search(/[/?#]/);
  const authorityEnd = cut === -1 ? value.length : cut;
  let authority = value.slice(0, authorityEnd);
  const rest = value.slice(authorityEnd);

  const at = authority.lastIndexOf("@");
  if (at !== -1) {
    authority = authority.slice(at + 1);
  }
  for (;;) {
    if (authority.startsWith("*.")) {
      authority = authority.slice(2);
    } else if (authority.startsWith(".")) {
      authority = authority.slice(1);
    } else {
      break;
    }
  }
  if (authority === "") {
    return null;
  }
  if (!authority.startsWith("[") && authority.split(":").length - 1 > 1) {
    authority = `[${authority}]`;
  }

  let hostname: string;
  try {
    hostname = new URL(`http://${authority}`).hostname;
  } catch {
    return null;
  }
  const host = stripWww(trimTrailingChar(hostname, "."));
  if (!isValidHost(host)) {
    return null;
  }

  let path = "";
  if (rest.startsWith("/")) {
    const queryAt = rest.search(/[?#]/);
    path = trimTrailingChar(queryAt === -1 ? rest : rest.slice(0, queryAt), "/");
  }
  return `${host}${path}`;
}

/**
 * Canonical form of a URL path for pattern matching: percent-encoded *unreserved* characters
 * (`A-Z a-z 0-9 - . _ ~`, hex in any case) are decoded, and `;params` are removed from every
 * segment. Reserved or other escapes (`%2F`, `%20`, ...) and invalid escapes are kept as they
 * are. Servers treat `/%62locked` and `/blocked;x` as `/blocked`, so a path pattern must too.
 * Repeated slashes are folded into one (`evil.com//admin` must not slip past `evil.com/admin`).
 */
export function normalizeRequestPath(path: string): string {
  let decoded = "";
  for (let i = 0; i < path.length; i += 1) {
    const hex = path.slice(i + 1, i + 3);
    if (path.charAt(i) === "%" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      const char = String.fromCharCode(Number.parseInt(hex, 16));
      if (/^[A-Za-z0-9\-._~]$/.test(char)) {
        decoded += char;
        i += 2;
        continue;
      }
    }
    decoded += path.charAt(i);
  }
  const withoutParams = decoded
    .split("/")
    .map((segment) => segment.split(";", 1)[0] ?? "")
    .join("/");
  return withoutParams.replace(/\/{2,}/g, "/");
}

function normalizeRequestHost(host: string): string {
  return stripWww(trimTrailingChar(host.toLowerCase(), "."));
}

interface HostRules {
  /** A pattern without a path (or with a path that normalizes to `/`) blocks every path. */
  anyPath: boolean;
  /** Normalized path prefixes (no trailing `/`, never empty). */
  readonly prefixes: string[];
}

/**
 * Precompiled form of a pattern list: host -> path rules. A lookup walks the label suffixes of
 * the request host, so its cost depends on the host length, not on the number of patterns.
 */
export class PatternIndex {
  /**
   * Longest indexed host: a longer suffix of the request host cannot match, so it is never
   * hashed (a hostile page can request a host of thousands of labels).
   */
  private readonly maxHostLength: number;

  private constructor(private readonly hosts: ReadonlyMap<string, HostRules>) {
    // A loop, not `Math.max(...keys)`: spreading a list of 100k+ hosts overflows the stack.
    let longest = 0;
    for (const host of hosts.keys()) {
      longest = Math.max(longest, host.length);
    }
    this.maxHostLength = longest;
  }

  /** Builds the index from patterns as stored by {@link normalizePattern}. */
  static build(patterns: readonly string[]): PatternIndex {
    const hosts = new Map<string, HostRules>();
    for (const raw of patterns) {
      const pattern = raw.trim();
      const slash = pattern.indexOf("/");
      const patternHost = normalizeRequestHost(slash === -1 ? pattern : pattern.slice(0, slash));
      const patternPath = slash === -1 ? "" : trimTrailingChar(pattern.slice(slash), "/");
      if (patternHost === "") {
        continue;
      }
      let rules = hosts.get(patternHost);
      if (rules === undefined) {
        rules = { anyPath: false, prefixes: [] };
        hosts.set(patternHost, rules);
      }
      if (rules.anyPath) {
        continue;
      }
      const normalizedPath = trimTrailingChar(normalizeRequestPath(patternPath), "/");
      if (patternPath === "" || normalizedPath === "") {
        rules.anyPath = true;
      } else if (!rules.prefixes.includes(normalizedPath)) {
        rules.prefixes.push(normalizedPath);
      }
    }
    return new PatternIndex(hosts);
  }

  /** Whether `url` is blocked. Only http, https, ws and wss URLs can be blocked. */
  isBlocked(url: URL): boolean {
    const scheme = url.protocol.slice(0, -1);
    if (this.hosts.size === 0 || !WEB_SCHEMES.has(scheme) || url.hostname === "") {
      return false;
    }
    const host = normalizeRequestHost(url.hostname);
    let requestPath: string | undefined;
    const minStart = Math.max(0, host.length - this.maxHostLength);

    // Every suffix that starts at the beginning or right after a '.': `host == pattern`, or
    // `host` ends with `.pattern`.
    const starts = [0];
    for (let i = host.indexOf("."); i !== -1; i = host.indexOf(".", i + 1)) {
      starts.push(i + 1);
    }
    for (const start of starts) {
      if (start < minStart) {
        continue;
      }
      const rules = this.hosts.get(host.slice(start));
      if (rules === undefined) {
        continue;
      }
      if (rules.anyPath) {
        return true;
      }
      requestPath ??= normalizeRequestPath(url.pathname);
      const path = requestPath;
      if (
        rules.prefixes.some((prefix) => {
          return path.startsWith(prefix) && (path.length === prefix.length || path.charAt(prefix.length) === "/");
        })
      ) {
        return true;
      }
    }
    return false;
  }
}

/**
 * Whether `url` is blocked by any of `patterns`. Builds an index on every call: hot paths
 * should build a {@link PatternIndex} once and reuse it. Never throws.
 */
export function isBlockedUrl(url: string, patterns: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return PatternIndex.build(patterns).isBlocked(parsed);
}
