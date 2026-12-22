/**
 * Ad and tracker blocking: wraps the Ghostery engine behind a small interface and keeps its
 * filter lists in a cache file, refreshed once a day.
 *
 * Network blocking only (no cosmetic filtering): same scope as the Rust version.
 *
 * Failure policy: a list that cannot be downloaded leaves the browser running with the
 * user's own blocklist only, and the state is shown on the blocklist page. An engine that
 * throws while matching blocks the request (fail closed) rather than letting it through.
 */

import { readFile, stat, writeFile } from "node:fs/promises";
import { ElectronBlocker, Request, fromElectronDetails } from "@ghostery/adblocker-electron";
import type { OnBeforeRequestListenerDetails } from "electron";

/** How long a downloaded list is trusted before it is downloaded again. */
export const LIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** State of the list, as the blocklist page names it. */
export type AdListState = "active" | "failed" | "pending" | "off";

/** What the blocklist page shows about the ad lists. */
export interface AdListsInfo {
  readonly lists: readonly {
    readonly id: string;
    readonly name: string;
    readonly state: AdListState;
    readonly bytes?: number;
    readonly updated?: number;
    readonly error?: string;
  }[];
  readonly starter: boolean;
  readonly droppedRules: number;
}

/** The ad engine. Create it, `start()` it in the background, then ask `shouldBlock`. */
export class AdEngine {
  private blocker: ElectronBlocker | null = null;
  private state: AdListState = "pending";
  private updated: number | undefined;
  private failure: string | undefined;

  /**
   * @param cacheFile where the downloaded engine is kept
   * @param onError called when the lists could not be loaded
   */
  constructor(
    private readonly cacheFile: string,
    private readonly onError: (error: unknown) => void,
  ) {}

  /** Loads the lists: from the cache while it is fresh, else downloaded (over HTTPS). */
  async start(): Promise<void> {
    try {
      this.blocker = await this.load(true);
    } catch (freshError) {
      try {
        // The download failed: a stale cache is better than no list at all.
        this.blocker = await this.load(false);
      } catch {
        this.state = "failed";
        this.failure = freshError instanceof Error ? freshError.message : "download failed";
        this.onError(freshError);
        return;
      }
    }
    this.state = "active";
    this.updated = await this.cacheAge();
  }

  /** Whether the engine wants `details` blocked. A throwing engine blocks (fail closed). */
  shouldBlock(details: OnBeforeRequestListenerDetails): boolean {
    if (this.blocker === null) {
      return false;
    }
    try {
      return this.blocker.match(fromElectronDetails(details)).match;
    } catch (error) {
      this.onError(error);
      return true;
    }
  }

  /**
   * Whether the engine's popup rules list `url`, requested by a page of `sourceUrl`.
   * A throwing engine refuses the popup (fail closed).
   */
  shouldBlockPopup(url: string, sourceUrl: string): boolean {
    if (this.blocker === null) {
      return false;
    }
    try {
      return this.blocker.match(Request.fromRawDetails({ url, sourceUrl, type: "main_frame" })).match;
    } catch (error) {
      this.onError(error);
      return true;
    }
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
      starter: false,
      droppedRules: 0,
    };
  }

  private load(requireFresh: boolean): Promise<ElectronBlocker> {
    return ElectronBlocker.fromPrebuiltAdsAndTracking(fetch, {
      path: this.cacheFile,
      read: async (path) => {
        if (requireFresh && (await this.ageMs(path)) > LIST_MAX_AGE_MS) {
          throw new Error("the cached lists are stale");
        }
        return readFile(path);
      },
      write: writeFile,
    });
  }

  private async ageMs(path: string): Promise<number> {
    try {
      return Date.now() - (await stat(path)).mtimeMs;
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }

  /** When the cache was written, in seconds since the epoch (what the page shows). */
  private async cacheAge(): Promise<number | undefined> {
    try {
      return Math.floor((await stat(this.cacheFile)).mtimeMs / 1000);
    } catch {
      return undefined;
    }
  }
}
