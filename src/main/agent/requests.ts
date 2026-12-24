/**
 * Which requests of a page have not ended, from the events of DevTools: what a click sent may still
 * be on its way when nothing on the page tells so. Pure.
 *
 * Only the page's own session is followed, with the frames of its own site. A worker, or a frame of
 * another site, has its own.
 */

import { SILENCE_MS } from "../../shared/stream";

/** Open for as long as the page likes, or sent even when the page is gone: they never tell that something was done. */
const ENDLESS: ReadonlySet<unknown> = new Set(["WebSocket", "EventSource", "Media", "Ping"]);

/**
 * A `fetch` whose body the page does not read is never told to end. Once its answer began, this long
 * without a byte is its end: the site has the request, and closing the page takes nothing back.
 */
const UNREAD_MS = SILENCE_MS;
/** Answers that are meant to pause between their parts. */
const IN_PIECES = /event-stream|ndjson|jsonl|json-seq/iu;

interface Sent {
  /** In ms since the epoch. */
  readonly startedAt: number;
  readonly frameId: string | undefined;
  readonly loaderId: string | undefined;
  /** Of an answer to a `fetch` that began: when its last bytes came. */
  quietSince?: number;
}

interface Started {
  readonly requestId: string;
  readonly type?: string;
  readonly frameId?: string;
  readonly loaderId?: string;
  /** In seconds since the epoch. */
  readonly wallTime?: number;
}

export class PendingRequests {
  private readonly sent = new Map<string, Sent>();

  /** When the page shown came. */
  private pageSince = 0;

  /**
   * Whether a request that started from `from` to `to` has not ended. Many pages always have one
   * under way: what an action sent is told from those by its start. A page that came since
   * `lastFrom`, the start of the latest action, was not there to send it: its own requests, which fill
   * it, only count until `to`.
   */
  pendingBetween(from: number, lastFrom: number, to: number, now = Date.now(), forText = false): boolean {
    if (this.pageSince >= lastFrom && now > to) {
      return false;
    }
    // `forText`: what fills the page is waited for, pauses included.
    const isUnread = ({ quietSince }: Sent): boolean => !forText && quietSince !== undefined && now - quietSince >= UNREAD_MS;
    return [...this.sent.values()].some((one) => one.startedAt >= from && one.startedAt <= to && !isUnread(one));
  }

  onEvent(method: string, params: unknown, sessionId: string): void {
    if (sessionId !== "") {
      return;
    }
    switch (method) {
      case "Network.requestWillBeSent": {
        const { requestId, type, frameId, loaderId, wallTime } = params as Started;
        if (!ENDLESS.has(type)) {
          // Again for each redirect. Not the time of the event, which may come late.
          const startedAt = this.sent.get(requestId)?.startedAt ?? (wallTime === undefined ? Date.now() : wallTime * 1000);
          this.sent.set(requestId, { startedAt, frameId, loaderId });
        }
        break;
      }
      case "Network.responseReceived": {
        const { requestId, type, response } = params as { requestId: string; type?: string; response: { mimeType?: string } };
        const one = this.sent.get(requestId);
        // An XHR is read by the browser itself, to the end.
        if (one !== undefined && type === "Fetch" && !IN_PIECES.test(response.mimeType ?? "")) {
          one.quietSince = Date.now();
        }
        break;
      }
      case "Network.dataReceived": {
        const one = this.sent.get((params as { requestId: string }).requestId);
        if (one?.quietSince !== undefined) {
          one.quietSince = Date.now();
        }
        break;
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed":
        this.sent.delete((params as { requestId: string }).requestId);
        break;
      case "Page.frameNavigated": {
        // The end of the requests of a page that went away is not always told.
        const { frame } = params as { frame: { id: string; parentId?: string; loaderId: string } };
        if (frame.parentId === undefined) {
          this.pageSince = Date.now();
        }
        this.drop((one) => one.loaderId !== frame.loaderId && (frame.parentId === undefined || one.frameId === frame.id));
        break;
      }
      case "Page.frameDetached": {
        const { frameId } = params as { frameId: string };
        this.drop((one) => one.frameId === frameId);
        break;
      }
      case "Inspector.targetCrashed":
        this.sent.clear();
        break;
    }
  }

  private drop(isGone: (one: Sent) => boolean): void {
    for (const [requestId, one] of this.sent) {
      if (isGone(one)) {
        this.sent.delete(requestId);
      }
    }
  }
}
