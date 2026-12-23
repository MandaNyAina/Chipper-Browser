/** The part of an event of Electron that keeps something open. */
interface Refusable {
  preventDefault(): void;
}

/**
 * Quits only once what must end first has ended: files written, and a request of the agent that is
 * held back refused, as it would leave with DevTools. The window goes last, with the app.
 */
export class Quitting {
  private isUnderWay = false;
  private isReady = false;

  /** `flush` must end after a while in any case. */
  constructor(
    private readonly flush: () => Promise<unknown>,
    private readonly quit: () => void,
  ) {}

  onWindowClose(event: Refusable): void {
    if (!this.isReady) {
      event.preventDefault();
      this.quit();
    }
  }

  onBeforeQuit(event: Refusable): void {
    if (this.isReady) {
      return;
    }
    event.preventDefault();
    if (this.isUnderWay) {
      return;
    }
    this.isUnderWay = true;
    const end = (): void => {
      this.isReady = true;
      this.quit();
    };
    // In a promise from the start: whatever fails, the app quits.
    void new Promise((resolve) => {
      resolve(this.flush());
    }).then(end, end);
  }
}
