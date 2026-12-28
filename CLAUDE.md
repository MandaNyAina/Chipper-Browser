# Chipper Browser — guidelines

Browser for macOS (Apple Silicon; Windows and Linux in beta) on Electron, TypeScript strict, CommonJS. An AI agent ("Ask") drives
tabs of its own. The earlier Rust/CEF build lives in the `archive/rust` branch only.

## Commands
- `npm run typecheck`, `npm run lint`, `npm test` (vitest), `npm run build` — all green before a commit.
- `npm run e2e:driver`, `e2e:agent-tab`, `e2e:agent`, `e2e:requests`, `e2e:mcp`, `e2e:suggest` — real Electron, local
  pages, scripted model (they open a window). Run them after a change to `src/main/`, `src/agent/` or `ui/`.
- `npm run e2e:playwright` — the exported tests of `e2e/playwright/`; run after a change to `src/shared/playwright.ts`.
- `npm run e2e:agent-browser` — Chipper Agent Browser; run after a change to `src/agent-browser/`, `src/shared/preview-*` or to what it
  shares with the browser (`src/main/agent/`, `src/main/mcp/`). With `npm run package` first: `e2e:agent-browser:packaged`.
- `npm run e2e:sign-in` — run after a change to the user agent or to `src/preload/`.
- `npm run helper:test`, `npm run e2e:passkey` — run after a change to `passkey-helper/` (Rust, macOS), `src/*/passkey*` or `src/preload/`.
- `npm run e2e:update` — a real update of the packaged browser; run after a change to `src/main/updat*`, `src/shared/update.ts` or `scripts/`.
- `npm run package` then `npm run e2e:packaged` — both `.app` in `out/`, ad-hoc signed.

## Layout
- `src/shared/` pure logic and every decision, no Electron import, unit tested.
- `src/main/` Electron glue: window, tabs, `chipper://` scheme, request filter, bridge, stores;
  `src/main/agent/` coordinator, approval gate, CDP driver.
- `src/agent-browser/` Chipper Agent Browser, a second app on the same engine (preview of a project, MCP over stdio);
  its pure logic is `src/shared/preview-*`. Nothing in the everyday browser imports either (`normal-browser.test.ts`).
- `src/agent/` the agent's utility process (model, tools). No access to tabs.
- `passkey-helper/` the Rust program that talks to a phone for a passkey, one process per request.
- `styles/` Tailwind + daisyUI sources (classes prefixed `d-`), one per page in `styles/pages/`; `npm run build`
  compiles them to `ui/css/` (not committed).
- `skills/` what the agent is told (`browser`, `e2e-testing`, `xhr-request-scrap`); the list in `src/agent/run.ts` and its routing table follow it. `ui/` toolbar and internal pages. `e2e/` real-Electron checks.
- Design notes: `docs/development.md`, `docs/superpowers/`.

## Releases
- Every green merge to `main` is published by CI and offered to users: `feat` raises the minor, anything else the patch;
  a major is made by raising `package.json`. Never publish by hand. See `docs/development.md`.

## Rules
- An update is installed only if its signed manifest, version, size and hash all fit; else nothing is touched.
- Fail closed: on doubt, ask or refuse. Never overwrite a file that could not be read.
- Nothing is sent, bought or deleted by the agent without approval; after reading a listed account,
  anything leaving to another site needs approval. Approval is enforced in the main process.
  One exception, chosen by the user: "Bypass" in the panel answers Yes for the current task only. It
  is off by default, never saved, and does not apply to replays or MCP programs.
- Chipper Agent Browser asks no approval: it can only reach the preview it was launched for, which holds test data. Which
  app it is, is fixed when packaged. The everyday browser must never get such a mode, nor change for it.
- What the user sees says "Chipper Browser", never "Electron": names, system questions, file details (`scripts/package.mjs` checks it).
- No secret, page content or conversation text in logs. A key is never sent back to a page.
- Bridge messages are size-capped, parsed into a typed op, checked against the sending page.
- `chipper://` pages: strict CSP, no `innerHTML`/`eval`; page-derived strings are text only.
- Files: `writeAtomic` / `readCapped` from `src/main/fs-util.ts` (0600 files, 0700 dirs); a store
  runs its writes through `serialQueue`.
- Tests never reach a real provider or the real profile. A decision made in Electron glue is tested
  with a mocked `electron` (`src/main/tab-manager.test.ts`).
- UI text in English, README in French, comments in English explaining the why.
- Conventional commits.
