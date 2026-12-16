import { describe, it, expect } from 'vitest';
import { isPermissionAllowed } from '../src/main/permissions';

describe('isPermissionAllowed', () => {
  it('allows the explicit safe list', () => {
    for (const p of ['fullscreen', 'clipboard-sanitized-write', 'pointerLock']) expect(isPermissionAllowed(p)).toBe(true);
  });
  it('denies sensitive and unknown permissions by default', () => {
    for (const p of [
      'media', 'geolocation', 'notifications', 'midi', 'midiSysex', 'clipboard-read', 'display-capture',
      'openExternal', 'hid', 'serial', 'usb', 'idle-detection', 'window-management', 'fileSystem',
      'persistent-storage', 'unknown', '', 'FULLSCREEN',
    ]) {
      expect(isPermissionAllowed(p)).toBe(false);
    }
  });
});
