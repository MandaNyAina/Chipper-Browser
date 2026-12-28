# Development notes

Chipper Browser on Electron, written in TypeScript. The earlier Rust/CEF build (`chipper-core`, `chipper-app`,
still named in some comments) is kept in the `archive/rust` branch.

## Commands

```sh
npm install
npm run typecheck     # tsc --noEmit
npm run lint          # eslint (strict, type-checked)
npm test              # vitest
npm run e2e:driver    # the agent's tab driver against hostile local pages, in a real Electron
npm run e2e:agent-tab # the agent's tabs, process and coordinator together, in a real Electron
npm run e2e:agent     # the real app from end to end: scripted model, local pages, own profiles
npm run e2e:requests  # how the DevTools protocol treats requests, on a local site, in a real Electron
npm run e2e:mcp       # the MCP server in the real app, with a real MCP client through `nc -U`; the export runs with Playwright
npm run e2e:suggest   # the list under the address bar, in the real app, on a local server
npm run e2e:agent-browser # Chipper Agent Browser: a whole test, every way out with a witness, isolation, the end
npm run e2e:agent-browser:packaged # the same on the app of out/ (after `npm run package`)
npm run e2e:playwright # the exported tests of e2e/playwright, with Playwright (`npx playwright install chromium` once)
npm run e2e:packaged  # the agent in the packaged app (after `npm run package`), in another home folder
npm start             # build + run
npm run e2e:sign-in   # what Google's sign-in pages are told about the browser (local servers)
npm run e2e:passkey   # a passkey on a phone, with a helper that plays the phone (macOS)
npm run helper:build  # the helper itself, for `npm start` (needs Rust; `npm run package` builds it too)
npm run helper:test   # its tests, without a phone or Bluetooth
npm run e2e:update    # packages two versions and updates one to the other
npm run package       # build + both apps in out/ (ad-hoc signed)
```

Install by copying the `.app` into `/Applications`. Data lives in
`~/Library/Application Support/Chipper` (never in the old Rust build's
`Chipper Browser` folder: two different Chromium builds must not share a profile).

## Layout

| Path | Role |
|---|---|
| `src/shared/` | Pure logic, no Electron import, unit tested: address bar, blocklist patterns, popup policy, favicon choice, bridge protocol and sender check, DNS and user agent settings. Ported from `chipper-core`. |
| `src/main/` | Electron main process: window, tabs, `chipper://` scheme, request filter (blocklist then ad engine), bridge handler, stores (blocklist, bookmarks, history, approvals, agent files, library). |
| `src/main/mcp/` | The MCP server and the writing of exports into a folder it named. |
| `src/agent-browser/` | Chipper Agent Browser, the second application. Its pure logic is `src/shared/preview-*`. |
| `src/agent/` | The Ask agent's process (an Electron utility process): model, tools, skills. It has no access to the tabs: every tool call is a message the main process decides on (`src/main/agent/`, policy in `src/shared/agent-policy.ts`). |
| `skills/` | What the agent is told: using the browser (and reports), end-to-end tests, automating by requests. The system prompt (`src/agent/run.ts`) routes to them by intent. Read from the archive. |
| `e2e/` | Checks that start a real Electron, and `e2e/playwright/`, where exported tests are put. Not packaged. |
| `src/preload/` | Gives `chipper://` pages `window.cefQuery`, only on `chipper:` pages. |
| `passkey-helper/` | The Rust program that talks to a phone for a passkey. See its README. |
| `ui/` | The toolbar and internal pages, taken from the Rust build. |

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
  so out-of-process iframes (where players live) get it too. Except on `accounts.google.com` and
  `accounts.youtube.com`, which are told Electron's own: Google refuses to sign in a browser that says it
  is Chrome without being it. Requests get it in `src/main/open-agent.ts`, `navigator.userAgent` in the
  preload (`setUserAgent` stops a page that is loading). Everywhere else is not possible: WhatsApp Web and
  Teams refuse Electron's.

- **Passkeys are used from a phone, by QR code** (macOS only). Those of the Mac itself need an entitlement Apple
  gives to paid accounts, and the engine has no window for a phone's. So the preload hands `navigator.credentials`
  requests to `src/main/passkeys.ts` as well as to Chromium (USB keys), and the first answer wins. One request, one
  helper process (`passkey-helper/`), one window without a bridge. The origin is the frame's as Chromium knows it;
  the helper checks it against the domain asked for. Main frame only, active tab only, and only within a minute of
  input from the user (not the agent's), since the last request: neither a page alone nor the agent can open the
  window. A failure is told to the page when the user closes the window: until then a USB key can still answer. Nothing of it is logged. A real
  phone can only be tried by hand; Google's challenge is about 8 KiB, which the tests keep.
- **The agent's key is decrypted on first need** (Ask on the home page, the panel, the settings page),
  never at startup: an ad-hoc build changes its signature each time, so once a provider is set up
  macOS asks for the keychain again after every rebuild, and there must be a window by then. Until
  it is decrypted the agent is not ready, and an ask waits for it instead of going to claude.ai.
- **A tab the agent used keeps `disableDialogs`** (a `webPreferences` field, fixed at creation). When
  the agent lets go of a tab the user used or is looking at, the debugger is detached and the tab is
  throttled and hidden as usual, but its page still cannot show `alert` or `confirm`. Other tabs close.

- **A page cannot carry data out of a read account by sending the agent's tab elsewhere**
  (`src/shared/navigation-fence.ts`). Before each action the gate arms the tab with the tainted origins and the origins
  the approved action goes to; the request filter then cancels, hop by hop (`onBeforeRequest` sees every redirect, meta
  refresh and script navigation), any main-frame load to another origin, and a subframe load redirected from a tainted one.
  Nothing is held open: cancelled first, asked after (`Gate.followStopped`, an ordinary `open_url` approval), so an
  answer that never comes sends nothing. A form is never sent again. Input from the user lifts the barrier; the user's
  own tabs have none. Not covered: what the account page sends by itself (images, `fetch`, scripts). After a Yes, the
  approved site may redirect to another of its own hosts over HTTPS (same registrable domain, `shared/site.ts`).
- **Address-bar suggestions** are ranked in `src/shared/suggest.ts` from history and bookmarks, read at each keystroke
  (`src/main/suggestions.ts`), and drawn by `chipper://suggest/` in a view above the page that never takes the keyboard.
  The list page reports a row number, never an address.

## Requests: what the protocol does

Seen with Electron 45.8.2 by `npm run e2e:requests`, which fails when one of these stops being true.

| # | Question | Answer |
|---|---|---|
| 1 | `fetch` from `Page.createIsolatedWorld` | The site's `Origin`, `Sec-Fetch-Site: same-origin`, the HttpOnly cookie. A `window.fetch` patched by the page is not called. |
| 2 | The page's CSP | It applies: `connect-src 'none'` gives `TypeError: Failed to fetch`, nothing leaves, and the page gets a `securitypolicyviolation` event with the address. |
| 3 | `urlFragment` | Holds the nonce in `Network.requestWillBeSent` and `Fetch.requestPaused`, with the same `networkId`. Not in the URLs of the protocol, the site's log, the answer's `url` or the page's resource timings. `webRequest` listeners do see it. |
| 4 | Redirects under `Fetch.enable` `*` | One pause per hop, before it leaves, with the same `networkId`; `failRequest` keeps the hop from leaving. The fragment is **not** reliable after the first hop: a site replaces it with a `Location` that has its own. A hop that needs a preflight pauses first as an `OPTIONS` with another `networkId` and no `redirectedRequestId`; only `initiator.requestId` of its `Network.requestWillBeSent` names our request. |
| 5 | The page's own requests meanwhile | Each is paused with a `networkId`, and goes through once continued: fetch, XHR, script, frames of both hosts, navigation, a preflight and its request. `webRequest` comes first: a request it blocks from the start never pauses. A blocked hop pauses now and then (a few times in 100); it never leaves either way. |
| 6 | CORS preflight | Pauses, before the request, with the nonce and a `networkId` of its own. The request pauses once the `OPTIONS` was answered. Refusing the `OPTIONS` stops both. `cache: "no-store"` adds no header to it. |
| 7 | Service worker | It never gets a request of the isolated world, without any bypass: not a same-origin one, its redirect, nor a POST to another origin. All of them are paused. `Network.setBypassServiceWorker` would also take the worker from the page's own requests. |
| 8 | `getResponseBody` at `loadingFinished` | The body, also when the page leaves right after (10 of 10 to its own site, 10 of 10 to another). Over `maxResourceBufferSize`: "Request content was evicted from inspector cache". Asked after the page left: "No resource with given identifier found". |
| 9 | Request bodies | `Fetch.requestPaused` has the whole body: text (up to 300,000 characters tried), a `Blob`, a form with an in-memory file. `Network.requestWillBeSent` leaves out the last two, and a body over `maxPostDataSize`; `getRequestPostData` gives them whole. |
| 10 | A stream read with `getReader()` | One chunk at a time in a view that is not shown, also after `Fetch.disable`. `AbortController` closes the connection at the site. (The page reports `visible`: agent tabs have `backgroundThrottling: false`.) |
| 11 | Cookies | `Network.getCookies` gives HttpOnly values, but only the cookies of the page's address: one with `Path=/api` is missing unless that address is in `urls`. `session.cookies.get({})` gives them all, HttpOnly included. |
| 12 | Stopping while a request is paused | `Fetch.disable`, and detaching the debugger, **let a paused request leave**. Refusing it with `failRequest`, aborting the page's `fetch`, waiting for it to settle and only then disabling keeps it in, also when the redirect had not come yet. |

A note the agent remembers is given to every later conversation, so what was read on an account could
leave from there unasked. The sites of the conversation that took each note are kept beside the notes
(`agent/memory/origins.json`, their union) and taint the conversations that are given them. Notes with no such file
count as read from a source that no address matches (`UNKNOWN_SOURCE`): whatever goes to a site is asked, with no
"Always", until the user clears the memory in the settings.

`src/main/agent/request-sender.ts` rests on this. A request of the agent is a `fetch` of the isolated
world; interception is on from before it starts until its headers came, or until it was refused, aborted
and settled. While a page does not answer, interception stays on and the next request of that tab waits.
Closing a tab, the window or the app waits for that end, 5 s at most, only when a request is on its way.
The page can read the address of such a request (its CSP events, its resource timings), so once an
account was read the page that sends counts as much as the site that gets it.

An answer is read piece by piece in the page and looked at every 250 ms (`src/shared/stream.ts`): it ends when the
site closes it, at the marker that was given, after 3 s without anything new once it began (a part, told as
such), or at its time. A page too busy to answer for a second starts that silence again. One over 1 MiB
is cut, and is a part too. Stop, closing the
tab or the window, and quitting abort it. A chat that shows no request is followed with `read` and `settled`.

**What may change something** (POST, PUT, PATCH, DELETE, or an address that names a change) is asked about and leaves
once. A GET or HEAD is never taken for a purchase; a write is one when its address, its GraphQL operation or a name in
its body says so. Nothing tries one again:

- Chromium does, by itself: when a connection that was used before is lost with no answer, it sends the request again,
  a POST included, and DevTools shows one pause (probe 24: a page's POST reaches the site 2 or 3 times). So right
  before such a request goes on, `connections.ts` makes the browser open new connections, on which it does not. The page's
  own requests are kept back from when the write is paused until its headers leave, and those let go before must have
  their connection first (2 s at most): a page that polls would open a connection and leave it idle. If any of this
  fails, nothing is sent. When the headers have not left 5 s after the write was let go, the page's requests to other sites
  go on; if one to the same site waits, the write is given up first, as uncertain, and then the page goes on.
- So "leaves once" holds for HTTP/1.1 and HTTP/2 and for the requests of that page. It does **not** cover HTTP/3, which
  stays enabled (the user's choice) and was not tried, nor another tab or a worker that asks the same site for something in
  those milliseconds: the browser may then still repeat a write whose connection is lost.
- None of this is promised by Electron: probe 24 must pass at each upgrade.
- "Nothing was sent" is only said when it was never let go and the interception held all along. 408, 5xx, no answer,
  an answer that is cut or silent, a failure after a redirect: it may have been done. Any other 4xx is the refusal of
  the site. After each of these, an "Always" does not cover the same request again in that run; a later run does not ask.
- The approval is for one request in one document: a page loaded again or left while the card is shown sends nothing.

### "Always"

Any question can be answered with "Always" (the user's choice): payments, deletions, texts to type and notes included.
What keeps this safe is that a rule (`src/shared/approval-rule.ts`) covers the very action that was approved:

- What its fields do not tell is in a SHA-256 (`pin`): the text typed, the value chosen, the note, the key, a script in an
  href, the row of a list. No such value is written to `approvals.json`. An element in a row always has its row in the
  rule, even alone in its list; so do its heading, its zones and all the text of the dialog it is in: one address may show
  several. One that no description fits is known by its rank and the whole text of the page.
  Between two looks at one page, for an answer given once, the text of the page does not count, but that of the dialog does, except a countdown such as `0:09` or `9 s` (`look`), or a
  clock would make the question come back without end.
  When not even that can be read, nothing would say what the rule covers: "Always" is not offered.
- A request is its fingerprint. Only values of the query or of a JSON or form body may change, and only those the user
  ticked, found again in the main process. A batch, an operation that cannot be told and a text are fixed whole.
  A value from an earlier answer is fixed too: the model chose what its name stands for. The page's origin counts.
- A request that takes a value of the page (`meta`, `cookie`, `local`, `session`, `header`) is covered from that very page
  only, its path and query included. In the body such a value is fixed too, and compared again right before it is sent,
  unless its name is that of a token (`isToken` in `request-policy.ts`); the card tells which ones are not fixed. A secret
  that would go to one more place where the page was not seen sending it asks again.
- A maximum is needed when a total can be read, and compared each time. A rule given without one only holds while
  no total can be read. It is the total of the page, not of the request: so a ticked field that reads as a number above
  the maximum is refused, then asked about. What leaves an account is allowed for the accounts read when it was granted.
- A rule is for one reason: the same action asked for another one asks once more.
- In one run (`RunControl.doubted`, shared with the entries a task runs) nothing with an unknown or refused result is
  done again unasked, an address that did not open included (known by its address, wherever the tab is), nor the same request with another value in a field that may change.

### Saved requests

A library entry is version 2 only when it has a request or a read that waits for its text; anything
else is still written as version 1. A saved request holds references to the secrets of the page
(`{"ref":"meta","name":"csrf-token"}`), never their values: every name and value is checked when the
step is recorded, and one doubt keeps the whole task from being saved. A replay
(`src/main/agent/replay-request.ts`) gives the page 15 s to be seen sending the request and its
secrets, then goes through the gate; a write asks at once. Only a read that needed no
approval and names no change is tried a second time. The step says whether the site gave JSON, a page
or a text: another kind fails, and so does an answer that is cut, hidden, or whose secrets cannot all
be known. A read that waits compares the text with what it was before the last action, and does not
count silence while a request of that action, or of the page that was just opened, is under way.

**A write first done by clicking** (`src/shared/observed-write.ts`). After a click or a key, the tool runner
takes what the page sent from the recorder (the CDP events already seen, nothing is asked of the site) and
keeps with the step either a request or the reason why there is none. The request is built only when exactly
one change was sent, to its own site, answered 2xx without GraphQL errors, with a JSON or form body that
holds no one-time value, and every secret in it has a reference the page was seen or is known to use. The
save screen offers it (`SaveChoices.requests`); the click is the default. Parameters and steps that only
prepared the click are refused with it: the request carries the recorded values.

**Waiting at a replay.** A `fetch` whose headers came and that received nothing for 3 s no longer keeps the
next step waiting (a page may never read the body; Chromium stops reading a very large unread one and never
says it finished). Event streams and JSON lines are waited for, and a `read` that waits for its text still
counts them all.

**Finding an element again** (`src/shared/target.ts`). Exact description first. Only when nothing matches, a
heading may differ by a count or a date of update. A row recorded for a replay is named by its one
identifier cell when it has one (an address of mail only when no other column is headed as an identifier: it may be that of
a person, not of the record). The approval rules still use the whole row.

### Checked from end to end

`npm run e2e:agent` ends with scenarios on the site of `e2e/requests/site.cjs`, in a profile of their own: a list read
and replayed, an order made and replayed (one card and one POST each), an answer in pieces, and a page that asks for its
token to be sent to another origin. Their provider is a stand-in for Ollama, not `CHIPPER_FAKE_MODEL`: it keeps every
request it gets, so the last check looks for the site's secrets in all the model was told, and in all of `library/`
and `agent/`. The page's text is not masked, as anywhere else: the site does not show its secrets.
A reference the page was not seen sending, to its own site (`unseen-reference`), is covered by unit tests only.

## MCP

`src/main/mcp/server.ts` serves JSON-RPC, one message a line, on `<profile>/mcp/chipper.sock`, only while the setting is on
(`mcp` in `agent/settings.json`). The stdio bridge is macOS's `nc -U`: nothing of ours to ship, and no fuse to weaken
(`RunAsNode` stays off). The protocol is written by hand (`src/shared/mcp.ts`, four methods and a notification) so that the app
ships no web server; `@modelcontextprotocol/sdk` is a dev dependency, the client of `e2e:mcp`. A socket path is limited
to 103 bytes: a profile under a very long home cannot serve, and the settings say so.

A connection that calls a tool gets an `ExternalSession` (`src/main/agent/external.ts`): a `Run`, a `ToolRunner`, a
trace and a tab of its own, on the coordinator's one place for what runs, held only while a call is under way. Tools are
those of the agent (`src/shared/tool-specs.ts`) but `remember` and `save_report`; recording adds `new_recording`,
`show_recording`, `save_entry` (same `entryOf` as the save screen, confirmed by the user) and `export_test`. The gate is
unchanged. On top of it, what comes from a listed account is held back until the user says yes (`Gate` records every
account read in `RunControl.readAccounts`), and the accounts read over MCP stay tainted for every later connection until
the app quits.

## Chipper Agent Browser

A second application on the same engine (`src/agent-browser/`), for the agents of another program to try the local preview
of a project. Its entry point is written in the archive when it is packaged (`scripts/package.mjs`), with its own bundle
identifier, so that macOS never takes one app for the other; neither archive holds the entry point of the other. What
differs is passed to the engine as options (`DriverOptions`, `Reach`, `ExternalHost.isAutonomous`, `ParseOptions`), each absent
in the everyday browser. `src/shared/normal-browser.test.ts` freezes what that one tells programs.

- **Launch**: one argument, the path of a JSON file (`preview-launch.ts`). Anything unexpected ends it with code 2 and a line on
  the standard error. The profile is compared with the user's by device and inode: links and capitals do not get around it.
- **One process, one session**: MCP on the standard input and output. It quits when its input closes, 4.5 s at the latest.
- **Three barriers** (`preview-network.ts`): `host-resolver-rules`, a filter on every request of every type, and a proxy on a port
  where nothing listens for all the rest. The third is for WebRTC over TCP, which asks neither of the others;
  `disable_non_proxied_udp` is for UDP. `e2e:agent-browser` first proves that each way out works without them.
- **State**: pages live in memory partitions. A replay gets a new one, so it starts signed out and leaves the agent's tab alone.
- **Test accounts**: values come on the first line of the input. `type` steps hold `account: true` and the name. A filled field
  is secret from then on, and every answer is masked (`preview-accounts.ts`), also JSON, address, HTML and base64 forms.
- **Dialogs** are accepted, but `prompt`, which Electron does not have: a page that calls it gets an error.
- **Size**: `Emulation.setDeviceMetricsOverride` at one pixel per CSS pixel, no touch and no phone identity.
- The user's clicks stay on a transparent view of ours that covers the page.

## Playwright export

`src/shared/playwright.ts` turns a saved test into a `.spec.ts` (role and name locators); the library page writes it in
`<profile>/library/exports/`. It holds no typed, chosen, parameter, address or row value (environment variables, also where a
name or an expected text repeats one, whole words in any capitals), nor a path part that does not read as words or
follows one such as `reset` or `invite`, and it fails as a whole on a step it cannot do as a replay does. A step that
opened a tab (`popup`) waits for it, and the test goes on there. Rows are matched by a helper in the page, compared whole.
Looser than a replay: "under a heading" is "anywhere after it", and Playwright asks no approval.

`e2e/playwright/tests/` holds two examples that the app itself exported: `e2e:agent` checks that it still exports
exactly them (`UPDATE_EXAMPLES=1` writes them again), and `e2e:playwright` runs them on the pages of `e2e/www`. Their
variables are set in `playwright.config.mjs`. Not part of `npm test`: it needs a downloaded
browser. CI installs the Chromium headless shell alone and runs them.

Playwright's codegen is not used to observe: a replay already needs no model, and a second driver on the agent's tab
would act beside the approval gate.

## Ad engine: timing, cost and failure policy

- Start: `ads.start()` reads the cache (a few ms) and runs in parallel with the other stores;
  the first tab is created after it, so a normal start never sees a blocked window.
- While the engine has no lists (first run, no cache) it **refuses every web request and
  popup** (as the Rust app does). After 5 s (`LOAD_TIMEOUT_MS`) it gives up waiting, logs a
  warning, shows "failed" on the blocklist page and runs with the user's blocklist only; a
  download that ends later still replaces that state.
- A stale cache (over a day old) is used at once and refreshed in the background. A failed
  refresh keeps the current engine and retries with a growing delay (1 min doubling, at most
  6 h); a successful one swaps the engine and is repeated daily.
- Downloads: HTTPS only, 30 s and 32 MiB per list, body counted while read; the cache file is
  read with a 64 MiB cap and written atomically (0600).
- Cost, measured once with `node scripts/measure-ad-engine.mjs` (Apple silicon, Ghostery "ads
  and tracking", 5.6 MiB of rules): download about 2.0 s (network, not CPU), **compile 358 ms**
  (blocks the main process once a day, at most), serialize 9 ms, **cache load 7 ms** (every
  start), match 2.7 us per request. The compile is not moved to a worker: 0.36 s a day is not
  worth a second process, and nothing heavy is on the request path (a match is a lookup).
- Request path: `RequestFilter` parses the URL once for the blocklist; the ad engine's
  `fromElectronDetails` parses it again (tldts). Passing the parsed host to
  `Request.fromRawDetails` would still need the registrable domain, so the second parse is
  kept: removing it would mean re-implementing the engine's request type mapping. Not changed.

## Fullscreen

`src/shared/fullscreen.ts` (pure, truth-table tested) decides: an HTML fullscreen (video) enters
OS fullscreen only if the window was not in it, and leaves it only in that case. One tab owns
the HTML fullscreen; it ends when that tab closes, when another tab is activated, or when
another tab asks for it. A page's exit is requested with `document.exitFullscreen()` (Electron
has no call for it). Not ported from the Rust controller: window bounds restore and telling the
user's own fullscreen toggle apart from ours while a transition is pending.

## Tab strip payload

Every `tabs.changed` carries each tab's favicon as a data URL because the toolbar replaces its
whole list from it (`ui/js/app.js` reads `t.favicon` every time) and `ui/` was not changed for this.
Measured: 20 tabs with 3 KB icons = 82 KB per update, `JSON.stringify` 0.12 ms; updates are
coalesced per event-loop turn. Left as it is; the fix (send icons only when changed) needs a
toolbar change. Icons are cached by URL (64 entries) so a site's icon is downloaded once.

## Releases and updates

- **Release**: a push to `main` runs CI, then the `publish` job when all of it is green. The version comes from
  `scripts/version.mjs`: the last tag raised (`feat`: minor, else patch), or `package.json`'s when it is higher,
  which is how a major is made. Nothing is committed back. Merges that wait for a release go out together.
- **Trust**: neither Apple nor Microsoft vouches for our files, so `latest.json` is signed (Ed25519) and holds the
  hash of each. The public key is in `package.json` (`update`), written in the archive when packaged; the private
  one is the secret `UPDATE_SIGNING_KEY` of the `release` environment, which only `main` can use. If it is lost,
  installed browsers can never be updated again: keep a copy outside GitHub.
- **Install** (`src/main/update-installer.ts`): all that can fail is done while the browser runs; on `will-quit` it
  only swaps names (macOS, Linux) or starts the installer (Windows). Squirrel.Mac is not used: it refuses an ad-hoc
  signature. The staging folder is next to the app, and the next start removes it.
- **Test**: `e2e/update.mjs` packages two versions with a key of its own and updates one to the other. In CI on
  macOS it does so in `/Applications`.

## Not done yet

- Suggestions do not count typed addresses apart from clicked ones (the Rust build did).
- The tab-under rule of the Rust build (the popup policy and blocked-navigation close rule are
  ported).
- Cosmetic ad filtering (network blocking only).
- Voe's player stays idle (JW Player shows its splash; cause not found: it is not codecs, DNS,
  the user agent or `ima3.js`). Dood may show a Cloudflare check that needs a human click.
- Developer ID signing and notarization, and with them the passkeys kept on the Mac.
- Passkeys from a phone on Windows and Linux.

## Debug only

Read only when the app is not packaged (`npm run e2e:packaged` checks it):

- `CHIPPER_DEBUG_PORT`: remote debugging.
- `CHIPPER_PROFILE_DIR`: profile in another folder, with a mock keychain.
- `CHIPPER_PASSKEY_HELPER`: another program in place of the passkey helper.
- `CHIPPER_FAKE_MODEL`: a JSON script that replaces the agent's model (`e2e/scripts/`).
- `CHIPPER_AGENT_ALLOW_LOOPBACK=1`: the agent may use pages served on this computer.
