/**
 * Permission policy: everything is denied unless listed here. Electron grants every
 * permission request by default, which would let any page use the camera, location, etc.
 * (`media`, `geolocation`, `notifications`, `midi`, `clipboard-read`... stay denied.)
 */
const ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock']);

export function isPermissionAllowed(permission: string): boolean {
  return ALLOWED.has(permission);
}
