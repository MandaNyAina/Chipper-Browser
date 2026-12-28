/**
 * Calls the user back when a run waits for their answer. An approval or a question in the panel is
 * easy to miss when they are in another application, such as the terminal of an MCP client, and the
 * run then waits until whoever asked gives up.
 */

export interface NudgeDeps {
  isFocused(): boolean;
  /** Draws attention until the returned stop is called. Says nothing of what is asked. */
  call(): () => void;
}

/** Told the id of what is being waited for, or `null`, each time the state changes. Calls once per id. */
export function nudger(deps: NudgeDeps): (waitingFor: string | null) => void {
  let last: string | null = null;
  let stop: (() => void) | null = null;
  return (waitingFor) => {
    if (waitingFor === last) {
      return;
    }
    last = waitingFor;
    stop?.();
    stop = waitingFor === null || deps.isFocused() ? null : deps.call();
  };
}
