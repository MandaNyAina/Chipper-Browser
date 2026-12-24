import type { OnBeforeRequestListenerDetails } from "electron";
import { describe, expect, it } from "vitest";
import { RequestFilter } from "./request-filter";

type Respond = (response: { cancel: boolean }) => void;
type Listener = (details: OnBeforeRequestListenerDetails, respond: Respond) => void;

function details(url: string, resourceType = "xhr", webContentsId = 7): OnBeforeRequestListenerDetails {
  return { id: 1, url, resourceType, webContents: { id: webContentsId } } as unknown as OnBeforeRequestListenerDetails;
}

type Fence = ConstructorParameters<typeof RequestFilter>[3];

function setup(options: { listed?: (url: URL) => boolean; ads?: (details: OnBeforeRequestListenerDetails) => boolean; fence?: Fence } = {}) {
  const blocked: [number, string][] = [];
  const filter = new RequestFilter(
    { isBlocked: options.listed ?? (() => false) },
    { shouldBlock: options.ads ?? (() => false) },
    (id, url) => blocked.push([id, url]),
    options.fence,
  );
  let listener: Listener | null = null;
  const events: Record<string, (details: never) => void> = {};
  filter.attach({
    webRequest: {
      onBeforeRequest: (handler: Listener) => {
        listener = handler;
      },
      onBeforeRedirect: (handler: (details: never) => void) => {
        events.redirect = handler;
      },
      onCompleted: (handler: (details: never) => void) => {
        events.completed = handler;
      },
      onErrorOccurred: (handler: (details: never) => void) => {
        events.error = handler;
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
  const emit = (name: "redirect" | "completed" | "error", event: object): void => {
    events[name]?.(event as never);
  };
  return { filter, blocked, run, emit };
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

  it("cancels a request whose URL does not parse, since the blocklist cannot judge it", () => {
    expect(setup().run(details("not a url"))).toBe(true);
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

describe("RequestFilter and the agent's tabs", () => {
  const seen: unknown[] = [];
  const fenced = (): ReturnType<typeof setup> => {
    seen.length = 0;
    return setup({
      fence: (id, attempt) => {
        seen.push([id, attempt]);
        return !attempt.url.startsWith("https://evil.test");
      },
    });
  };
  const request = (url: string, resourceType: string): OnBeforeRequestListenerDetails =>
    ({ id: 5, url, method: "GET", resourceType, webContents: { id: 7 } }) as unknown as OnBeforeRequestListenerDetails;

  it("cancels a page load that the fence holds back, without calling it blocked", () => {
    const { run, blocked } = fenced();
    expect(run(request("https://evil.test/", "mainFrame"))).toBe(true);
    expect(blocked).toEqual([]);
    expect(seen).toEqual([[7, { url: "https://evil.test/", method: "GET", isMainFrame: true, redirectedFrom: null }]]);
  });

  it("tells where a redirect hop comes from, until the request ends", () => {
    const { run, emit } = fenced();
    emit("redirect", { id: 5, url: "https://bank.test/out" });
    run(request("https://evil.test/", "subFrame"));
    emit("completed", { id: 5 });
    run(request("https://evil.test/", "subFrame"));
    expect(seen).toMatchObject([[7, { isMainFrame: false, redirectedFrom: "https://bank.test/out" }], [7, { redirectedFrom: null }]]);
  });

  it("only asks about documents", () => {
    const { run } = fenced();
    for (const type of ["xhr", "image", "script"]) {
      expect(run(request("https://evil.test/a", type))).toBe(false);
    }
    expect(seen).toEqual([]);
  });

  it("cancels when the fence fails", () => {
    const { run } = setup({
      fence: () => {
        throw new Error("broken");
      },
    });
    expect(run(request("https://a.test/", "mainFrame"))).toBe(true);
  });
});
