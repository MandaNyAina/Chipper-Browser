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
