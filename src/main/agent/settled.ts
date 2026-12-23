/** Reads a text again and again until it stays the same: how a chat without a request of its own is followed. */

import { BUSY_MS, endOf, SILENCE_MS } from "../../shared/stream";

/** Longest wait for a text that changes, and the time between two reads of it. */
export const SETTLE_MS = 60_000;
const SETTLE_POLL_MS = 500;
export const STILL_MS = SILENCE_MS;
/** Longest wait for the first change, once nothing is on its way that is seen. */
const FIRST_CHANGE_MS = 15_000;

/** What the text is to be read after. */
interface After {
  /** What the text was then: until it is another one, it is not the answer. `null`: it was not there, `undefined`: not known. */
  readonly before: string | null | undefined;
  /** Whether the site still answers. */
  readonly isBusy: () => boolean;
}

/** `still`: it did not change for {@link STILL_MS}. `changing`: the time was over first. `unchanged`: it never changed. */
export type SettleEnd = "still" | "changing" | "unchanged";

export async function readUntilStill<T extends { readonly text: string }>(
  read: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  after: After | null = null,
): Promise<{ readonly last: T; readonly end: SettleEnd }> {
  const startedAt = Date.now();
  let lastChunkAt = startedAt;
  let busyAt = startedAt;
  let hasChanged = after === null;
  let before = after?.before;
  let previous: string | null = null;
  for (;;) {
    const askedAt = Date.now();
    const last = await read();
    const now = Date.now();
    const isBusy = after?.isBusy() === true;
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
