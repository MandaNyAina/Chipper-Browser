# Releases and auto-update Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every green merge to `main` publishes a version for three systems, and a toolbar button installs it.

**Architecture:** Decisions (versions, signed manifest, restored tabs) are pure in `src/shared/update.ts`. `src/main/updater.ts` checks, downloads and verifies; `src/main/update-installer.ts` replaces the app on each system. CI builds, really updates, then publishes.

**Tech Stack:** Electron 45, TypeScript strict, vitest, @electron/packager, electron-builder (NSIS and AppImage from the packaged folder), GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-28-releases-auto-update-design.md`

## Global Constraints
- Fail closed: an unsigned, older, altered or misnamed update is refused and nothing is replaced.
- No page address in logs. UI text in English, README in French.
- Chipper Agent Browser never gets an update feed.

## Review Focus
- Update with a full disk or a lost network: the button comes back, the running app is untouched.
- App in a folder the user cannot write: refused before the download, with a message.
- Open tabs: the user's come back, the agent's do not.
- Replay of an old signed manifest: never a downgrade.
- Second click during a download: ignored.

### Task 1: Decisions
- [ ] `src/shared/update.ts` + test: `isNewer`, `readRelease`, `updateFor`, `fileAddress`, `restorableTabs`.
### Task 2: Download, verify, install
- [ ] `src/main/updater.ts`, `src/main/update-installer.ts` + tests: refused hash, stalled download, rollback, second click.
### Task 3: Button
- [ ] op `update.install` (toolbar only), event `update.changed`, `ui/index.html`, `ui/js/app.js`, `styles/pages/app.css`, `TabManager.userAddresses()`, wiring in `main.ts`.
### Task 4: Windows and Linux
- [ ] Native frame, menu, no plain-text key storage on Linux, MCP refused with a reason on Windows, icons.
### Task 5: Packaging and release
- [ ] `scripts/package.mjs` per system, `installers.mjs`, `version.mjs`, `release-manifest.mjs` + tests; `e2e/update.mjs`; `.github/workflows/ci.yml`.
### Task 6: Documentation, repository settings, pull request
- [ ] README, `docs/development.md`, CLAUDE.md; key, `release` environment, protected `main`.
