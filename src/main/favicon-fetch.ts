/** Downloads a page's icon and turns it into the small PNG data URL the tab strip shows. */

import { nativeImage, net } from "electron";
import { isAcceptableIconUrl, pngDataUrl } from "../shared/favicon";
import { fetchCapped } from "./capped-fetch";

/** Largest favicon downloaded, in bytes. */
export const MAX_FAVICON_BYTES = 512 * 1024;
/** Time allowed to download a favicon. */
export const FAVICON_TIMEOUT_MS = 5000;

/**
 * Downloads an icon (no credentials, size and time capped, the body read as a counted stream)
 * and returns it as a 32 px PNG data URL, or `null` for anything unusable.
 */
export async function fetchIcon(url: string): Promise<string | null> {
  try {
    const bytes = await fetchCapped((target, init) => net.fetch(target, init), url, {
      maxBytes: MAX_FAVICON_BYTES,
      timeoutMs: FAVICON_TIMEOUT_MS,
      acceptFinalUrl: isAcceptableIconUrl,
    });
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) {
      return null;
    }
    return pngDataUrl(image.resize({ width: 32, height: 32, quality: "best" }).toPNG());
  } catch {
    // An icon is decoration: a failed download is simply no icon.
    return null;
  }
}
