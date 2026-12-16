import { describe, it, expect } from 'vitest';
import { isCacheStale, retryDelayMs, startupSources, REFRESH_AFTER_MS } from '../src/main/adblock-policy';

const DAY = 24 * 3600 * 1000;
describe('isCacheStale', () => {
  const now = 1_000_000_000_000;
  it('missing cache is stale', () => expect(isCacheStale(null, now)).toBe(true));
  it('fresh within 7 days', () => {
    expect(isCacheStale(now - 6 * DAY, now)).toBe(false);
    expect(isCacheStale(now, now)).toBe(false);
  });
  it('stale at or after 7 days', () => {
    expect(REFRESH_AFTER_MS).toBe(7 * DAY);
    expect(isCacheStale(now - 7 * DAY, now)).toBe(true);
    expect(isCacheStale(now - 30 * DAY, now)).toBe(true);
  });
  it('an mtime in the future (clock change) counts as stale', () => {
    expect(isCacheStale(now + DAY, now)).toBe(true);
  });
  it('NaN mtime is stale', () => expect(isCacheStale(NaN, now)).toBe(true));
});

describe('retryDelayMs', () => {
  it('backs off 1, 5, 30 minutes then stays capped', () => {
    const m = 60_000;
    expect([0, 1, 2, 3, 10].map(retryDelayMs)).toEqual([1 * m, 5 * m, 30 * m, 30 * m, 30 * m]);
  });
  it('tolerates negative or fractional attempts', () => {
    expect(retryDelayMs(-3)).toBe(60_000);
    expect(retryDelayMs(1.7)).toBe(5 * 60_000);
  });
});

describe('startupSources', () => {
  it('prefers cache, then bundle, then network', () => {
    expect(startupSources(true, true)).toEqual(['cache', 'bundle']);
    expect(startupSources(true, false)).toEqual(['cache']);
    expect(startupSources(false, true)).toEqual(['bundle']);
    expect(startupSources(false, false)).toEqual([]);
  });
});
