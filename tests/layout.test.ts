import { describe, it, expect } from 'vitest';
import { contentBounds } from '../src/main/layout';

describe('contentBounds', () => {
  it('places content below the chrome in normal mode', () => {
    expect(contentBounds({ width: 1000, height: 700 }, 80, false)).toEqual({
      x: 0,
      y: 80,
      width: 1000,
      height: 620,
    });
  });
  it('fills the whole window during HTML fullscreen', () => {
    expect(contentBounds({ width: 1000, height: 700 }, 80, true)).toEqual({
      x: 0,
      y: 0,
      width: 1000,
      height: 700,
    });
  });
  it('never gives a negative height when the window is shorter than the chrome', () => {
    const b = contentBounds({ width: 1000, height: 50 }, 80, false);
    expect(b.height).toBe(0);
    expect(b.y).toBe(80);
  });
  it('keeps values non-negative for a zero-size window', () => {
    const b = contentBounds({ width: 0, height: 0 }, 80, false);
    expect(b.width).toBeGreaterThanOrEqual(0);
    expect(b.height).toBeGreaterThanOrEqual(0);
  });
  it('ignores chromeHeight in fullscreen even when it exceeds the window height', () => {
    expect(contentBounds({ width: 1000, height: 50 }, 80, true)).toEqual({
      x: 0,
      y: 0,
      width: 1000,
      height: 50,
    });
  });
});
