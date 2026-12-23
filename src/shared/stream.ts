/** When something that comes in pieces is over: the answer of a site, or a text that a page still writes. Pure. */

/** How it ended. Only the first two are whole. */
export type StreamEnd = "closed" | "marker" | "silent" | "timeout";

/** So long without anything new, it is taken as over, but not as whole. */
export const SILENCE_MS = 3000;
/** A page that took so long to answer may have read or written nothing meanwhile: that was no silence. */
export const BUSY_MS = 1000;

export interface StreamState {
  /** In ms since the epoch, like all times here. */
  readonly startedAt: number;
  /** `null`: nothing came yet. */
  readonly lastChunkAt: number | null;
  /** The other side ended it, as it should. */
  readonly isClosed: boolean;
  /** The end of what came, from before what was looked at last: a marker may come in two pieces. */
  readonly tail: string;
}

/** `null`: it goes on. Before the first chunk there is no silence: a chat may think for a while. */
export function endOf(
  { startedAt, lastChunkAt, isClosed, tail }: StreamState,
  { timeoutMs, endMarker }: { readonly timeoutMs: number; readonly endMarker: string | null },
  now: number,
): StreamEnd | null {
  if (isClosed) {
    return "closed";
  }
  if (endMarker !== null && tail.includes(endMarker)) {
    return "marker";
  }
  if (lastChunkAt !== null && now - lastChunkAt >= SILENCE_MS) {
    return "silent";
  }
  return now - startedAt >= timeoutMs ? "timeout" : null;
}
