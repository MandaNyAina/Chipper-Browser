import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { denyPermissions, refuseCertificates, refuseDownloads, type PolicyApp, type PolicySession } from "./permissions";

class FakeSession extends EventEmitter {
  request: ((contents: unknown, permission: string, respond: (granted: boolean) => void) => void) | null = null;
  check: ((contents: unknown, permission: string) => boolean) | null = null;
  device: (() => boolean) | null = null;
  display: ((request: unknown, respond: (streams: Record<string, never>) => void) => void) | null = null;
  setPermissionRequestHandler(handler: FakeSession["request"]): void {
    this.request = handler;
  }
  setPermissionCheckHandler(handler: FakeSession["check"]): void {
    this.check = handler;
  }
  setDevicePermissionHandler(handler: FakeSession["device"]): void {
    this.device = handler;
  }
  setDisplayMediaRequestHandler(handler: FakeSession["display"]): void {
    this.display = handler;
  }
}

const asSession = (session: FakeSession): PolicySession => session as unknown as PolicySession;

describe("denyPermissions", () => {
  it("grants fullscreen and nothing else, for requests and for checks", () => {
    const session = new FakeSession();
    denyPermissions(asSession(session));
    const answer = (permission: string): boolean => {
      const result = { granted: false };
      session.request?.(null, permission, (value) => {
        result.granted = value;
      });
      return result.granted;
    };
    for (const permission of ["media", "geolocation", "notifications", "midi", "hid", "usb", "serial", "clipboard-read", "display-capture", "openExternal"]) {
      expect(answer(permission), permission).toBe(false);
      expect(session.check?.(null, permission), permission).toBe(false);
    }
    expect(answer("fullscreen")).toBe(true);
    expect(session.device?.()).toBe(false);
  });

  it("rejects screen capture by answering with no stream", () => {
    const session = new FakeSession();
    denyPermissions(asSession(session));
    let streams: Record<string, never> | null = null;
    session.display?.({}, (value) => {
      streams = value;
    });
    expect(streams).toEqual({});
  });

  it("cancels every device picker instead of letting Electron choose a device", () => {
    const session = new FakeSession();
    denyPermissions(asSession(session));
    for (const name of ["select-usb-device", "select-hid-device", "select-serial-port", "select-bluetooth-device"]) {
      let prevented = false;
      let selected: string | null = null;
      session.emit(name, { preventDefault: () => (prevented = true) }, [{ deviceId: "d1" }], (id: string) => (selected = id));
      expect(prevented, name).toBe(true);
      expect(selected, name).toBe("");
    }
  });
});

describe("refuseCertificates", () => {
  it("never accepts a certificate error and never offers a client certificate", () => {
    const app = new EventEmitter();
    refuseCertificates(app as unknown as PolicyApp);
    let accepted: boolean | null = null;
    let prevented = 0;
    app.emit("certificate-error", { preventDefault: () => prevented++ }, {}, "https://x.example/", "net::ERR_CERT_DATE_INVALID", {}, (ok: boolean) => (accepted = ok));
    expect(accepted).toBe(false);
    let offered: unknown = "unset";
    app.emit("select-client-certificate", { preventDefault: () => prevented++ }, {}, "https://x.example/", [{ subjectName: "me" }], (cert?: unknown) => (offered = cert));
    expect(offered).toBeUndefined();
    expect(prevented).toBe(2);
  });
});

describe("refuseDownloads", () => {
  it("cancels a download and tells the user without naming the file", () => {
    const session = new FakeSession();
    const notices: string[] = [];
    refuseDownloads(asSession(session), (text) => notices.push(text));
    let prevented = false;
    session.emit("will-download", { preventDefault: () => (prevented = true) }, { getFilename: () => "evil.dmg" });
    expect(prevented).toBe(true);
    expect(notices).toEqual(["Downloads are not supported"]);
  });
});
