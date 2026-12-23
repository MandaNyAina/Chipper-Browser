/** The agent's hold on a tab made for it: its driver, and which input in the tab is its own. */

import type { WebContents } from "electron";
import { isAllowedTarget } from "../../shared/agent-policy";
import { type BrowserDriver, CdpDriver, Refusal } from "./driver";
import { OwnInputs } from "./own-inputs";
import { MAX_BODY_BYTES } from "./request-recorder";
import { PendingRequests } from "./requests";

export interface AgentControl {
  readonly driver: BrowserDriver;
  readonly inputs: OwnInputs;
  readonly requests: PendingRequests;
  /** Loads an address in the tab. Fails when it is blocked, or does not load. */
  load(url: string): Promise<void>;
  /** While the user has the tab, nothing that it sends or gets is recorded. */
  hold(on: boolean): void;
  /** Gives the tab up: the page is no longer driven, nor told that it has the focus. */
  release(): void;
}

/** Kept by the browser until the recorder asks, right after an answer ended. More than it keeps itself. */
const BUFFERS = { maxTotalBufferSize: 16 * 1024 * 1024, maxResourceBufferSize: 2 * 1024 * 1024, maxPostDataSize: MAX_BODY_BYTES };

/**
 * Takes control of `contents`, which must be a tab made for the agent, never one of the user's.
 * `isListed` is the user's blocklist, `pressed` is called for each press the agent sends.
 * `allowLoopback`: tests only, the agent may see what is on this computer.
 */
export function controlTab(contents: WebContents, isListed: (url: string) => boolean, pressed: () => void, allowLoopback: boolean): AgentControl {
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
    // Which requests are under way, and what the page sends and gets (`request-recorder`).
    await cdp.sendCommand("Network.enable", BUFFERS);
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
    {
      cookies: () => contents.session.cookies.get({}),
      isAllowed: (url) => URL.canParse(url) && isAllowedTarget(new URL(url), allowLoopback),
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
  const hold = (on: boolean): void => {
    driver.hold(on);
  };
  return { driver, inputs, requests, load, hold, release };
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
