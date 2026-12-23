/**
 * Which requests of a page may not have a connection yet, from the events of DevTools. One of them could
 * take a new connection and leave it idle, for a write that must not leave on a used one. Pure.
 */

import { isOwnSite } from "../../shared/site";

interface Waiting {
  /** Times it was started, a redirect included, less the times its headers left. Either may be told first. */
  readonly count: number;
  readonly origin: string | null;
  readonly loaderId: string | undefined;
  readonly frameId: string | undefined;
}

const NONE: Waiting = { count: 0, origin: null, loaderId: undefined, frameId: undefined };
/** The oldest are dropped past this: they are what is left of requests whose end came first. */
const MAX_WAITING = 5000;

export class Connecting {
  private readonly requests = new Map<string, Waiting>();

  /** Whether one to the same site as `origin` may still get a connection, but for those in `except`. */
  isAny(origin: string, except: ReadonlySet<string>): boolean {
    // Hosts of one site may share a connection.
    return [...this.requests].some(([id, one]) => one.count > 0 && one.origin !== null && !except.has(id) && isOwnSite(one.origin, origin));
  }

  onEvent(method: string, params: unknown): void {
    switch (method) {
      case "Network.requestWillBeSent": {
        const { requestId, request, loaderId, frameId } = params as { requestId: string; request: { url?: string }; loaderId?: string; frameId?: string };
        const url = request.url ?? "";
        const origin = /^https?:/iu.test(url) && URL.canParse(url) ? new URL(url).origin : null;
        this.set(requestId, { count: this.countOf(requestId) + 1, origin, loaderId, frameId });
        break;
      }
      case "Network.requestWillBeSentExtraInfo": {
        const { requestId } = params as { requestId: string };
        this.set(requestId, { ...(this.requests.get(requestId) ?? NONE), count: this.countOf(requestId) - 1 });
        break;
      }
      case "Network.responseReceived":
      case "Network.loadingFinished":
      case "Network.loadingFailed":
        this.requests.delete((params as { requestId: string }).requestId);
        break;
      case "Page.frameNavigated": {
        // The end of the requests of a page that went away is not always told.
        const { frame } = params as { frame: { id: string; parentId?: string; loaderId: string } };
        this.drop((one) => one.loaderId !== frame.loaderId && (frame.parentId === undefined || one.frameId === frame.id));
        break;
      }
      case "Page.frameDetached": {
        const { frameId } = params as { frameId: string };
        this.drop((one) => one.frameId === frameId);
        break;
      }
    }
  }

  private countOf(requestId: string): number {
    return this.requests.get(requestId)?.count ?? 0;
  }

  private set(requestId: string, waiting: Waiting): void {
    this.requests.delete(requestId);
    if (waiting.count !== 0) {
      this.requests.set(requestId, waiting);
    }
    const [oldest] = this.requests.keys();
    if (this.requests.size > MAX_WAITING && oldest !== undefined) {
      this.requests.delete(oldest);
    }
  }

  private drop(isGone: (one: Waiting) => boolean): void {
    for (const [requestId, one] of this.requests) {
      if (isGone(one)) {
        this.requests.delete(requestId);
      }
    }
  }
}
