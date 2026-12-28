/**
 * Ad and tracker blocking: wraps the filter engine behind a small interface and keeps its
 * compiled lists in a cache file, refreshed once a day.
 *
 * Network blocking only (no cosmetic filtering): same scope as the Rust version.
 *
 * Failure policy (fail closed):
 * - while the engine is loading, every web request and popup is refused (as the Rust app does):
 *   the start waits for the cache, and a normal start never sees this state;
 * - after {@link LOAD_TIMEOUT_MS} without an engine, or when no list can be had, the browser
 *   runs with the user's own blocklist only and the page says so; a result that arrives late
 *   still replaces that state;
 * - an engine that throws while matching blocks the request;
 * - a cache older than a day is still used (a stale list beats none) while a download runs.
 */

import { stat } from "node:fs/promises";
import type { OnBeforeRequestListenerDetails } from "electron";
import type { Fetch } from "@ghostery/adblocker-electron";
import { DownloadError, fetchCapped, type FetchFunction } from "./capped-fetch";
import { errorCode, readCappedBuffer, writeAtomic } from "./fs-util";
import { ghosterySource, type AdMatcher, type AdSource } from "./ad-source";

/** How long a downloaded list is trusted before it is downloaded again. */
export const LIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** How long the engine may stay loading (refusing web requests) before it gives up waiting. */
export const LOAD_TIMEOUT_MS = 5000;
/** Largest cache file read, in bytes. */
export const MAX_CACHE_BYTES = 64 * 1024 * 1024;
/** Largest single list downloaded, in bytes. */
export const MAX_LIST_BYTES = 32 * 1024 * 1024;
/** Time allowed for one list download, in milliseconds. */
export const LIST_TIMEOUT_MS = 30_000;
/** Wait before retrying a failed refresh; it doubles with every failure. */
export const RETRY_BASE_MS = 60_000;
/** Longest wait between two refresh attempts after failures. */
export const RETRY_MAX_MS = 6 * 60 * 60 * 1000;

/** State of the list, as the blocklist page names it. */
export type AdListState = "active" | "failed" | "pending";

/** What the blocklist page shows about the ad lists. */
export interface AdListsInfo {
  readonly lists: readonly {
    readonly id: string;
    readonly name: string;
    readonly state: AdListState;
    readonly updated?: number;
    readonly error?: string;
  }[];
}

/** Delay before the next refresh after `failures` failures in a row (exponential, capped). */
export function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
}

/** Tunables, replaced by tests. */
export interface AdEngineOptions {
  readonly source?: AdSource;
  readonly fetch?: FetchFunction;
  readonly loadTimeoutMs?: number;
}

/** The ad engine. Create it, `await start()`, then ask `shouldBlock`. */
export class AdEngine {
  /** Settles when the engine no longer refuses everything: it is active, or runs without the lists. */
  readonly ready: Promise<void>;
  private markReady: () => void = () => undefined;
  private matcher: AdMatcher | null = null;
  private state: AdListState = "pending";
  private updated: number | undefined;
  private failure: string | undefined;
  private failures = 0;
  private refreshing = false;
  private stopped = false;
  private loadTimer: NodeJS.Timeout | null = null;
  private refreshTimer: NodeJS.Timeout | null = null;
  private readonly source: AdSource;
  private readonly fetchImpl: FetchFunction;
  private readonly loadTimeoutMs: number;

  /**
   * @param cacheFile where the compiled engine is kept
   * @param onError called (with no user data in it) when the lists could not be loaded or matched
   * @param options tunables for tests
   */
  constructor(
    private readonly cacheFile: string,
    private readonly onError: (error: unknown) => void,
    options: AdEngineOptions = {},
  ) {
    this.ready = new Promise((resolve) => {
      this.markReady = resolve;
    });
    this.source = options.source ?? ghosterySource;
    this.fetchImpl = options.fetch ?? fetch;
    this.loadTimeoutMs = options.loadTimeoutMs ?? LOAD_TIMEOUT_MS;
  }

  /**
   * Starts the engine and resolves once the *cache* was tried (a few ms): with a cache the
   * engine is active when this resolves. Without one the download runs in the background, the
   * engine refuses web requests until it ends or {@link LOAD_TIMEOUT_MS} passes.
   */
  async start(): Promise<void> {
    this.loadTimer = setTimeout(() => {
      this.loadTimer = null;
      if (this.state === "pending") {
        this.state = "failed";
        this.failure = "The lists took too long to load.";
        this.markReady();
        this.onError(new DownloadError("ad lists: load timed out, running without them"));
      }
    }, this.loadTimeoutMs);
    this.loadTimer.unref();
    const age = await this.loadCache();
    if (age === null || age >= LIST_MAX_AGE_MS) {
      // No usable cache, or a stale one already serving: download in the background.
      void this.refresh();
    } else {
      this.scheduleRefresh(Math.max(RETRY_BASE_MS, LIST_MAX_AGE_MS - age));
    }
  }

  /** Stops the timers (shutdown, tests). */
  stop(): void {
    this.stopped = true;
    for (const timer of [this.loadTimer, this.refreshTimer]) {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    this.loadTimer = null;
    this.refreshTimer = null;
  }

  /**
   * Whether the engine wants `details` blocked. Call it for web requests only. While loading it
   * refuses, and a throwing engine blocks (fail closed).
   */
  shouldBlock(details: OnBeforeRequestListenerDetails): boolean {
    return this.ask(() => this.matcher?.blocksRequest(details) ?? false);
  }

  /**
   * Whether the engine's popup rules list `url`, requested by a page of `sourceUrl`.
   * Refuses while loading and when the engine throws.
   */
  shouldBlockPopup(url: string, sourceUrl: string): boolean {
    return this.ask(() => this.matcher?.blocksPopup(url, sourceUrl) ?? false);
  }

  /** What the blocklist page shows. */
  info(): AdListsInfo {
    return {
      lists: [
        {
          id: "ghostery-ads-tracking",
          name: "Ads and trackers (Ghostery)",
          state: this.state,
          ...(this.updated === undefined ? {} : { updated: this.updated }),
          ...(this.failure === undefined ? {} : { error: this.failure }),
        },
      ],
    };
  }

  private ask(question: () => boolean): boolean {
    if (this.matcher === null) {
      return this.state === "pending";
    }
    try {
      return question();
    } catch (error) {
      this.onError(error);
      return true;
    }
  }

  /** Installs the cached engine, whatever its age. Resolves to its age, or `null` if unusable. */
  private async loadCache(): Promise<number | null> {
    try {
      const bytes = await readCappedBuffer(this.cacheFile, MAX_CACHE_BYTES);
      if (bytes === null) {
        return null;
      }
      const matcher = this.source.fromCache(bytes);
      const written = await this.cacheWrittenAt();
      this.install(matcher, written);
      return written === undefined ? LIST_MAX_AGE_MS : Math.max(0, Date.now() - written * 1000);
    } catch (error) {
      // A damaged or unreadable cache is replaced by a download: report the code, not the path.
      this.onError(new DownloadError(`ad lists: the cache was not usable (${errorCode(error)})`, { cause: error }));
      return null;
    }
  }

  private install(matcher: AdMatcher, updated: number | undefined): void {
    this.matcher = matcher;
    this.state = "active";
    this.markReady();
    this.updated = updated;
    this.failure = undefined;
    this.failures = 0;
  }

  /** Downloads the lists and swaps the engine on success; on failure schedules a retry. */
  private async refresh(): Promise<void> {
    if (this.refreshing || this.stopped) {
      return;
    }
    this.refreshing = true;
    try {
      const built = await this.source.download(this.listFetch);
      await writeAtomic(this.cacheFile, built.serialized).catch((error: unknown) => {
        // The engine works without its cache file: the next start just downloads again.
        this.onError(new DownloadError(`ad lists: the cache could not be saved (${errorCode(error)})`, { cause: error }));
      });
      this.install(built.matcher, Math.floor(Date.now() / 1000));
      this.scheduleRefresh(LIST_MAX_AGE_MS);
    } catch (error) {
      this.failures += 1;
      if (this.matcher === null) {
        this.state = "failed";
        this.markReady();
      }
      this.failure = "The lists could not be downloaded.";
      this.onError(error);
      this.scheduleRefresh(retryDelayMs(this.failures));
    } finally {
      this.refreshing = false;
    }
  }

  private scheduleRefresh(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, delayMs);
    this.refreshTimer.unref();
  }

  /** The lists' `fetch`: HTTPS only, with a time limit and a size cap per list. */
  private readonly listFetch: Fetch = async (url) => {
    if (!url.startsWith("https://")) {
      throw new DownloadError("ad lists are downloaded over HTTPS only");
    }
    const bytes = await fetchCapped(this.fetchImpl, url, {
      maxBytes: MAX_LIST_BYTES,
      timeoutMs: LIST_TIMEOUT_MS,
      // A redirect to plain HTTP would hand the lists to anyone on the path.
      acceptFinalUrl: (final) => final.startsWith("https://"),
    });
    return {
      text: () => Promise.resolve(bytes.toString("utf8")),
      arrayBuffer: () => Promise.resolve(new Uint8Array(bytes).buffer),
      json: () => Promise.resolve(JSON.parse(bytes.toString("utf8")) as unknown),
    };
  };

  /** When the cache was written, in seconds since the epoch (what the page shows). */
  private async cacheWrittenAt(): Promise<number | undefined> {
    try {
      return Math.floor((await stat(this.cacheFile)).mtimeMs / 1000);
    } catch {
      return undefined;
    }
  }
}
