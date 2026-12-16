import { describe, it, expect } from 'vitest';
import { decideOpen, shouldCloseTab } from '../src/main/popups';

describe('decideOpen', () => {
  it('denies a popup to a blocked host', () => {
    expect(decideOpen('https://evil.com/x', ['evil.com'])).toBe('deny');
    expect(decideOpen('https://sub.evil.com/x', ['evil.com'])).toBe('deny');
  });
  it('opens a healthy URL in a tab', () => {
    expect(decideOpen('https://example.com/page', ['evil.com'])).toBe('open-tab');
  });
  it('opens about:blank in a tab', () => {
    expect(decideOpen('about:blank', ['evil.com'])).toBe('open-tab');
  });
  it('opens data: URLs in a tab even when a pattern matches their text', () => {
    expect(decideOpen('data:text/html,x', ['evil.com'])).toBe('open-tab');
  });
  it('opens non-URL strings in a tab', () => {
    expect(decideOpen('pas une url', ['evil.com'])).toBe('open-tab');
    expect(decideOpen('', ['evil.com'])).toBe('open-tab');
  });
  it('opens everything when there are no patterns', () => {
    expect(decideOpen('https://evil.com', [])).toBe('open-tab');
  });
});

describe('shouldCloseTab', () => {
  it('closes a tab sitting on a blocked host', () => {
    expect(shouldCloseTab('https://evil.com', ['evil.com'])).toBe(true);
    expect(shouldCloseTab('https://sub.evil.com/x', ['evil.com'])).toBe(true);
  });
  it('keeps about:blank and healthy tabs open', () => {
    expect(shouldCloseTab('about:blank', ['evil.com'])).toBe(false);
    expect(shouldCloseTab('https://example.com', ['evil.com'])).toBe(false);
  });
  it('keeps tabs open for empty or invalid URLs', () => {
    expect(shouldCloseTab('', ['evil.com'])).toBe(false);
    expect(shouldCloseTab('pas une url', ['evil.com'])).toBe(false);
  });
});
