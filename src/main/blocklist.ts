import * as fs from 'fs';
import * as path from 'path';
import { writeFileAtomicSync } from './fsutil';

const WEB_SCHEMES = new Set(['http', 'https', 'ws', 'wss']);
const HOST_RE = /^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/;

/** Strips leading `www.` labels, but never down to a single label (`www.com` stays). */
function stripWww(host: string): string {
  let h = host;
  while (h.startsWith('www.') && h.slice(4).includes('.')) h = h.slice(4);
  return h;
}

/**
 * Turns a pasted URL or a bare pattern into the stored form: no scheme, no userinfo, no `www.`,
 * no port, no query/fragment, no trailing slash. The host is canonical (lowercase, punycode,
 * no trailing dot, IPv6 bracketed); the path keeps its case. Returns '' for anything that is
 * not a usable http(s)/ws(s) host pattern. Idempotent.
 */
export function normalizePattern(raw: string): string {
  let v = raw.trim().replace(/\\/g, '/');
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(v);
  if (scheme) {
    if (!WEB_SCHEMES.has(scheme[1].toLowerCase())) return '';
    v = v.slice(scheme[0].length);
  } else {
    v = v.replace(/^\/\//, '');
  }
  const cut = v.search(/[/?#]/);
  let authority = cut === -1 ? v : v.slice(0, cut);
  const rest = cut === -1 ? '' : v.slice(cut);
  const at = authority.lastIndexOf('@');
  if (at !== -1) authority = authority.slice(at + 1);
  authority = authority.replace(/^(\*\.|\.)+/, '');
  if (!authority) return '';
  // A bare IPv6 address (several colons, no brackets) has to be bracketed to be a valid authority.
  if (!authority.startsWith('[') && (authority.match(/:/g) ?? []).length > 1) authority = `[${authority}]`;
  let host: string;
  try {
    host = new URL('http://' + authority).hostname;
  } catch {
    return '';
  }
  host = stripWww(host.toLowerCase().replace(/\.+$/, ''));
  if (!HOST_RE.test(host) || host.includes('..')) return '';
  const pathPart = rest.startsWith('/') ? rest.replace(/[?#].*$/, '').replace(/\/+$/, '') : '';
  return host + pathPart;
}

export interface BlocklistEntry {
  pattern: string;
  enabled: boolean;
}

const OFF_RE = /^#off\s+(.+)$/i;

/** Classifies one raw line: a pattern (enabled or `#off `-disabled) or null for blank/comment. */
function parseLine(line: string): BlocklistEntry | null {
  const l = line.trim();
  if (l === '') return null;
  const off = OFF_RE.exec(l);
  if (off) {
    const p = normalizePattern(off[1]);
    return p ? { pattern: p, enabled: false } : null;
  }
  if (l.startsWith('#')) return null;
  const p = normalizePattern(l);
  return p ? { pattern: p, enabled: true } : null;
}

export function parseEntries(text: string): BlocklistEntry[] {
  const out: BlocklistEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const e = parseLine(line);
    if (e && !out.some((x) => x.pattern === e.pattern)) out.push(e);
  }
  return out;
}

/** Active (enabled) patterns of a blocklist file's text. */
export function parsePatterns(text: string): string[] {
  return parseEntries(text)
    .filter((e) => e.enabled)
    .map((e) => e.pattern);
}

function normalizeHost(host: string): string {
  return stripWww(host.toLowerCase().replace(/\.+$/, ''));
}

export function isBlockedUrl(url: string, patterns: string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!WEB_SCHEMES.has(u.protocol.slice(0, -1))) return false;
  const host = normalizeHost(u.hostname);

  for (const raw of patterns) {
    const p = raw.trim();
    if (!p) continue;
    const slash = p.indexOf('/');
    const patHost = normalizeHost(slash === -1 ? p : p.slice(0, slash));
    const patPath = slash === -1 ? '' : p.slice(slash);
    if (!patHost) continue;
    const hostMatches = host === patHost || host.endsWith('.' + patHost);
    if (!hostMatches) continue;
    if (!patPath || u.pathname.startsWith(patPath)) return true;
  }
  return false;
}

export class Blocklist {
  /** Raw file lines (comments and blanks included), so edits only touch the affected line. */
  private lines: string[] = [];
  private active: string[] = [];
  private loadFailed = false;

  constructor(private readonly filePath: string) {}

  /** Reads the file. A missing file is an empty list; any other failure throws and locks edits. */
  load(): void {
    let text = '';
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.loadFailed = true;
        this.lines = [];
        this.active = [];
        throw e;
      }
    }
    this.loadFailed = false;
    this.lines = text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
    this.refresh();
  }

  /** Active patterns, the ones used for matching. */
  list(): string[] {
    return [...this.active];
  }

  entries(): BlocklistEntry[] {
    return parseEntries(this.lines.join('\n'));
  }

  add(p: string): void {
    const v = normalizePattern(p);
    if (!v) return;
    this.assertWritable();
    const existing = this.entries().find((e) => e.pattern === v);
    if (existing) {
      if (!existing.enabled) this.setEnabled(v, true);
      return;
    }
    this.lines.push(v);
    this.commit();
  }

  remove(p: string): void {
    const v = normalizePattern(p);
    this.assertWritable();
    const next = this.lines.filter((l) => parseLine(l)?.pattern !== v);
    if (next.length === this.lines.length) return;
    this.lines = next;
    this.commit();
  }

  setEnabled(p: string, enabled: boolean): void {
    const v = normalizePattern(p);
    this.assertWritable();
    let changed = false;
    this.lines = this.lines.map((l) => {
      const e = parseLine(l);
      if (!e || e.pattern !== v || e.enabled === enabled) return l;
      changed = true;
      return enabled ? v : `#off ${v}`;
    });
    if (changed) this.commit();
  }

  isBlocked(url: string): boolean {
    return isBlockedUrl(url, this.active);
  }

  /**
   * Reloads the list when the file is edited by hand. Watches the directory (our own writes
   * replace the file, which would kill a file watcher), debounced. Returns a stop function.
   */
  watch(onChange: () => void = () => {}, debounceMs = 200): () => void {
    const dir = path.dirname(this.filePath);
    const base = path.basename(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    let timer: NodeJS.Timeout | undefined;
    const watcher = fs.watch(dir, (_event, name) => {
      if (name && name !== base) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          this.load();
          onChange();
        } catch (e) {
          console.error('[blocklist] reload failed, keeping the current list:', e);
        }
      }, debounceMs);
    });
    watcher.on('error', (e) => console.error('[blocklist] watcher error:', e));
    return () => {
      clearTimeout(timer);
      watcher.close();
    };
  }

  private assertWritable(): void {
    if (this.loadFailed) throw new Error('blocklist.txt could not be read; refusing to overwrite it');
  }

  private refresh(): void {
    this.active = parsePatterns(this.lines.join('\n'));
  }

  private commit(): void {
    this.refresh();
    writeFileAtomicSync(this.filePath, this.lines.length ? this.lines.join('\n') + '\n' : '');
  }
}
