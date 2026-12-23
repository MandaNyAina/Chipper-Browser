# Chipper Browser — guidelines

macOS browser (Apple Silicon) on Electron, TypeScript strict, CommonJS. An AI agent ("Ask") drives
tabs of its own. The earlier Rust/CEF build lives in the `archive/rust` branch only.

## Commands
- `npm run typecheck`, `npm run lint`, `npm test` (vitest), `npm run build` — all green before a commit.
- `npm run e2e:driver`, `e2e:agent-tab`, `e2e:agent`, `e2e:requests` — real Electron, local pages, scripted model
  (they open a window). Run them after a change to `src/main/`, `src/agent/` or `ui/`.
- `npm run package` then `npm run e2e:packaged` — the `.app` in `out/`, ad-hoc signed.

## Layout
- `src/shared/` pure logic and every decision, no Electron import, unit tested.
- `src/main/` Electron glue: window, tabs, `chipper://` scheme, request filter, bridge, stores;
  `src/main/agent/` coordinator, approval gate, CDP driver.
- `src/agent/` the agent's utility process (model, tools). No access to tabs.
- `skills/` what the agent is told. `ui/` toolbar and internal pages. `e2e/` real-Electron checks.
- Design notes: `docs/development.md`, `docs/superpowers/`.

## Rules
- Fail closed: on doubt, ask or refuse. Never overwrite a file that could not be read.
- Nothing is sent, bought or deleted by the agent without approval; after reading a listed account,
  anything leaving to another site needs approval. Approval is enforced in the main process.
- No secret, page content or conversation text in logs. A key is never sent back to a page.
- Bridge messages are size-capped, parsed into a typed op, checked against the sending page.
- `chipper://` pages: strict CSP, no `innerHTML`/`eval`; page-derived strings are text only.
- Files: `writeAtomic` / `readCapped` from `src/main/fs-util.ts` (0600 files, 0700 dirs).
- Tests never reach a real provider or the real profile.
- UI text in English, README in French, comments in English explaining the why.
- Conventional commits.
