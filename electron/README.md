# Chipper Browser (Electron)

The Chipper Browser UI and policies on Electron, written in TypeScript. It exists because the
prebuilt CEF of the Rust build has no proprietary codecs, so H.264 / AAC / HLS players (Vidzy,
Uqload, Filmoon, Dood...) cannot play there. Electron's Chromium decodes them.

## Commands

```sh
npm install
npm run typecheck     # tsc --noEmit
npm run lint          # eslint (strict, type-checked)
npm test              # vitest
npm start             # build + run
npm run package       # build + out/Chipper Browser Electron-darwin-<arch>/*.app (ad-hoc signed)
```

Install by copying the `.app` into `/Applications`. Data lives in
`~/Library/Application Support/Chipper Browser Electron` (never in the Rust build's
`Chipper Browser` folder: two different Chromium builds must not share a profile).

## Layout

| Path | Role |
|---|---|
| `src/shared/` | Pure logic, no Electron import, unit tested: address bar, blocklist patterns, popup policy, favicon choice, bridge protocol and sender check, DNS and user agent settings. Ported from `chipper-core`. |
| `src/main/` | Electron main process: window, tabs, `chipper://` scheme, request filter (blocklist then ad engine), bridge handler, stores (blocklist, bookmarks, history). |
| `src/preload/` | Gives `chipper://` pages `window.cefQuery`, only on `chipper:` pages. |
| `ui/` | The toolbar and internal pages, copied unchanged from the Rust build. |

## Rules carried over from the Rust build

- Every bridge message is size-capped, parsed into a typed op, and checked against the page
  that sent it (decided from the frame's URL by the main process, never from the message).
- Permissions are deny by default; camera, microphone and screen capture are never granted.
- A request is blocked by the user's blocklist first, then the ad engine; an engine error
  blocks (fail closed).
- Popups: http(s) only, not blocklisted, not listed by the ad engine, needs a user gesture,
  one per real input event.
- History, favicons and caches stay local. Favicons are fetched without credentials.
- Files are written atomically (0600, directories 0700) and never overwrite one that could
  not be read.

## Decisions to know about

- **Secure DNS is on** (`src/shared/dns.ts`, DNS-over-HTTPS to Cloudflare, system resolver as
  fallback). Some home or ISP resolvers cannot resolve the hosts streaming players use (seen
  with Vidzy, Voe and Dood hosts); the host names you visit go to the DoH provider instead of
  only to your resolver. Page content, history and bookmarks are never sent.
- The user agent is Chrome's (`Chrome/<major>.0.0.0`, no Electron or app token), set on the app
  so out-of-process iframes (where players live) get it too.

## Not done yet

- The address-bar suggestion dropdown (`history.suggest` returns nothing).
- The tab-under rule of the Rust build (the popup policy and blocked-navigation close rule are
  ported).
- Cosmetic ad filtering (network blocking only).
- Voe's player stays idle (JW Player shows its splash; cause not found: it is not codecs, DNS,
  the user agent or `ima3.js`). Dood may show a Cloudflare check that needs a human click.
- Developer ID signing and notarization.

## Debug only

`CHIPPER_DEBUG_PORT` (remote debugging) and `CHIPPER_PROFILE_DIR` (profile in another folder)
are read only when the app is not packaged.
