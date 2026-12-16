import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Bookmarks } from '../src/main/bookmarks';

describe('Bookmarks', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bookmarks-'));
    file = path.join(dir, 'bookmarks.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('add then list returns the entry and persists', () => {
    const b = new Bookmarks(file);
    b.add('Ex', 'https://example.org/');
    expect(b.list()).toEqual([{ title: 'Ex', url: 'https://example.org/' }]);
    expect(new Bookmarks(file).list()).toEqual([{ title: 'Ex', url: 'https://example.org/' }]);
  });
  it('adds a duplicate URL only once', () => {
    const b = new Bookmarks(file);
    b.add('A', 'https://a.com/');
    b.add('A again', 'https://a.com/');
    expect(b.list()).toHaveLength(1);
  });
  it('remove deletes by url', () => {
    const b = new Bookmarks(file);
    b.add('A', 'https://a.com/');
    b.add('B', 'https://b.com/');
    b.remove('https://a.com/');
    expect(new Bookmarks(file).list()).toEqual([{ title: 'B', url: 'https://b.com/' }]);
  });
  it('missing file gives an empty list', () => {
    expect(new Bookmarks(file).list()).toEqual([]);
  });
  it('corrupt file gives an empty list without throwing, and is preserved as .bak after an add', () => {
    fs.writeFileSync(file, '{not json');
    const b = new Bookmarks(file);
    expect(b.list()).toEqual([]);
    b.add('A', 'https://a.com/');
    expect(b.list()).toHaveLength(1);
    expect(fs.readFileSync(file + '.bak', 'utf8')).toBe('{not json');
  });
  it('writes atomically and leaves no temp file', () => {
    const b = new Bookmarks(file);
    b.add('A', 'https://a.com/');
    expect(fs.readdirSync(dir)).toEqual(['bookmarks.json']);
  });
  it('a healthy file produces no .bak', () => {
    const b = new Bookmarks(file);
    b.add('A', 'https://a.com/');
    b.add('B', 'https://b.com/');
    expect(fs.existsSync(file + '.bak')).toBe(false);
  });
  it('wrongly shaped JSON gives an empty list / drops bad entries', () => {
    fs.writeFileSync(file, '{"a":1}');
    expect(new Bookmarks(file).list()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify([{ title: 'ok', url: 'https://a.com/' }, 3, { url: 5 }]));
    expect(new Bookmarks(file).list()).toEqual([{ title: 'ok', url: 'https://a.com/' }]);
  });
  it('only http(s) URLs can be bookmarked', () => {
    const b = new Bookmarks(file);
    b.add('x', 'javascript:alert(1)');
    b.add('x', 'file:///etc/passwd');
    b.add('x', 'shiper://blocklist');
    b.add('x', 'about:blank');
    b.add('x', 'not a url');
    expect(b.list()).toEqual([]);
    b.add('', 'http://a.com/');
    expect(b.list()).toEqual([{ title: 'http://a.com/', url: 'http://a.com/' }]);
  });
});
