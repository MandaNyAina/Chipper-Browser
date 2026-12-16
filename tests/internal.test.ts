import { describe, it, expect } from 'vitest';
import { isInternalUrl, isBlocklistOrigin } from '../src/main/internal';

describe('isInternalUrl / isBlocklistOrigin', () => {
  it('accepts shiper://blocklist with or without path', () => {
    for (const u of ['shiper://blocklist', 'shiper://blocklist/', 'shiper://blocklist/blocklist-page.js']) {
      expect(isInternalUrl(u)).toBe(true);
      expect(isBlocklistOrigin(u)).toBe(true);
    }
  });
  it('rejects everything else', () => {
    for (const u of [
      'shiper://blocklistx', 'shiper://blocklist.evil.com/', 'shiper://blocklist@evil.com/', 'shiper://other',
      'https://blocklist/', 'https://evil.com/shiper://blocklist', 'file:///x/index.html', 'about:blank', '', 'nope',
    ]) {
      expect(isInternalUrl(u)).toBe(false);
      expect(isBlocklistOrigin(u)).toBe(false);
    }
  });
});
