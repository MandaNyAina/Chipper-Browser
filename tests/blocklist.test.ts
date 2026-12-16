import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parsePatterns, isBlockedUrl, normalizePattern, Blocklist } from '../src/main/blocklist';

describe('parsePatterns', () => {
  it('ignores comments, blanks and whitespace', () => {
    expect(parsePatterns('# c\n\n evil.com \nads.x.net/banner')).toEqual(['evil.com', 'ads.x.net/banner']);
  });
  it('handles CRLF and indented comments', () => {
    expect(parsePatterns('a.com\r\n  # note\r\n\r\nb.com\r\n')).toEqual(['a.com', 'b.com']);
  });
});

describe('isBlockedUrl', () => {
  it('blocks host and subdomains', () => {
    expect(isBlockedUrl('https://sub.evil.com/a', ['evil.com'])).toBe(true);
    expect(isBlockedUrl('https://evil.com', ['evil.com'])).toBe(true);
    expect(isBlockedUrl('https://EVIL.com', ['evil.com'])).toBe(true);
    expect(isBlockedUrl('https://www.evil.com', ['evil.com'])).toBe(true);
    expect(isBlockedUrl('http://evil.com/x', ['EVIL.com'])).toBe(true);
  });
  it('does not block lookalike hosts', () => {
    expect(isBlockedUrl('https://notevil.com', ['evil.com'])).toBe(false);
    expect(isBlockedUrl('https://evil.com.other.org', ['evil.com'])).toBe(false);
  });
  it('matches host+path prefix when pattern has a slash', () => {
    const p = ['ads.x.net/banner'];
    expect(isBlockedUrl('https://ads.x.net/banner', p)).toBe(true);
    expect(isBlockedUrl('https://ads.x.net/banner/1.png', p)).toBe(true);
    expect(isBlockedUrl('https://www.ads.x.net/banner/1.png', p)).toBe(true);
    expect(isBlockedUrl('https://ads.x.net/other', p)).toBe(false);
    expect(isBlockedUrl('https://x.net/banner', p)).toBe(false);
  });
  it('never blocks non-http(s) or invalid input and never throws', () => {
    const p = ['evil.com', 'blank', 'text/html,x'];
    for (const u of ['about:blank', 'data:text/html,x', 'file:///evil.com/a', 'pas une url', '', 'ftp://evil.com']) {
      expect(isBlockedUrl(u, p)).toBe(false);
    }
  });
  it('blocks ws: and wss: like http(s) (WebSocket bypass)', () => {
    expect(isBlockedUrl('wss://evil.com/socket', ['evil.com'])).toBe(true);
    expect(isBlockedUrl('ws://sub.evil.com', ['evil.com'])).toBe(true);
    expect(isBlockedUrl('wss://ads.x.net/banner/ws', ['ads.x.net/banner'])).toBe(true);
    expect(isBlockedUrl('wss://ads.x.net/other', ['ads.x.net/banner'])).toBe(false);
    expect(isBlockedUrl('wss://good.com', ['evil.com'])).toBe(false);
  });
  it('never blocks shiper: or other internal schemes', () => {
    for (const u of ['shiper://blocklist', 'about:blank', 'data:text/html,evil.com', 'file:///evil.com']) {
      expect(isBlockedUrl(u, ['evil.com', 'blocklist'])).toBe(false);
    }
  });
  it('is not bypassed by a trailing dot in the request host', () => {
    expect(isBlockedUrl('https://evil.com./x', ['evil.com'])).toBe(true);
  });
  it('returns false with no patterns', () => {
    expect(isBlockedUrl('https://evil.com', [])).toBe(false);
  });
});

describe('Blocklist', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocklist-'));
    file = path.join(dir, 'blocklist.txt');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('load on missing file yields empty list', () => {
    const b = new Blocklist(file);
    b.load();
    expect(b.list()).toEqual([]);
    expect(b.isBlocked('https://evil.com')).toBe(false);
  });
  it('add persists, ignores duplicates and empty input', () => {
    const b = new Blocklist(file);
    b.load();
    b.add('evil.com');
    b.add('  evil.com ');
    b.add('');
    b.add('   ');
    expect(b.list()).toEqual(['evil.com']);
    expect(b.isBlocked('https://a.evil.com')).toBe(true);
    const b2 = new Blocklist(file);
    b2.load();
    expect(b2.list()).toEqual(['evil.com']);
  });
  it('remove persists', () => {
    const b = new Blocklist(file);
    b.add('a.com');
    b.add('b.com');
    b.remove('a.com');
    expect(b.list()).toEqual(['b.com']);
    const b2 = new Blocklist(file);
    b2.load();
    expect(b2.list()).toEqual(['b.com']);
  });
  it('load reads existing file ignoring comments', () => {
    fs.writeFileSync(file, '# hi\nevil.com\n\n');
    const b = new Blocklist(file);
    b.load();
    expect(b.list()).toEqual(['evil.com']);
  });
  it('creates parent directory when saving', () => {
    const nested = path.join(dir, 'sub', 'blocklist.txt');
    const b = new Blocklist(nested);
    b.add('x.com');
    expect(fs.readFileSync(nested, 'utf8')).toContain('x.com');
  });

  it('normalizes pasted URLs on add', () => {
    const b = new Blocklist(file);
    b.add('https://Evil.com/');
    b.add('http://www.x.net/banner?a=1#f');
    b.add('evil.com:8080');
    b.add('https://evil.com');
    expect(b.list()).toEqual(['evil.com', 'x.net/banner']);
    const b2 = new Blocklist(file);
    b2.load();
    expect(b2.list()).toEqual(['evil.com', 'x.net/banner']);
  });
  it('ignores input that normalizes to nothing', () => {
    const b = new Blocklist(file);
    b.add('https://');
    b.add('/');
    b.add('?a=1');
    expect(b.list()).toEqual([]);
  });
  it('remove accepts the same pasted form', () => {
    const b = new Blocklist(file);
    b.add('evil.com');
    b.remove('https://www.evil.com/');
    expect(b.list()).toEqual([]);
  });
});

describe('normalizePattern', () => {
  it('handles ports, paths, case and fragments', () => {
    expect(normalizePattern('HTTPS://WWW.Ads.X.net:8443/Banner/?q#h')).toBe('ads.x.net/Banner');
    expect(normalizePattern('  evil.com/  ')).toBe('evil.com');
    expect(normalizePattern('ads.x.net/banner')).toBe('ads.x.net/banner');
  });
});

describe('parsePatterns normalization', () => {
  it('normalizes pasted URLs found in the file', () => {
    expect(parsePatterns('https://Evil.com/\n# c\nwww.b.org:81')).toEqual(['evil.com', 'b.org']);
  });
});

describe('normalizePattern hardening', () => {
  it('strips wildcard prefixes', () => {
    expect(normalizePattern('*.evil.com')).toBe('evil.com');
    expect(normalizePattern('.evil.com')).toBe('evil.com');
    expect(normalizePattern('https://*.evil.com/ads')).toBe('evil.com/ads');
  });
  it('canonicalizes IDN to punycode so it blocks the real request host', () => {
    expect(normalizePattern('bücher.de')).toBe('xn--bcher-kva.de');
    expect(isBlockedUrl('https://xn--bcher-kva.de/', [normalizePattern('bücher.de')])).toBe(true);
  });
  it('removes trailing dots and userinfo', () => {
    expect(normalizePattern('evil.com.')).toBe('evil.com');
    expect(normalizePattern('https://user:pw@Evil.com:81/x')).toBe('evil.com/x');
  });
  it('rejects non-web schemes and garbage', () => {
    for (const bad of ['ftp://evil.com', 'javascript:alert(1)', 'file:///x', 'a b.com', 'a*b.com', 'a..com', 'http://', '*.', '.']) {
      expect(normalizePattern(bad)).toBe('');
    }
  });
  it('accepts ws/wss schemes and scheme-relative input', () => {
    expect(normalizePattern('wss://evil.com/s')).toBe('evil.com/s');
    expect(normalizePattern('//evil.com')).toBe('evil.com');
  });
  it('handles bare and bracketed IPv6 and IPv4', () => {
    expect(normalizePattern('[::1]')).toBe('[::1]');
    expect(normalizePattern('::1')).toBe('[::1]');
    expect(normalizePattern('http://[2001:db8::1]:8080/x')).toBe('[2001:db8::1]/x');
    expect(normalizePattern('192.168.1.1:8080')).toBe('192.168.1.1');
    expect(isBlockedUrl('http://[::1]:3000/', [normalizePattern('::1')])).toBe(true);
  });
  it('is idempotent', () => {
    for (const x of ['www.www.x.com', 'https://WWW.Ads.X.net:8443/Banner/?q#h', '*.evil.com.', 'bücher.de', '::1', 'www.com', 'a.com/b//']) {
      const n = normalizePattern(x);
      expect(normalizePattern(n)).toBe(n);
    }
    expect(normalizePattern('www.www.x.com')).toBe('x.com');
  });
  it('keeps www.com (the strip needs a remaining dot)', () => {
    expect(normalizePattern('www.com')).toBe('www.com');
  });
});

describe('Blocklist entries / enable-disable / comment preservation', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blocklist-'));
    file = path.join(dir, 'blocklist.txt');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('parses #off lines as disabled entries that do not block', () => {
    fs.writeFileSync(file, '# comment\nevil.com\n#off ads.net\n#offering nothing\n');
    const b = new Blocklist(file);
    b.load();
    expect(b.entries()).toEqual([
      { pattern: 'evil.com', enabled: true },
      { pattern: 'ads.net', enabled: false },
    ]);
    expect(b.list()).toEqual(['evil.com']);
    expect(b.isBlocked('https://ads.net')).toBe(false);
    expect(b.isBlocked('https://evil.com')).toBe(true);
  });
  it('setEnabled toggles only the affected line and keeps comments/blank lines', () => {
    fs.writeFileSync(file, '# my list\n\nevil.com\n# note\nads.net\n');
    const b = new Blocklist(file);
    b.load();
    b.setEnabled('evil.com', false);
    expect(fs.readFileSync(file, 'utf8')).toBe('# my list\n\n#off evil.com\n# note\nads.net\n');
    expect(b.list()).toEqual(['ads.net']);
    b.setEnabled('evil.com', true);
    expect(fs.readFileSync(file, 'utf8')).toBe('# my list\n\nevil.com\n# note\nads.net\n');
    const b2 = new Blocklist(file);
    b2.load();
    expect(b2.list()).toEqual(['evil.com', 'ads.net']);
  });
  it('add and remove preserve comments and untouched lines', () => {
    fs.writeFileSync(file, '# my list\nevil.com\n\n# trailing note\n');
    const b = new Blocklist(file);
    b.load();
    b.add('new.org');
    expect(fs.readFileSync(file, 'utf8')).toBe('# my list\nevil.com\n\n# trailing note\nnew.org\n');
    b.remove('evil.com');
    expect(fs.readFileSync(file, 'utf8')).toBe('# my list\n\n# trailing note\nnew.org\n');
  });
  it('removes a disabled entry and re-enables it when added again', () => {
    fs.writeFileSync(file, '#off ads.net\n');
    const b = new Blocklist(file);
    b.load();
    b.add('ads.net');
    expect(b.entries()).toEqual([{ pattern: 'ads.net', enabled: true }]);
    b.setEnabled('ads.net', false);
    b.remove('ads.net');
    expect(b.entries()).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('');
  });
  it('setEnabled on an unknown pattern is a no-op', () => {
    const b = new Blocklist(file);
    b.load();
    b.setEnabled('nope.com', false);
    expect(b.entries()).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
  });
  it('does not change a normalized line on reload (www.www)', () => {
    const b = new Blocklist(file);
    b.add('www.www.x.com');
    const b2 = new Blocklist(file);
    b2.load();
    expect(b2.list()).toEqual(b.list());
  });
  it('rejects garbage added through add()', () => {
    const b = new Blocklist(file);
    b.add('ftp://x.com');
    b.add('a b');
    expect(b.entries()).toEqual([]);
  });
  it('writes atomically (no temp file left behind)', () => {
    const b = new Blocklist(file);
    b.add('x.com');
    expect(fs.readdirSync(dir)).toEqual(['blocklist.txt']);
  });
  it('reload picks up hand edits', () => {
    const b = new Blocklist(file);
    b.add('a.com');
    fs.writeFileSync(file, 'b.com\n');
    b.load();
    expect(b.list()).toEqual(['b.com']);
  });
  it('watch reloads after an external edit', async () => {
    const b = new Blocklist(file);
    b.add('a.com');
    let changed = 0;
    const stop = b.watch(() => changed++, 20);
    fs.writeFileSync(file, 'b.com\n');
    for (let i = 0; i < 100 && b.list()[0] !== 'b.com'; i++) await new Promise((r) => setTimeout(r, 30));
    stop();
    expect(b.list()).toEqual(['b.com']);
    expect(changed).toBeGreaterThan(0);
  });
  it('refuses to modify the list when the file could not be read', () => {
    fs.mkdirSync(file); // reading a directory: EISDIR, not ENOENT
    const b = new Blocklist(file);
    expect(() => b.load()).toThrow();
    expect(() => b.add('x.com')).toThrow();
  });
});
