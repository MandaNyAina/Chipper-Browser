/** The agent's hold on a tab made for it: its driver, and which input in the tab is its own. */

import type { WebContents } from "electron";
import { type BrowserDriver, CdpDriver, Refusal } from "./driver";
import { OwnInputs } from "./own-inputs";
import { PendingRequests } from "./requests";

export interface AgentControl {
  readonly driver: BrowserDriver;
  readonly inputs: OwnInputs;
  readonly requests: PendingRequests;
  /** Loads an address in the tab. Fails when it is blocked, or does not load. */
  load(url: string): Promise<void>;
  /** Gives the tab up: the page is no longer driven, nor told that it has the focus. */
  release(): void;
}

/**
 * Takes control of `contents`, which must be a tab made for the agent, never one of the user's.
 * `isListed` is the user's blocklist, `pressed` is called for each press the agent sends.
 */
export function controlTab(contents: WebContents, isListed: (url: string) => boolean, pressed: () => void): AgentControl {
  const cdp = contents.debugger;
  const inputs = new OwnInputs(pressed);
  const requests = new PendingRequests();
  cdp.on("message", (_event, method: string, params: unknown, sessionId: string | undefined) => {
    requests.onEvent(method, params, sessionId ?? "");
  });
  // An empty view does not answer: it needs a page before focus emulation.
  const ready = contents.loadURL("about:blank").then(async () => {
    cdp.attach("1.3");
    // A page that knows it is in the background may not react to what the agent does.
    await cdp.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Only which requests are under way: no answer is kept.
    await cdp.sendCommand("Network.enable", { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
  });
  ready.catch(() => undefined); // Told by the first command, which waits for it.

  const load = async (url: string): Promise<void> => {
    await ready;
    if (isListed(url)) {
      throw new Refusal("this site is on the user's blocklist");
    }
    await contents.loadURL(url);
  };
  const driver = new CdpDriver(
    {
      send: async (method, params = {}, sessionId) => {
        await ready;
        return inputs.during(method, params, () => cdp.sendCommand(method, params, sessionId) as Promise<unknown>);
      },
      onEvent: (listener) => {
        cdp.on("message", (_event, method: string, params: unknown, sessionId: string | undefined) => {
          listener(method, params, sessionId ?? "");
        });
      },
    },
    {
      load,
      url: () => (contents.isDestroyed() ? "" : contents.getURL()),
      title: () => (contents.isDestroyed() ? "" : contents.getTitle()),
      crash: () => crash(contents),
    },
  );
  const release = (): void => {
    // After the start: a tab let go of before that would be attached to for good.
    void ready
      .catch(() => undefined)
      .then(() => {
        if (!contents.isDestroyed() && cdp.isAttached()) {
          cdp.detach();
        }
      });
  };
  return { driver, inputs, requests, load, release };
}

/** Settles once the page's process is gone, at once when it already is. */
function crash(contents: WebContents): Promise<void> {
  if (contents.isDestroyed() || contents.isCrashed()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    contents.once("render-process-gone", () => {
      resolve();
    });
    contents.once("destroyed", () => {
      resolve();
    });
    contents.forcefullyCrashRenderer();
  });
}
