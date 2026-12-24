import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { controlTab } from "./agent-tab";
import { CdpDriver } from "./driver";

/** A debugger that answers every command with nothing. */
class FakeDebugger extends EventEmitter {
  attached = false;
  attach(): void {
    this.attached = true;
  }
  detach(): void {
    this.attached = false;
  }
  isAttached(): boolean {
    return this.attached;
  }
  sendCommand(): Promise<unknown> {
    return Promise.resolve({});
  }
}

describe("the agent's hold on a tab", () => {
  it("leaves no listener behind, and drops what it learned, when the tab is given up", async () => {
    const cdp = new FakeDebugger();
    const contents = { debugger: cdp, loadURL: () => Promise.resolve(), isDestroyed: () => false } as unknown as WebContents;
    const discard = vi.spyOn(CdpDriver.prototype, "discard");
    const control = controlTab(contents, { isListed: () => false, isAd: () => false }, () => undefined, false);
    await vi.waitFor(() => {
      expect(cdp.attached).toBe(true);
    });
    expect(cdp.listenerCount("message")).toBeGreaterThan(0);

    control.release();
    await vi.waitFor(() => {
      expect(cdp.attached).toBe(false);
    });
    expect(cdp.eventNames()).toEqual([]);
    expect(discard).toHaveBeenCalledOnce();
  });
});
