/**
 * Everything a page may ask the browser for, answered "no" unless listed: permissions, device
 * pickers (USB, HID, serial, Bluetooth), screen capture, client certificates, certificate
 * errors and downloads. Camera, microphone and screen capture are never granted.
 *
 * The functions take the small surface they use, so the policy is unit tested with fakes.
 */

/** What a page may be allowed to ask for. */
export const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(["fullscreen", "clipboard-sanitized-write"]);

type Handler = (...args: never[]) => unknown;

/** The part of `Session` used. */
export interface PolicySession {
  setPermissionRequestHandler(handler: ((contents: unknown, permission: string, respond: (granted: boolean) => void) => void) | null): void;
  setPermissionCheckHandler(handler: ((contents: unknown, permission: string) => boolean) | null): void;
  setDevicePermissionHandler(handler: (() => boolean) | null): void;
  setDisplayMediaRequestHandler(handler: ((request: unknown, respond: (streams: Record<string, never>) => void) => void) | null): void;
  on(event: string, listener: Handler): unknown;
}

/** The part of `App` used. */
export interface PolicyApp {
  on(event: string, listener: Handler): unknown;
}

/** Events where Electron picks a device for the page when nobody handles them. */
const DEVICE_PICKER_EVENTS = ["select-usb-device", "select-hid-device", "select-serial-port", "select-bluetooth-device"] as const;

interface Cancellable {
  preventDefault(): void;
}

/** Denies permissions, device pickers and screen capture on `session`. */
export function denyPermissions(session: PolicySession): void {
  session.setPermissionRequestHandler((_contents, permission, respond) => {
    respond(ALLOWED_PERMISSIONS.has(permission));
  });
  session.setPermissionCheckHandler((_contents, permission) => ALLOWED_PERMISSIONS.has(permission));
  session.setDevicePermissionHandler(() => false);
  // An empty answer rejects the request: no screen, window or tab is ever offered to a page.
  session.setDisplayMediaRequestHandler((_request, respond) => {
    respond({});
  });
  for (const name of DEVICE_PICKER_EVENTS) {
    // Unhandled, some of these pick the first device for the page. Cancel with no selection.
    session.on(name, ((event: Cancellable, ...rest: unknown[]) => {
      event.preventDefault();
      const callback = rest.at(-1);
      if (typeof callback === "function") {
        (callback as (selection: string) => void)("");
      }
    }));
  }
}

/**
 * Certificate rules for the whole app: a certificate error is never overridden (the page does
 * not load), and no client certificate is offered to a site (Electron would pick the first
 * one of the keychain for any site that asks).
 */
export function refuseCertificates(app: PolicyApp): void {
  app.on("certificate-error", ((event: Cancellable, ...rest: unknown[]) => {
    event.preventDefault();
    const callback = rest.at(-1);
    if (typeof callback === "function") {
      (callback as (accept: boolean) => void)(false);
    }
  }));
  app.on("select-client-certificate", ((event: Cancellable, ...rest: unknown[]) => {
    event.preventDefault();
    const callback = rest.at(-1);
    if (typeof callback === "function") {
      (callback as () => void)();
    }
  }));
}

/**
 * Refuses every download and reports it (the notice carries no file name or URL). A file a
 * page pushes at the user is how unsafe types (`.app`, `.dmg`, `.command`) arrive; the Rust
 * build has no download handler either, which cancels them.
 */
export function refuseDownloads(session: PolicySession, notify: (text: string) => void): void {
  session.on("will-download", ((event: Cancellable) => {
    event.preventDefault();
    notify("Downloads are not supported");
  }));
}
