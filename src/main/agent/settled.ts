/** Reads a text again and again until it stays the same: how a chat without a request of its own is followed. */

import { BUSY_MS, endOf, SILENCE_MS } from "../../shared/stream";

/** Longest wait for a text that changes, and the time between two reads of it. */
export const SETTLE_MS = 60_000;
const SETTLE_POLL_MS = 500;
export const STILL_MS = SILENCE_MS;

/** `isStill`: the text did not change for {@link STILL_MS}. Else the time was over first. */
export async function readUntilStill<T extends { readonly text: string }>(
  read: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
): Promise<{ readonly last: T; readonly isStill: boolean }> {
  const startedAt = Date.now();
  let lastChunkAt = startedAt;
  let before: string | null = null;
  for (;;) {
    const askedAt = Date.now();
    const last = await read();
    const now = Date.now();
    // A page that was busy may have written nothing meanwhile: that was no silence.
    lastChunkAt = last.text === before && now - askedAt < BUSY_MS ? lastChunkAt : now;
    before = last.text;
    const end = endOf({ startedAt, lastChunkAt, isClosed: false, tail: "" }, { timeoutMs: SETTLE_MS, endMarker: null }, now);
    if (end !== null) {
      return { last, isStill: end !== "timeout" };
    }
    await sleep(SETTLE_POLL_MS);
  }
}
