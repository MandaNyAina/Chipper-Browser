/** The time a step of a replay may wait, and the ways it ends that are told apart. */

/** Longest wait for what a step needs, the time the user takes left out. */
const WAIT_MS = 15_000;

export class Clock {
  private spent = 0;

  get left(): number {
    return WAIT_MS - this.spent;
  }

  async count<T>(work: () => Promise<T>): Promise<T> {
    const since = Date.now();
    try {
      return await work();
    } finally {
      this.spent += Date.now() - since;
    }
  }
}

/** The site asks to sign in. */
export class SignInError extends Error {}

/** An answer stopped before its end: what came is kept, and nothing is done after it. */
export class PartialError extends Error {}

/** The user used the tab, and the step cannot tell which page this is. */
export class UsedError extends Error {}
