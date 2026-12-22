/**
 * Tab favicons: which of a page's icon URLs to fetch, and how a fetched PNG is handed to the
 * toolbar page (a `data:` URL, so the tab strip makes no network request of its own).
 *
 * Ported from `chipper-core::favicon`. Pure: no Electron.
 */

/** Longest icon URL accepted, in bytes (same cap as a recorded history URL). */
export const MAX_ICON_URL_BYTES = 2048;

/**
 * Largest PNG handed to the toolbar, in bytes. A 32x32 icon is far below it; a bigger one is
 * dropped rather than pushed through the UI bridge on every tab update.
 */
export const MAX_ICON_PNG_BYTES = 24 * 1024;

const PNG_MAGIC = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

/** Most icon URLs tried for one page. */
export const MAX_ICON_CANDIDATES = 4;

/**
 * The icon URLs worth fetching, in the page's order: https only (never a plain-text request for
 * a decoration), no userinfo, within {@link MAX_ICON_URL_BYTES}, at most
 * {@link MAX_ICON_CANDIDATES}. `isListed` is the blocklist's answer for a URL, so a listed
 * site's icon is not fetched either. The caller tries them in turn until one works.
 */
export function iconCandidates(urls: Iterable<string>, isListed: (url: string) => boolean): string[] {
  const picked: string[] = [];
  for (const url of urls) {
    if (isFetchableIcon(url) && !isListed(url)) {
      picked.push(url);
      if (picked.length === MAX_ICON_CANDIDATES) {
        break;
      }
    }
  }
  return picked;
}

/** `data:image/png;base64,...` for `png`, or `null` when it is not a PNG or too large. */
export function pngDataUrl(png: Uint8Array): string | null {
  if (png.length > MAX_ICON_PNG_BYTES || !hasPngSignature(png)) {
    return null;
  }
  return `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
}

function isFetchableIcon(url: string): boolean {
  if (new TextEncoder().encode(url).length > MAX_ICON_URL_BYTES) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname !== "" && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return bytes.length >= PNG_MAGIC.length && PNG_MAGIC.every((byte, index) => bytes[index] === byte);
}
