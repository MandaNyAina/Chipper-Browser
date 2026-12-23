/** Saves the latest task in the library, as the user chose and, if they ask, after a cleanup by the model. */

import { parseCleanup, type SaveChoices } from "../../shared/cleanup";
import type { Trace } from "../../shared/trace";
import type { AgentSettingsStore } from "../stores/agent-settings-store";
import type { LibraryStore } from "../stores/library-store";
import type { Asides, Usage } from "./asides";
import { accountsOf } from "./gate";
import { type Draft, draftOf, type EntryLabels, entryOf, mergeCleanup, stepsForModel } from "./saving";

interface SaverDeps {
  readonly settings: AgentSettingsStore;
  readonly library?: Pick<LibraryStore, "add">;
  readonly asides: Asides;
  /** The trace of the task the page shows. Throws when it is not the latest one, or cannot be saved. */
  readonly traceOf: (id: string) => Trace;
  readonly throwIfNotReady: () => void;
  /** An error whose message is for the user. */
  readonly refusal: (message: string, cause?: unknown) => Error;
}

const CLEANUP_TIMEOUT_MS = 105_000;
const BAD_CLEANUP = "What the AI proposed cannot be used. The steps are as they were recorded.";

export class Saver {
  constructor(private readonly deps: SaverDeps) {}

  /** What would be saved. Throws when the choices cannot be applied. */
  draft(id: string, choices: SaveChoices): Draft {
    return draftOf(this.deps.traceOf(id), choices, accountsOf(this.deps.settings));
  }

  async save(id: string, choices: SaveChoices, labels: EntryLabels): Promise<void> {
    const entry = entryOf(this.deps.traceOf(id), choices, labels);
    if (this.deps.library === undefined) {
      throw this.deps.refusal("There is no library.");
    }
    await this.deps.library.add(entry);
  }

  /**
   * Asks the model which steps to leave out and which values to name. It is given the steps left,
   * without the text of their rows. Gives the user's choices with the model's added.
   */
  async cleanUp(id: string, choices: SaveChoices, used: (usage: Usage) => void): Promise<{ choices: SaveChoices; name: string; description: string }> {
    const { asides, refusal, settings, throwIfNotReady, traceOf } = this.deps;
    const steps = stepsForModel(traceOf(id), choices);
    if (settings.keyPending) {
      await settings.unlock();
    }
    throwIfNotReady();
    const config = settings.credentials();
    if (config === null) {
      throw refusal("no provider configured");
    }
    const answer = await asides.ask((runId) => ({ type: "cleanup", runId, config, steps }), CLEANUP_TIMEOUT_MS, used);
    if (answer.type === "error") {
      throw refusal(answer.message);
    }
    const trace = traceOf(id);
    try {
      const cleanup = parseCleanup(answer.type === "cleaned" ? answer.proposal : null);
      return { choices: mergeCleanup(trace, choices, cleanup), name: cleanup.name, description: cleanup.description };
    } catch (cause) {
      throw refusal(BAD_CLEANUP, cause);
    }
  }
}
