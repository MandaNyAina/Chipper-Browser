/** Internal `shiper://` pages. Only `shiper://blocklist` exists. */
export const INTERNAL_SCHEME = 'shiper';
export const BLOCKLIST_HOST = 'blocklist';

export function isInternalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === `${INTERNAL_SCHEME}:` && u.hostname === BLOCKLIST_HOST && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

/** True when a frame URL belongs to the blocklist page (used to authorise IPC senders). */
export function isBlocklistOrigin(url: string): boolean {
  return isInternalUrl(url);
}
