import * as fs from 'fs';
import * as path from 'path';

/**
 * Turns a pasted URL or a bare pattern into the stored form: no scheme, no `www.`, no port,
 * no query/fragment, no trailing slash, host lowercased (the path keeps its case).
 */
export function normalizePattern(raw: string): string {
  let v = raw.trim().replace(/^https?:\/\//i, '');
  v = v.replace(/[?#].*$/, '');
  const slash = v.indexOf('/');
  let host = slash === -1 ? v : v.slice(0, slash);
  const rest = slash === -1 ? '' : v.slice(slash).replace(/\/+$/, '');
  host = host.toLowerCase().replace(/:\d*$/, '').replace(/^www\./, '');
  if (!host) return '';
  return host + rest;
}

export function parsePatterns(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const l = line.trim();
    if (l === '' || l.startsWith('#')) continue;
    const n = normalizePattern(l);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function normalizeHost(host: string): string {
  const h = host.toLowerCase();
  return h.startsWith('www.') ? h.slice(4) : h;
}

export function isBlockedUrl(url: string, patterns: string[]): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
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
  private patterns: string[] = [];

  constructor(private readonly filePath: string) {}

  load(): void {
    try {
      this.patterns = parsePatterns(fs.readFileSync(this.filePath, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      this.patterns = [];
    }
  }

  list(): string[] {
    return [...this.patterns];
  }

  add(p: string): void {
    const v = normalizePattern(p);
    if (!v || this.patterns.includes(v)) return;
    this.patterns.push(v);
    this.save();
  }

  remove(p: string): void {
    const v = normalizePattern(p);
    const next = this.patterns.filter((x) => x !== v);
    if (next.length === this.patterns.length) return;
    this.patterns = next;
    this.save();
  }

  isBlocked(url: string): boolean {
    return isBlockedUrl(url, this.patterns);
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, this.patterns.join('\n') + (this.patterns.length ? '\n' : ''));
  }
}
