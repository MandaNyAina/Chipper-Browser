/** Reads a text again and again until it stays the same: how a chat without a request of its own is followed. */

import { BUSY_MS, endOf, SILENCE_MS } from "../../shared/stream";

/** Longest wait for a text that changes, and the time between two reads of it. */
export const SETTLE_MS = 60_000;
const SETTLE_POLL_MS = 500;
export const STILL_MS = SILENCE_MS;
/** Longest wait for the first change, once nothing is on its way that is seen. */
const FIRST_CHANGE_MS = 15_000;

/** What is known of the page besides its text. */
interface Watch {
  /** Whether the site still answers: that is no silence. */
  readonly isBusy: () => boolean;
  /**
   * Set when an action is to change the text. `before`: what it was then, and until it is another one
   * it is not the answer. `null`: it was not there, `undefined`: not known.
   */
  readonly change: { readonly before: string | null | undefined } | null;
}

/** `still`: it did not change for {@link STILL_MS}. `changing`: the time was over first. `unchanged`: it never changed. */
export type SettleEnd = "still" | "changing" | "unchanged";

export async function readUntilStill<T extends { readonly text: string }>(
  read: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  { isBusy: isAnswering, change }: Watch = { isBusy: () => false, change: null },
): Promise<{ readonly last: T; readonly end: SettleEnd }> {
  const startedAt = Date.now();
  let lastChunkAt = startedAt;
  let busyAt = startedAt;
  let hasChanged = change === null;
  let before = change?.before;
  let previous: string | null = null;
  for (;;) {
    const askedAt = Date.now();
    const last = await read();
    const now = Date.now();
    const isBusy = isAnswering();
    before = before === undefined ? last.text : before;
    // An empty place for the answer is not an answer.
    hasChanged ||= last.text.trim() !== "" && last.text !== before;
    // A page that was busy may have written nothing meanwhile: that was no silence.
    lastChunkAt = last.text === previous && !isBusy && now - askedAt < BUSY_MS ? lastChunkAt : now;
    busyAt = isBusy ? now : busyAt;
    previous = last.text;
    const end = endOf({ startedAt, lastChunkAt: hasChanged ? lastChunkAt : null, isClosed: false, tail: "" }, { timeoutMs: SETTLE_MS, endMarker: null }, now);
    if (end !== null) {
      return { last, end: end === "timeout" ? "changing" : "still" };
    }
    if (!hasChanged && now - busyAt >= FIRST_CHANGE_MS) {
      return { last, end: "unchanged" };
    }
    await sleep(SETTLE_POLL_MS);
  }
}
