/**
 * Which requests of a page have not ended, from the events of DevTools: what a click sent may still
 * be on its way when nothing on the page tells so. Pure.
 *
 * Only the page's own session is followed, with the frames of its own site. A worker, or a frame of
 * another site, has its own.
 */

/** Open for as long as the page likes: they never tell that something was done. */
const ENDLESS: ReadonlySet<unknown> = new Set(["WebSocket", "EventSource", "Media"]);

interface Sent {
  readonly frameId: string | undefined;
  readonly loaderId: string | undefined;
}

export class PendingRequests {
  private readonly sent = new Map<string, Sent>();

  get isPending(): boolean {
    return this.sent.size > 0;
  }

  onEvent(method: string, params: unknown, sessionId: string): void {
    if (sessionId !== "") {
      return;
    }
    switch (method) {
      case "Network.requestWillBeSent": {
        const { requestId, type, frameId, loaderId } = params as { requestId: string; type?: string; frameId?: string; loaderId?: string };
        if (!ENDLESS.has(type)) {
          this.sent.set(requestId, { frameId, loaderId }); // Again for each redirect.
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
