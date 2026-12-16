import { describe, expect, it } from 'vitest';
import { shouldRevertOsFullscreen } from '../src/main/fullscreen';

describe('shouldRevertOsFullscreen', () => {
  it('reverts OS fullscreen caused by an HTML fullscreen request', () => {
    expect(shouldRevertOsFullscreen(false, true)).toBe(true);
  });
  it('keeps OS fullscreen the user asked for (F11 or button)', () => {
    expect(shouldRevertOsFullscreen(true, true)).toBe(false);
    expect(shouldRevertOsFullscreen(true, false)).toBe(false);
  });
  it('does not touch OS fullscreen when no HTML fullscreen is active', () => {
    expect(shouldRevertOsFullscreen(false, false)).toBe(false);
  });
});
