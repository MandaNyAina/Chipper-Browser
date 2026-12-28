/**
 * The replay the panel shows: which entry, how far it is, how it ended, and what it read. That is
 * kept in memory with the accounts it came from, so that an analysis by the model starts with them.
 *
 * Whether a replay may start, and what else runs, is for the coordinator to say.
 */

import { analysisPrompt } from "../../shared/analysis";
import type { Conversation, Reach } from "../../shared/agent-types";
import { type Entry, LibraryError, type RunResult, type Viewport } from "../../shared/library";
import type { AgentSettingsStore } from "../stores/agent-settings-store";
import type { ApprovalStore } from "../stores/approval-store";
import type { LibraryStore } from "../stores/library-store";
import { accountsOf, type AgentTab } from "./gate";
import { type EntryView, entryViewOf, type ResultView, resultViewOf } from "./library-view";
import type { EntryProgress } from "./look";
import { replay } from "./replay";
import type { Run } from "./run";

export interface ReplayView {
  readonly runId: string;
  /** `null` until the file was read. */
  readonly entry: EntryView | null;
  /** The step under way or the last one begun, from 1. */
  readonly step: number | null;
  /** `null` while it runs, and after a stop until its last action ended. */
  readonly result: ResultView | null;
}

/** Where a conversation has been before its first request. */
export type Origins = Readonly<Pick<Conversation, "visitedOrigins" | "taintedOrigins">>;

/** What a model is given to analyze. */
export interface Findings {
  readonly title: string;
  readonly prompt: string;
  readonly origins: Origins;
}

interface Shown {
  view: ReplayView;
  findings: Findings | null;
}

interface ReplaysDeps {
  readonly approvals: Pick<ApprovalStore, "list">;
  readonly settings: Pick<AgentSettingsStore, "view">;
  readonly library?: Pick<LibraryStore, "get" | "setLastRun">;
  readonly allowLoopback: Reach;
  /** See `AgentCoordinator.uncertain`. */
  readonly uncertain: Set<string>;
  /** `size`: that of the page when the entry was recorded, if the file tells. */
  readonly openTab: (size?: Viewport) => AgentTab;
  /** See `ReplayDeps.account`. */
  readonly account?: (name: string) => string | undefined;
  readonly changed: () => void;
}

/** How a replay ended. */
export interface Performed {
  readonly result: RunResult;
  /** Why the result could not be kept. */
  readonly problem: string | null;
  /** Its tab was closed before the end. */
  readonly isTabClosed: boolean;
}

export const NO_ENTRY = "This entry no longer exists.";

export class Replays {
  private shown: Shown | null = null;

  constructor(private readonly deps: ReplaysDeps) {}

  view(): ReplayView | null {
    return this.shown?.view ?? null;
  }

  /** Shows a replay that is about to start, in place of the one before. */
  begin(run: Run): void {
    this.shown = { view: { runId: run.id, entry: null, step: null, result: null }, findings: null };
  }

  /** Forgets the replay shown, and what it read. */
  clear(): void {
    this.shown = null;
  }

  /** What the replay shown has read. Throws when it is another one, or read nothing. */
  findings(runId: string): Findings {
    if (this.shown?.view.runId !== runId || this.shown.view.result === null) {
      throw new LibraryError("This run is no longer there. Run the entry again.");
    }
    if (this.shown.findings === null) {
      throw new LibraryError("Nothing was read during this run.");
    }
    return this.shown.findings;
  }

  /**
   * Replays an entry and keeps its result. Throws a {@link LibraryError} when there is no entry to
   * replay: nothing was done then.
   */
  async perform(run: Run, id: string, values: Readonly<Record<string, string>>): Promise<Performed> {
    const { account, allowLoopback, approvals, library, openTab, settings, uncertain } = this.deps;
    try {
      const entry = (await library?.get(id)) ?? null;
      if (library === undefined || entry === null) {
        throw new LibraryError(NO_ENTRY);
      }
      this.update(run, { entry: entryViewOf(entry) });
      // By itself, the panel shows its steps.
      const progress: EntryProgress | null = run.isReplay ? null : { entry, step: 1, values, inputs: [] };
      run.within = progress;
      const result = await replay(entry, values, {
        run,
        approvals,
        allowLoopback,
        uncertain,
        accounts: () => accountsOf(settings),
        tab: () => run.tab,
        openTab: () => (run.tab = openTab(entry.viewport)),
        ...(account === undefined ? {} : { account }),
        onStep: (step) => {
          if (progress !== null) {
            progress.step = step;
          }
          this.update(run, { step });
        },
        onInput: (kind, name, text) => {
          progress?.inputs.push({ do: kind, name, text });
        },
      });
      const isTabClosed = run.tab?.closed() === true;
      run.tab?.release();
      run.tab = null; // It may stay as the user's, and a task goes on after its entry.
      const problem = await library.setLastRun(id, result).then(
        () => null,
        (error: unknown) => `The result could not be saved. ${error instanceof LibraryError ? error.message : ""}`.trim(),
      );
      this.end(run, entry, result);
      return { result, problem, isTabClosed };
    } catch (error) {
      if (this.shown?.view.runId === run.id) {
        this.shown = null;
      }
      throw error;
    } finally {
      run.within = null;
    }
  }

  private end(run: Run, entry: Entry, result: RunResult): void {
    // Another replay, or a task, may have taken its place since it was stopped.
    if (this.shown?.view.runId === run.id) {
      this.shown.findings = findingsOf(run, entry, result);
      this.update(run, { result: resultViewOf(result) });
    }
  }

  private update(run: Run, change: Partial<ReplayView>): void {
    if (this.shown?.view.runId === run.id) {
      this.shown.view = { ...this.shown.view, ...change };
      this.deps.changed();
    }
  }
}

function findingsOf(run: Run, { name }: Entry, { reads }: RunResult): Findings | null {
  if (Object.values(reads).every((text) => text.trim() === "")) {
    return null;
  }
  const { visitedOrigins, taintedOrigins } = run.conversation;
  return {
    title: `Analyze: ${name}`,
    prompt: analysisPrompt(name, reads),
    origins: { visitedOrigins: [...visitedOrigins], taintedOrigins: [...taintedOrigins] },
  };
}
