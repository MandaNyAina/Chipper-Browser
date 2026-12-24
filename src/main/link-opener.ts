/** A link of the agent panel leaves only when the user says so, shown where it goes. */

import { linkQuestion } from "../shared/link";

export interface LinkOpenerDeps {
  /** Asked by the main process, not in the panel page: nothing the page shows can stand in for the answer. */
  readonly ask: (message: string, detail: string) => Promise<boolean>;
  readonly open: (url: string) => void;
  readonly notify: (text: string) => void;
  readonly failed: (error: unknown) => void;
}

/** What to do with a clicked link. One question at a time: clicks made meanwhile are dropped. */
export function linkOpener({ ask, open, notify, failed }: LinkOpenerDeps): (url: string) => void {
  let asking = false;
  return (url) => {
    const question = linkQuestion(url);
    if (question === null) {
      notify("This link cannot be opened.");
      return;
    }
    if (asking) {
      return;
    }
    asking = true;
    const { address, message, detail } = question;
    void ask(message, detail)
      .then((isAgreed) => {
        if (isAgreed) {
          open(address);
        }
      })
      .catch(failed)
      .finally(() => {
        asking = false;
      });
  };
}
