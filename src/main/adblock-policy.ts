export const REFRESH_AFTER_MS = 7 * 24 * 3600 * 1000;

/** True when the engine cache must be refreshed: absent, unreadable mtime, in the future, or 7+ days old. */
export function isCacheStale(mtimeMs: number | null, now: number): boolean {
  if (mtimeMs === null || !Number.isFinite(mtimeMs)) return true;
  const age = now - mtimeMs;
  return age < 0 || age >= REFRESH_AFTER_MS;
}

const RETRY_MINUTES = [1, 5, 30];

/** Delay before retry number `attempt` (0-based): 1, 5, then 30 minutes (capped). */
export function retryDelayMs(attempt: number): number {
  const i = Math.min(RETRY_MINUTES.length - 1, Math.max(0, Math.floor(attempt)));
  return RETRY_MINUTES[i] * 60_000;
}

/** Local engine sources to try synchronously at startup, in order. */
export function startupSources(hasCache: boolean, hasBundle: boolean): Array<'cache' | 'bundle'> {
  const out: Array<'cache' | 'bundle'> = [];
  if (hasCache) out.push('cache');
  if (hasBundle) out.push('bundle');
  return out;
}
