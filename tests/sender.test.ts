import { describe, it, expect } from 'vitest';
import { pathToFileURL } from 'url';
import { isToolbarUrl } from '../src/main/sender';

const dev = '/Users/me/shiper-browser/out/renderer/index.html';
const packaged = '/Applications/Shiper Browser.app/Contents/Resources/app.asar/out/renderer/index.html';

describe('isToolbarUrl', () => {
  it('matches the exact toolbar file URL', () => {
    expect(isToolbarUrl(pathToFileURL(dev).href, dev)).toBe(true);
  });
  it('matches a packaged path containing spaces (encoded %20 or not)', () => {
    expect(isToolbarUrl(pathToFileURL(packaged).href, packaged)).toBe(true);
    expect(isToolbarUrl('file:///Applications/Shiper Browser.app/Contents/Resources/app.asar/out/renderer/index.html', packaged)).toBe(true);
  });
  it('ignores query and hash', () => {
    expect(isToolbarUrl(pathToFileURL(dev).href + '#x', dev)).toBe(true);
  });
  it('rejects other files, web pages, other schemes and garbage', () => {
    for (const u of [
      'file:///etc/passwd', 'https://example.com/', 'shiper://blocklist', 'about:blank', '', 'nope',
      'file:///Users/me/shiper-browser/out/renderer/blocklist.html',
      'file:///Users/me/shiper-browser/out/renderer/index.html/../../evil.html',
      'https://evil.com/Users/me/shiper-browser/out/renderer/index.html',
    ]) {
      expect(isToolbarUrl(u, dev)).toBe(false);
    }
  });
  it('rejects file URLs with a foreign host', () => {
    expect(isToolbarUrl('file://evil.com/Users/me/shiper-browser/out/renderer/index.html', dev)).toBe(false);
  });
});
