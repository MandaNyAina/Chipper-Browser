/**
 * The Ghostery side of the ad engine: builds a matcher from a cached serialized engine or from
 * downloaded lists. Kept apart from `ad-engine.ts` (state, timing, fail-closed policy) so that
 * policy can be unit tested with fakes, without Electron or the real filter lists.
 */

import { ElectronBlocker, Request, fromElectronDetails, type Fetch } from "@ghostery/adblocker-electron";
import type { OnBeforeRequestListenerDetails } from "electron";

/** What the ad engine asks of a compiled filter set. A method may throw: the caller blocks. */
export interface AdMatcher {
  /** Whether the engine wants this network request blocked. */
  blocksRequest(details: OnBeforeRequestListenerDetails): boolean;
  /** Whether the engine's rules list a popup to `url` opened by a page of `sourceUrl`. */
  blocksPopup(url: string, sourceUrl: string): boolean;
}

/** A matcher plus the bytes to cache for the next start. */
export interface BuiltMatcher {
  readonly matcher: AdMatcher;
  readonly serialized: Uint8Array;
}

/** Where matchers come from. */
export interface AdSource {
  /** Restores a matcher from a cached serialized engine; throws if the bytes are not one. */
  fromCache(bytes: Uint8Array): AdMatcher;
  /** Downloads the lists with `fetch` and compiles them (CPU heavy, see README). */
  download(fetch: Fetch): Promise<BuiltMatcher>;
}

function wrap(blocker: ElectronBlocker): AdMatcher {
  return {
    blocksRequest: (details) => blocker.match(fromElectronDetails(details)).match,
    blocksPopup: (url, sourceUrl) => blocker.match(Request.fromRawDetails({ url, sourceUrl, type: "main_frame" })).match,
  };
}

/** The real source: Ghostery's prebuilt "ads and tracking" lists. */
export const ghosterySource: AdSource = {
  fromCache: (bytes) => wrap(ElectronBlocker.deserialize(bytes)),
  download: async (fetch) => {
    const blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking(fetch);
    return { matcher: wrap(blocker), serialized: blocker.serialize() };
  },
};
