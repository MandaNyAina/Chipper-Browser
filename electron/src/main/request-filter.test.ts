import type { OnBeforeRequestListenerDetails } from "electron";
import { describe, expect, it } from "vitest";
import { RequestFilter } from "./request-filter";

type Respond = (response: { cancel: boolean }) => void;
type Listener = (details: OnBeforeRequestListenerDetails, respond: Respond) => void;

function details(url: string, resourceType = "xhr", webContentsId = 7): OnBeforeRequestListenerDetails {
  return { id: 1, url, resourceType, webContents: { id: webContentsId } } as unknown as OnBeforeRequestListenerDetails;
}

function setup(options: { listed?: (url: URL) => boolean; ads?: (details: OnBeforeRequestListenerDetails) => boolean } = {}) {
  const blocked: [number, string][] = [];
  const filter = new RequestFilter(
    { isBlocked: options.listed ?? (() => false) },
    { shouldBlock: options.ads ?? (() => false) },
    (id, url) => blocked.push([id, url]),
  );
  let listener: Listener | null = null;
  filter.attach({
    webRequest: {
      onBeforeRequest: (handler: Listener) => {
        listener = handler;
      },
    } as never,
  });
  const run = (request: OnBeforeRequestListenerDetails): boolean => {
    const answer: { cancel: boolean | null } = { cancel: null };
    listener?.(request, (response) => {
      answer.cancel = response.cancel;
    });
    if (answer.cancel === null) {
      throw new Error("the filter never answered");
    }
    return answer.cancel;
  };
  return { filter, blocked, run };
}

describe("RequestFilter", () => {
  it("lets an ordinary web request through", () => {
    expect(setup().run(details("https://fine.example/a.js"))).toBe(false);
  });

  it("cancels what the user's blocklist lists, without asking the ad engine", () => {
    let asked = false;
    const { run } = setup({
      listed: (url) => url.hostname === "bad.example",
      ads: () => {
        asked = true;
        return false;
      },
    });
    expect(run(details("https://bad.example/x"))).toBe(true);
    expect(asked).toBe(false);
  });

  it("cancels what the ad engine wants blocked", () => {
    expect(setup({ ads: () => true }).run(details("https://ads.example/x"))).toBe(true);
  });

  it("never touches chipper:, data: and blob: requests", () => {
    const { run } = setup({ listed: () => true, ads: () => true });
    for (const url of ["chipper://home/", "data:text/html,x", "blob:https://a.example/1"]) {
      expect(run(details(url))).toBe(false);
    }
  });

  it("answers a request whose URL does not parse by letting Chromium refuse it", () => {
    expect(setup({ listed: () => true }).run(details("not a url"))).toBe(false);
  });

  it("cancels, rather than hangs, when the blocklist throws", () => {
    const { run } = setup({
      listed: () => {
        throw new Error("boom");
      },
    });
    expect(run(details("https://a.example/"))).toBe(true);
  });

  it("reports a cancelled main-frame navigation, and only that", () => {
    const { run, blocked } = setup({ ads: () => true });
    run(details("https://ads.example/script.js", "script"));
    expect(blocked).toEqual([]);
    run(details("https://ads.example/landing", "mainFrame", 9));
    expect(blocked).toEqual([[9, "https://ads.example/landing"]]);
  });

  it("does not report a main-frame navigation it let through", () => {
    const { run, blocked } = setup();
    run(details("https://fine.example/", "mainFrame"));
    expect(blocked).toEqual([]);
  });
});
