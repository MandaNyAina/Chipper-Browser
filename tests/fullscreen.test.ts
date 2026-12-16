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

import {
  initialFullscreenState,
  reduceFullscreen,
  isHtmlFullscreenActive,
  type FullscreenState,
} from '../src/main/fullscreen';

const none = { revertOs: false, exitHtmlIn: null };
const step = (s: FullscreenState, e: Parameters<typeof reduceFullscreen>[1]) => reduceFullscreen(s, e);

describe('fullscreen state machine', () => {
  const inFs = (tab: number): FullscreenState => step(initialFullscreenState, { type: 'enter-html', tabId: tab }).state;

  it('enter then leave HTML fullscreen', () => {
    const s = inFs(1);
    expect(s.htmlTabId).toBe(1);
    expect(isHtmlFullscreenActive(s, 1)).toBe(true);
    expect(isHtmlFullscreenActive(s, 2)).toBe(false);
    expect(step(s, { type: 'leave-html', tabId: 1 }).state.htmlTabId).toBeNull();
  });
  it('leave from another tab does not clear the owner', () => {
    expect(step(inFs(1), { type: 'leave-html', tabId: 2 }).state.htmlTabId).toBe(1);
  });
  it('activating another tab drops the fullscreen and asks the page to exit', () => {
    const r = step(inFs(1), { type: 'activate', tabId: 2 });
    expect(r.state.htmlTabId).toBeNull();
    expect(r.effects).toEqual({ revertOs: false, exitHtmlIn: 1 });
  });
  it('activating the fullscreen tab itself changes nothing', () => {
    const r = step(inFs(1), { type: 'activate', tabId: 1 });
    expect(r.state.htmlTabId).toBe(1);
    expect(r.effects).toEqual(none);
  });
  it('closing, crashing or destroying the fullscreen tab resets it (no exit request, the page is gone)', () => {
    for (const type of ['tab-gone'] as const) {
      const r = step(inFs(1), { type, tabId: 1 });
      expect(r.state.htmlTabId).toBeNull();
      expect(r.effects).toEqual(none);
    }
  });
  it('another tab going away leaves the fullscreen alone', () => {
    expect(step(inFs(1), { type: 'tab-gone', tabId: 2 }).state.htmlTabId).toBe(1);
  });
  it('OS fullscreen caused by an HTML fullscreen request (green button / default Electron) is reverted', () => {
    const r = step(inFs(1), { type: 'os-entered', activeId: 1 });
    expect(r.effects.revertOs).toBe(true);
    expect(r.state.userOsFullscreen).toBe(false);
  });
  it('F11 / button during a video is kept', () => {
    let s = inFs(1);
    s = step(s, { type: 'user-os-request', enter: true }).state;
    const r = step(s, { type: 'os-entered', activeId: 1 });
    expect(r.effects.revertOs).toBe(false);
    expect(r.state.userOsFullscreen).toBe(true);
  });
  it('OS fullscreen entered with no HTML fullscreen counts as a user request', () => {
    const r = step(initialFullscreenState, { type: 'os-entered', activeId: 1 });
    expect(r.effects.revertOs).toBe(false);
    expect(r.state.userOsFullscreen).toBe(true);
  });
  it('HTML fullscreen in a background tab does not make the active tab revert OS fullscreen', () => {
    const r = step(inFs(1), { type: 'os-entered', activeId: 2 });
    expect(r.effects.revertOs).toBe(false);
  });
  it('leaving OS fullscreen clears the user request', () => {
    let s = step(initialFullscreenState, { type: 'user-os-request', enter: true }).state;
    s = step(s, { type: 'os-left' }).state;
    expect(s.userOsFullscreen).toBe(false);
  });
});
