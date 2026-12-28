/** The agent's hold on a tab made for it: its driver, and which input in the tab is its own. */

import type { WebContents } from "electron";
import { isAllowedTarget } from "../../shared/agent-policy";
import type { Reach } from "../../shared/agent-types";
import type { Viewport } from "../../shared/library";
import { renewConnections } from "./connections";
import { type BrowserDriver, CdpDriver, type DriverOptions, Refusal } from "./driver";
import { OwnInputs } from "./own-inputs";
import { MAX_BODY_BYTES } from "./request-recorder";
import { PendingRequests } from "./requests";

export interface AgentControl {
  readonly driver: BrowserDriver;
  readonly inputs: OwnInputs;
  readonly requests: PendingRequests;
  /** Loads an address in the tab. Fails when it is blocked, or does not load. */
  load(url: string): Promise<void>;
  /** Gives the page this size, one pixel for each CSS pixel, whatever that of its view and the screen. */
  resize(size: Viewport): Promise<void>;
  /** While the user has the tab, nothing that it sends or gets is recorded. */
  hold(on: boolean): void;
  /**
   * Stops the request that the agent sends, if any, and lets it send no other. To be waited for before
   * the tab closes: what DevTools holds back would leave with it. `null`: nothing is on its way.
   */
  stopSending(): Promise<void> | null;
  /** Gives the tab up: the page is no longer driven, nor told that it has the focus. */
  release(): void;
}

/** What keeps the browser from fetching an address. */
export interface Filters {
  /** Whether the user's blocklist has it. */
  readonly isListed: (url: string) => boolean;
  /** Whether the ad engine blocks it when a page fetches it. */
  readonly isAd: (url: string, pageUrl: string) => boolean;
}

/** Kept by the browser until the recorder asks, right after an answer ended. More than it keeps itself. */
const BUFFERS = { maxTotalBufferSize: 16 * 1024 * 1024, maxResourceBufferSize: 2 * 1024 * 1024, maxPostDataSize: MAX_BODY_BYTES };

/**
 * Takes control of `contents`, which must be a tab made for the agent, never one of the user's.
 * `pressed` is called for each press the agent sends.
 * `allowLoopback`: see {@link Reach}.
 */
export function controlTab(contents: WebContents, { isListed, isAd }: Filters, pressed: () => void, allowLoopback: Reach, options: DriverOptions = {}): AgentControl {
  const cdp = contents.debugger;
  const inputs = new OwnInputs(pressed);
  const requests = new PendingRequests();
  /** Each takes one listener off the debugger, which lives on when the tab is given back to the user. */
  const unsubscribe: (() => void)[] = [];
  const onMessage = (listener: (method: string, params: unknown, sessionId: string) => void): void => {
    const added = (_event: unknown, method: string, params: unknown, sessionId: string | undefined): void => {
      listener(method, params, sessionId ?? "");
    };
    cdp.on("message", added);
    unsubscribe.push(() => cdp.off("message", added));
  };
  onMessage((method, params, sessionId) => {
    requests.onEvent(method, params, sessionId);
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
        onMessage(listener);
        // As DevTools names it: Electron does not tell it as a message.
        const onDetach = (_event: unknown, reason: string): void => {
          listener("Inspector.detached", { reason }, "");
        };
        cdp.on("detach", onDetach);
        unsubscribe.push(() => cdp.off("detach", onDetach));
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
      blocks: (url, pageUrl) => (isListed(url) ? "blocklist" : isAd(url, pageUrl) ? "ads" : null),
      renewConnections: () => renewConnections(contents.session),
    },
    options,
  );
  const resize = async ({ width, height }: Viewport): Promise<void> => {
    await ready;
    await cdp.sendCommand("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  };
  const release = (): void => {
    // After the start: a tab let go of before that would be attached to for good.
    void ready
      .then(() => driver.network.stop())
      .catch(() => undefined)
      .then(() => {
        if (!contents.isDestroyed() && cdp.isAttached()) {
          cdp.detach();
        }
        unsubscribe.splice(0).forEach((off) => {
          off();
        });
        driver.discard();
      });
  };
  const hold = (on: boolean): void => {
    driver.hold(on);
  };
  return { driver, inputs, requests, load, resize, hold, stopSending: () => driver.network.stop(), release };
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
