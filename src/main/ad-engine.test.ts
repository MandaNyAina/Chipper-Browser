import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OnBeforeRequestListenerDetails } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdEngine, LIST_MAX_AGE_MS, RETRY_BASE_MS, RETRY_MAX_MS, retryDelayMs, type AdEngineOptions } from "./ad-engine";
import type { AdMatcher, AdSource, BuiltMatcher } from "./ad-source";

let dir: string;
let cache: string;
let errors: unknown[];
let engines: AdEngine[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chipper-ads-"));
  cache = join(dir, "ad-lists.bin");
  errors = [];
  engines = [];
});

afterEach(async () => {
  for (const engine of engines) {
    engine.stop();
  }
  await rm(dir, { recursive: true, force: true });
});

const request = { id: 1, url: "https://ads.example/x.js", resourceType: "script" } as OnBeforeRequestListenerDetails;
const blocksAll: AdMatcher = { blocksRequest: () => true, blocksPopup: () => true };
const blocksNothing: AdMatcher = { blocksRequest: () => false, blocksPopup: () => false };
const throwing: AdMatcher = {
  blocksRequest: () => {
    throw new Error("engine bug");
  },
  blocksPopup: () => {
    throw new Error("engine bug");
  },
};

/** A source whose cache holds the bytes "cached" and whose download is `download`. */
function fakeSource(options: { cached?: AdMatcher; download: () => Promise<BuiltMatcher> }): AdSource {
  return {
    fromCache: () => {
      if (options.cached === undefined) {
        throw new Error("not an engine");
      }
      return options.cached;
    },
    download: options.download,
  };
}

function make(source: AdSource, extra: Partial<AdEngineOptions> = {}): AdEngine {
  const engine = new AdEngine(cache, (error) => errors.push(error), { source, ...extra });
  engines.push(engine);
  return engine;
}

const never = (): Promise<BuiltMatcher> => new Promise(() => undefined);

describe("an engine that is still loading", () => {
  it("refuses every web request and popup (fail closed)", () => {
    const engine = make(fakeSource({ download: never }));
    expect(engine.shouldBlock(request)).toBe(true);
    expect(engine.shouldBlockPopup("https://a.example/", "https://b.example/")).toBe(true);
    expect(engine.info().lists[0]?.state).toBe("pending");
  });

  it("gives up waiting after the load timeout, warns, and lets requests through", async () => {
    const engine = make(fakeSource({ download: never }), { loadTimeoutMs: 20 });
    await engine.start();
    await vi.waitFor(() => {
      expect(engine.info().lists[0]?.state).toBe("failed");
    });
    expect(engine.shouldBlock(request)).toBe(false);
    expect(errors).toHaveLength(1);
  });

  it("still takes a result that arrives after the timeout", async () => {
    let finish: (built: BuiltMatcher) => void = () => undefined;
    const late = new Promise<BuiltMatcher>((resolve) => {
      finish = resolve;
    });
    const engine = make(fakeSource({ download: () => late }), { loadTimeoutMs: 10 });
    await engine.start();
    await vi.waitFor(() => {
      expect(engine.info().lists[0]?.state).toBe("failed");
    });
    finish({ matcher: blocksAll, serialized: Uint8Array.of(1) });
    await vi.waitFor(() => {
      expect(engine.info().lists[0]?.state).toBe("active");
    });
    expect(engine.shouldBlock(request)).toBe(true);
  });
});

describe("ready", () => {
  it.each([
    ["the lists are there", () => Promise.resolve({ matcher: blocksNothing, serialized: new Uint8Array() })],
    ["they cannot be had", () => Promise.reject(new Error("offline"))],
    ["they take too long", never],
  ])("settles when %s, and no request is refused for loading then", async (_name, download) => {
    const engine = make(fakeSource({ download }), { loadTimeoutMs: 50 });
    let isReady = false;
    void engine.ready.then(() => { isReady = true; });
    await Promise.resolve();
    expect(isReady).toBe(false);
    await engine.start();
    await engine.ready;
    expect(engine.shouldBlock(request)).toBe(false);
  });
});

describe("a ready engine", () => {
  it("answers from the engine", async () => {
    await writeFile(cache, "cached");
    const engine = make(fakeSource({ cached: blocksNothing, download: never }));
    await engine.start();
    expect(engine.info().lists[0]?.state).toBe("active");
    expect(engine.shouldBlock(request)).toBe(false);
  });

  it("blocks a request when the engine throws, and reports it", async () => {
    await writeFile(cache, "cached");
    const engine = make(fakeSource({ cached: throwing, download: never }));
    await engine.start();
    expect(engine.shouldBlock(request)).toBe(true);
    expect(engine.shouldBlockPopup("https://a.example/", "https://b.example/")).toBe(true);
    expect(errors).toHaveLength(2);
  });
});

describe("the cache and the download", () => {
  it("a stale cache is used at once when the download fails", async () => {
    await writeFile(cache, "cached");
    const old = new Date(Date.now() - 3 * LIST_MAX_AGE_MS);
    await utimes(cache, old, old);
    const engine = make(
      fakeSource({ cached: blocksAll, download: () => Promise.reject(new Error("offline")) }),
    );
    await engine.start();
    expect(engine.shouldBlock(request)).toBe(true);
    await vi.waitFor(() => {
      expect(errors).toHaveLength(1);
    });
    expect(engine.info().lists[0]?.state).toBe("active");
  });

  it("a fresh cache is used without any download", async () => {
    await writeFile(cache, "cached");
    const download = vi.fn(never);
    await make(fakeSource({ cached: blocksAll, download })).start();
    expect(download).not.toHaveBeenCalled();
  });

  it("with no cache the lists are downloaded, installed and cached with mode 0600", async () => {
    const engine = make(fakeSource({ download: () => Promise.resolve({ matcher: blocksAll, serialized: Uint8Array.of(1, 2, 3) }) }));
    await engine.start();
    await vi.waitFor(() => {
      expect(engine.info().lists[0]?.state).toBe("active");
    });
    expect(new Uint8Array(await readFile(cache))).toEqual(Uint8Array.of(1, 2, 3));
    expect((await stat(cache)).mode & 0o777).toBe(0o600);
    expect(engine.shouldBlock(request)).toBe(true);
  });

  it("a cache that is not an engine is replaced by a download", async () => {
    await writeFile(cache, "garbage");
    const engine = make(fakeSource({ download: () => Promise.resolve({ matcher: blocksNothing, serialized: Uint8Array.of(9) }) }));
    await engine.start();
    await vi.waitFor(() => {
      expect(engine.info().lists[0]?.state).toBe("active");
    });
    expect(errors).toHaveLength(1);
  });

  it("with no cache and a failed download the state is failed, not open-and-silent", async () => {
    const engine = make(fakeSource({ download: () => Promise.reject(new Error("offline")) }));
    await engine.start();
    await vi.waitFor(() => {
      expect(engine.info().lists[0]?.state).toBe("failed");
    });
    expect(engine.info().lists[0]?.error).toBeDefined();
    expect(errors.length).toBeGreaterThan(0);
  });

  it("the page's error text carries no URL or path", async () => {
    const engine = make(fakeSource({ download: () => Promise.reject(new Error("https://x.example/list failed")) }));
    await engine.start();
    await vi.waitFor(() => {
      expect(engine.info().lists[0]?.state).toBe("failed");
    });
    expect(engine.info().lists[0]?.error).not.toContain("x.example");
  });
});

describe("retryDelayMs", () => {
  it("doubles with every failure and stops at the cap", () => {
    expect(retryDelayMs(1)).toBe(RETRY_BASE_MS);
    expect(retryDelayMs(2)).toBe(2 * RETRY_BASE_MS);
    expect(retryDelayMs(3)).toBe(4 * RETRY_BASE_MS);
    expect(retryDelayMs(50)).toBe(RETRY_MAX_MS);
  });
});
