// The screen of the panel that shows a saved action or test while it runs, and how it ended. The
// main process says all of it (`state.replay`); what was read on pages is set as text only.

import { node } from "./bridge.js";
import { statusText } from "./library-format.js";
import { readBlocks, stepItem } from "./steps.js";

const $ = (id) => document.getElementById(id);

/** What to say of the run as a whole. */
export function summaryOf({ entry, result }, { running, paused, approval }) {
  if (result !== null) return statusText(entry.kind, result) + (result.reason ? `: ${result.reason}.` : ".");
  if (!running) return "Stopping: waiting for the last action to end…";
  if (paused) return "Paused.";
  if (approval) return "Waiting for your approval.";
  return entry === null ? "Starting…" : "Running, without AI.";
}

function tagOf(replay, number, running) {
  const { step, result } = replay;
  if (result !== null && result.status !== "passed" && result.step === number) {
    const text = { refused: "Refused", "sign-in": "Sign-in needed", partial: "Partial" }[result.status] ?? "Failed";
    return [result.status === "refused" || result.status === "partial" ? "refused" : "failed", text];
  }
  return result === null && running && step === number ? ["current", "Now"] : null;
}

export function createReplayView() {
  /** What the steps on the screen say: they are only made again when that changes. */
  let shown = "";
  let readsOf = null;

  return {
    render(replay, state, ready) {
      const { entry, step, result } = replay;
      const running = state.running;
      $("replay-h").textContent = entry === null ? "Saved action" : entry.name;
      const summary = summaryOf(replay, state);
      if ($("replay-status").textContent !== summary) $("replay-status").textContent = summary;
      $("replay-status").className = result === null || result.status === "passed" ? "replay-status" : "replay-status bad";
      $("replay-back").hidden = running;

      const signature = JSON.stringify([replay.runId, entry === null, step, result?.status, result?.step, running]);
      if (signature !== shown) {
        shown = signature;
        const done = result?.status === "passed" ? Infinity : (result?.step ?? step ?? 1);
        const items = (entry?.steps ?? []).map((one, index) => {
          const item = stepItem(one);
          const tag = tagOf(replay, index + 1, running);
          if (tag) item.firstChild.prepend(node("span", `tag ${tag[0]}`, tag[1]));
          else if (index + 1 < done) item.firstChild.prepend(node("span", "visually-hidden", "Done: "));
          else item.classList.add("ahead");
          if (tag?.[0] === "current") item.setAttribute("aria-current", "step");
          return item;
        });
        $("replay-steps").replaceChildren(...items);
        $("replay-steps").hidden = items.length === 0;
        $("replay-steps").querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
      }

      const reads = result?.reads ?? [];
      const key = result === null ? null : replay.runId;
      if (key !== readsOf) {
        readsOf = key;
        $("replay-reads").replaceChildren(...readBlocks(reads));
      }
      $("replay-reads-block").hidden = reads.length === 0;
      $("replay-analyze-row").hidden = !ready || running || !reads.some(({ text }) => text.trim() !== "");
    },
  };
}
