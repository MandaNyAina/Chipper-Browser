# Action and Test Library Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development (recommended) or superpowers:executing-plans.

**Goal:** A task the agent did once is saved as a JSON file and replayed in Chipper without any model.

**Architecture:** Pure format, matching and cleanup checks in `src/shared/`. The main process records a
trace from each successful tool call and replays it through the same approval gate as the agent. The
agent process is only involved for the optional cleanup and for running an entry from Ask.

**Tech Stack:** Electron 45, TypeScript strict, vitest, the existing CDP driver.

**Spec:** `docs/superpowers/specs/2026-12-23-action-library-design.md` (its "Précisions" section wins).

## Global Constraints
- No password, card number, key, cookie or text read from a page in a library file.
- A file carries no authorization; approvals stay on the machine. `sensitive` may only tighten.
- Replay goes through `decide` (`src/shared/agent-policy.ts`), remembered rules and account taint included.
- A target matches exactly one element or the step fails. Waits are 15 s at most.
- A file of unknown version or unreadable is listed as such and never rewritten. `writeAtomic`/`readCapped`; 256 KiB per file, 200 steps, 200 entries.
- Nothing macOS-specific in format, matching or runner. UI text in English. No `innerHTML`.
- Before each commit: `npm run typecheck && npm run lint && npm test && npm run build`; after `src/main/` or `ui/` changes also `e2e:driver`, `e2e:agent-tab`, `e2e:agent` (one at a time).

## Review Focus
1. A parameter value containing `/?&#` or a newline: encoded in URLs, passed as text elsewhere, never changes the host.
2. A file edited by hand (other origin, `file:` URL, unknown step): refused at load or denied by the policy, never executed.
3. The page changes between finding and acting: the step fails, nothing is clicked.
4. Stop, app quit or tab closed during a replay: ends as failed, no later step runs.
5. Two entries with the same name, or a name with `../`: distinct files inside `library/`.

---

### Task 1: File format and store
**Files:** Create `src/shared/library.ts`, `library.test.ts`, `src/main/stores/library-store.ts`, `library-store.test.ts`.

**Produces:**
```ts
type StepDo = "open"|"back"|"scroll"|"click"|"type"|"select"|"press"|"read"|"expect";
interface Target { role: string; name: string; within: string[]; frame: string /*origin*/; row?: string }
type LibraryStep =
 | {do:"open";url:string} | {do:"back"} | {do:"scroll";direction:"up"|"down"}
 | {do:"click";target:Target;sensitive?:true} | {do:"type";target:Target;text:string;sensitive?:true}
 | {do:"select";target:Target;value:string;sensitive?:true} | {do:"press";target:Target|null;key:Key}
 | {do:"read";target:Target|null;as:string} | {do:"expect";text:string};
interface Entry { version:1; name:string; kind:"action"|"test"; description:string; params:{name:string;default?:string}[]; needsUser:boolean; steps:LibraryStep[] }
parseEntry(json: unknown): Entry            // throws LibraryError
fill(step: LibraryStep, values: Record<string,string>): LibraryStep  // {name}; URL-encoded in `url`; missing value throws
type RunResult = {status:"passed"|"failed"|"refused"|"sign-in"; step?:number; reason?:string; reads:Record<string,string>; at:string}
class LibraryStore { list(): Promise<({id;entry;lastRun}|{id;error})[]>; get(id); add(entry): Promise<string /*id*/>; delete(id); setLastRun(id, result: RunResult) }
```
Reads are kept only in `library/runs/<id>.json`, never in the entry.

- [ ] Tests first: round trip; unknown version, step or field refused; `fill never changes the host of a url` (value `evil.com/#`); `a placeholder in the host is refused`; two entries named alike get two ids; unreadable file listed with its error and left as is; caps. Implement; commit `feat(library): file format and store`.

### Task 2: Finding an element again
**Files:** Create `src/shared/target.ts`, `target.test.ts`; modify `src/main/agent/driver.ts`, `page-library.ts`, `frames.ts` as needed; extend `e2e/driver/main.cjs`.

**Produces:**
```ts
targetOf(nodes: AxNode[], node: AxNode): Target | null     // null: no name, or secret
matches(nodes: AxNode[], target: Target): AxNode[]         // same `within` function as targetOf
// added to BrowserDriver
targetFor(ref: string): Promise<Target | null>             // null also when the target does not match exactly that element
find(target: Target, timeoutMs: number): Promise<{ref:string} | "none" | "many">
readRegion(ref: string): Promise<string>
hasText(text: string, timeoutMs: number): Promise<boolean>
hasPasswordField(): Promise<boolean>
```
`within` = named dialog, form and region ancestors plus the nearest preceding heading. `row` = text of the enclosing row or listitem, set only when needed for uniqueness. `find` returns a ref so that `inspect`, the token and the policy apply unchanged.

- [ ] Unit tests on node lists (a repeated button needs `row`; a renamed button gives none; two forms told apart by `within`; unnamed gives null) and real-Electron checks in `e2e:driver` (re-found after reload; in a frame of another origin). Commit `feat(library): describe and find elements`.

### Task 3: Recording a trace
**Files:** Create `src/shared/trace.ts`, `trace.test.ts`; modify `src/shared/agent-protocol.ts`, `src/agent/tools.ts`, `src/main/agent/tool-runner.ts`, `coordinator.ts`, `look.ts`, `src/shared/agent-types.ts`.

**Produces:** tools `expect {text}` and `read {ref, as}` (`read_text` records a whole-page read); `interface Trace { steps: LibraryStep[]; blocked: string | null; needsUser: boolean }`; `coordinator.trace(): Trace`.
Rules: only successful calls; `snapshot`, `wait`, `screenshot`, `remember`, `save_report` not recorded; an uncertain result, user input outside `ask_user`, or a null target sets `blocked` with the reason and step number; the starting address is prepended as `open`; `ask_user` sets `needsUser`. The trace lives in memory only.

- [ ] Tests with the fake driver, one per rule. Commit `feat(library): record what the agent did`.

### Task 4: Replay
**Files:** Create `src/main/agent/gate.ts` (the approval loop moved out of `tool-runner.ts`, behaviour unchanged), `replay.ts`, `replay.test.ts`; modify `tool-runner.ts`, `coordinator.ts`, `main.ts`.

**Produces:** `replay(entry, values, deps: {openTab, approvals, accounts, run: RunControl}): Promise<RunResult>`; `coordinator.run(id, values)`; one run at a time (agent or replay), `stop()` ends both; approvals use the existing card.
`sensitive` becomes `modelFlaggedSensitive`. A missing target with `hasPasswordField()` gives `sign-in`. `UncertainError` gives failed "it may have been done", no retry. Replay needs no provider and starts no agent process.

- [ ] Tests: passes with no agent link; `a step the policy asks about waits for the user`; refused; after reading a listed account, opening another site asks; many or none fails with the step number; stop mid-run; Review Focus 2–4. Existing tests unchanged. Commit `feat(library): replay without a model`.

### Task 5: Saving from the panel, with cleanup
**Files:** Create `src/shared/cleanup.ts`, `cleanup.test.ts`, `src/agent/cleanup.ts`; modify `agent-protocol.ts`, `coordinator.ts`, `panel-bridge.ts`, `bridge.ts`, `ui/agent.html`, `ui/js/agent.js`, `ui/css`.

**Produces:** `applyCleanup(steps: LibraryStep[], proposal: {drop:number[]; params:{step:number; field:string; part:string; name:string}[]; name:string; description:string}): {steps; params}` — it can only drop steps and turn a whole or partial value into `{name}`; anything else throws and the raw trace is offered. Panel-only ops `library.draft` and `library.save {name, kind, description, drop, params}`; the main process builds the file from its own trace, never from steps sent by the page.
The save screen lists every step, lets the user remove one or turn a value into a parameter, and says which opens will ask on every run. The model receives the steps, never page text.

- [ ] Tests: cleanup cannot add or alter a step; save refused while `blocked`; UI invariants. Commit `feat(library): save a task as an action or a test`.

### Task 6: chipper://library
**Files:** Create `ui/library.html`, `ui/js/library.js`; modify `src/shared/bridge.ts` (sender `library-page`), `sender.ts`, `src/main/protocol.ts`, `bridge-handler.ts`, `ui/agent.html` (link).

**Produces:** ops `library.list`, `library.get {id}`, `library.run {id, values}`, `library.delete {id}` (library page) and `library.open` (panel). Run opens the panel with steps, approvals, reads and result; "Analyze with AI" (only when a provider is ready) asks the agent with the reads, keeping the same tainted origins.

- [ ] Tests: each op refused from every other sender; caps on values; broken files shown. Screenshot check in the real app. Commit `feat(library): library page`.

### Task 7: The agent uses the library; test skill; end to end
**Files:** Modify `agent-protocol.ts`, `src/agent/tools.ts`, `tool-runner.ts`, `skills/browser/SKILL.md`; create `skills/e2e-testing/SKILL.md`, `e2e/scripts/library-*.json`, `e2e/www/shop-test.html`; modify `e2e/agent.mjs`, `README.md`.

**Produces:** tools `list_actions {}` and `run_action {id, values}` (one call; the conversation's visited and tainted origins; reads returned as page content; a task using it sets `blocked`). The skill says what the spec's "Skill `e2e-testing`" section says.

- [ ] `e2e:agent` scenarios: record from Ask and save; replay twice with no provider, passed; renamed button, failed at that step; file copied to a second profile, passed; a replay with a submit step asks before the server is called. `e2e:packaged` still passes. Commit `test(library): end to end; docs`.
