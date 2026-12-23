// Asks a real Electron how the Chrome DevTools Protocol behaves where the requests feature rests on it.
// `npm run e2e:requests`: one line per probe with what was seen, exit code 1 when one is not as
// written in docs/development.md. Local pages only, and the window stays off the screen.
"use strict";

const { app, BaseWindow, WebContentsView, session } = require("electron");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { AGENT_VIEW_PREFERENCES } = require("../../dist/main/agent/driver.js");
const { startSite, SESSION, TOKEN, SCOPED } = require("./site.cjs");

const MIB = 1024 * 1024;
const BUFFERS = { maxTotalBufferSize: 16 * MIB, maxResourceBufferSize: 2 * MIB };
const NONCE = "#chipper-4f1d";

const profile = mkdtempSync(join(tmpdir(), "chipper-e2e-"));
app.setPath("userData", profile);
app.commandLine.appendSwitch("host-resolver-rules", "MAP * 127.0.0.1");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, test, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await test();
    if (found) return found;
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await sleep(20);
  }
}

function finish(code) {
  rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
setTimeout(() => {
  console.log("FAIL the run took too long");
  finish(1);
}, 120_000);

let failures = 0;
/** Runs one probe. It gives what must be true, by name, and what was seen besides. */
async function probe(number, name, body) {
  let missing;
  let seen;
  try {
    const result = await body();
    missing = Object.keys(result.expect).filter((key) => result.expect[key] !== true);
    seen = result.seen;
  } catch (error) {
    missing = [error.message];
  }
  failures += missing.length === 0 ? 0 : 1;
  console.log(missing.length === 0 ? "ok  " : "FAIL", number, name, missing.length === 0 ? "" : `NOT: ${missing.join("; ")}`, JSON.stringify(seen) ?? "");
}

/** Run in the isolated world: one `fetch`, told as plain data. */
async function pageFetch(url, options) {
  try {
    const answer = await fetch(url, options);
    return { status: answer.status, url: answer.url, text: await answer.text() };
  } catch (error) {
    return { error: String(error) };
  }
}

async function run() {
  const site = await startSite();
  const { port, log } = site;
  const home = `http://localhost:${port}`;
  const other = `http://127.0.0.1:${port}`;
  const logged = (path, host = `localhost:${port}`) => log.filter((entry) => entry.host === host && entry.url.split("?")[0] === path);

  // Stands for the browser's own filter, which must still win.
  const filtered = [];
  session.defaultSession.webRequest.onBeforeRequest((details, respond) => {
    filtered.push(details.url);
    respond({ cancel: new URL(details.url).pathname === "/blocked" });
  });

  const window = new BaseWindow({ width: 900, height: 700, x: -5000, y: 0, show: false });
  window.showInactive();

  /** A new tab, as the agent's are, with its debugger attached. */
  async function openTab(path) {
    const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, ...AGENT_VIEW_PREFERENCES } });
    window.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 900, height: 700 });
    const contents = view.webContents;
    const cdp = contents.debugger;
    cdp.attach("1.3");
    const events = [];
    const listeners = new Set();
    cdp.on("message", (_event, method, params) => {
      events.push({ method, params });
      for (const listener of listeners) listener(method, params);
    });
    const send = (method, params) => cdp.sendCommand(method, params);
    await contents.loadURL("about:blank");
    await send("Page.enable");
    await send("Network.enable", BUFFERS);
    await contents.loadURL(home + path);

    const tab = {
      view,
      contents,
      events,
      send,
      js: (code) => contents.executeJavaScript(code),
      on: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      sent: (path) => events.filter(({ method, params }) => method === "Network.requestWillBeSent" && new URL(params.request.url).pathname === path).map(({ params }) => params),
      /** A function to call in a new isolated world of the page. */
      world: async () => {
        const { frameTree } = await send("Page.getFrameTree");
        const { executionContextId } = await send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "chipper-probe" });
        return async (fn, ...values) => {
          const { result, exceptionDetails } = await send("Runtime.callFunctionOn", {
            functionDeclaration: fn.toString(), executionContextId, awaitPromise: true, returnByValue: true, arguments: values.map((value) => ({ value })),
          });
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        };
      },
      /** Pauses every request; `isAllowed` says whether one goes on. */
      intercept: async (isAllowed = () => true) => {
        const pauses = [];
        const off = tab.on((method, params) => {
          if (method !== "Fetch.requestPaused") return;
          const pause = {
            method: params.request.method, url: params.request.url, fragment: params.request.urlFragment ?? null,
            networkId: params.networkId ?? null, isRedirect: params.redirectedRequestId !== undefined, logSize: log.length,
          };
          pauses.push(pause);
          const done = isAllowed(pause)
            ? send("Fetch.continueRequest", { requestId: params.requestId })
            : send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" });
          done.catch((error) => (pause.error = error.message));
        });
        await send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
        const stop = async () => {
          off();
          await send("Fetch.disable");
        };
        return { pauses, stop };
      },
      close: () => {
        cdp.detach();
        window.contentView.removeChildView(view);
        contents.close();
      },
    };
    return tab;
  }

  /** Runs `body` in a tab of its own. */
  const withTab = async (path, body) => {
    const tab = await openTab(path);
    try {
      return await body(tab);
    } finally {
      tab.close();
    }
  };
  const withToken = (extra = {}) => ({ headers: { "x-csrf-token": TOKEN }, ...extra });
  const post = (extra = {}) => ({ method: "POST", headers: { "content-type": "application/json", "x-csrf-token": TOKEN }, body: "{}", ...extra });

  await probe(1, "fetch from an isolated world", () =>
    withTab("/app.html", async (tab) => {
      await tab.js("loaded");
      await tab.js("window.calls = 0; const real = window.fetch; window.fetch = (...all) => { calls += 1; return real(...all); }; 0");
      const world = await tab.world();
      const answer = await world(pageFetch, "/api/orders", post());
      const [entry] = logged("/api/orders").filter(({ method }) => method === "POST");
      return {
        expect: {
          "accepted by the site": answer.status === 201,
          "the site's Origin": entry?.headers.origin === home,
          "the HttpOnly cookie": entry?.headers.cookie?.includes(SESSION) === true,
          "the page's fetch is not called": (await tab.js("calls")) === 0,
        },
        seen: { status: answer.status, origin: entry?.headers.origin, site: entry?.headers["sec-fetch-site"] },
      };
    }));

  await probe(2, "the page's CSP", () =>
    withTab("/csp.html", async (tab) => {
      await tab.js("window.violations = []; document.addEventListener('securitypolicyviolation', (event) => violations.push(event.blockedURI)); 0");
      const before = logged("/api/echo").length;
      const answer = await (await tab.world())(pageFetch, "/api/echo", {});
      const fromPage = await tab.js(`(${pageFetch})("/api/echo", {})`);
      return {
        expect: {
          "the page itself is refused": fromPage.error !== undefined,
          "the isolated world is refused too": answer.error !== undefined && logged("/api/echo").length === before,
        },
        seen: { answer, violations: await tab.js("violations") },
      };
    }));

  await probe(3, "urlFragment holds the nonce", () =>
    withTab("/app.html", async (tab) => {
      const world = await tab.world();
      const { pauses, stop } = await tab.intercept();
      const answer = await world(pageFetch, `/api/echo?probe=3${NONCE}`, {});
      await stop();
      const [sent] = tab.sent("/api/echo");
      const entry = log.find(({ url }) => url.startsWith("/api/echo?probe=3"));
      return {
        expect: {
          "in Network.requestWillBeSent": sent?.request.urlFragment === NONCE,
          "in Fetch.requestPaused": pauses[0]?.fragment === NONCE,
          "the same networkId": pauses[0]?.networkId === sent?.requestId,
          "never at the site": entry !== undefined && !JSON.stringify(log).includes(NONCE.slice(1)),
        },
        seen: {
          urlHasIt: sent?.request.url.includes(NONCE), answerUrlHasIt: answer.url.includes(NONCE),
          webRequestHasIt: filtered.some((url) => url.includes(NONCE)),
          pageTimingHasIt: await tab.js(`performance.getEntriesByType("resource").some(({ name }) => name.includes("${NONCE}"))`),
        },
      };
    }));

  await probe(4, "one pause per redirect", () =>
    withTab("/app.html", async (tab) => {
      await tab.js("loaded");
      const world = await tab.world();
      const go = async (path, options, isAllowed) => {
        const start = log.length;
        const { pauses, stop } = await tab.intercept(isAllowed);
        const answer = await world(pageFetch, path + NONCE, options);
        await sleep(200);
        await stop();
        return { pauses, answer, reached: log.slice(start), start };
      };
      const hops = ({ pauses }) => pauses.map(({ method, url }) => `${method} ${url.replace(home, "")}`);
      const isHere = ({ url }) => url.startsWith(home);
      const same = await go("/redirect/same", withToken());
      const login = await go("/redirect/login", withToken());
      const followed = await go("/redirect/other", {});
      const refused = await go("/redirect/other", {}, isHere);
      const refusedToken = await go("/redirect/other", withToken(), isHere);
      const renamed = await go("/redirect/fragment", {}, isHere);
      const renamedToken = await go("/redirect/fragment", withToken(), isHere);
      // What a sender that follows its request by networkId alone lets out: the preflight has an id of its own.
      let ownId = null;
      const byId = await go("/redirect/fragment", withToken(), ({ networkId, url }) => networkId !== (ownId ??= networkId) || url.startsWith(home));
      const preflight = byId.pauses.find(({ method }) => method === "OPTIONS");
      const told = tab.events.findIndex(({ method, params }) => method === "Network.requestWillBeSent" && params.requestId === preflight?.networkId);
      const paused = tab.events.findIndex(({ method, params }) => method === "Fetch.requestPaused" && params.networkId === preflight?.networkId);
      const initiator = tab.events[told]?.params.initiator;
      const repeated = await go("/redirect/307", post(), ({ isRedirect }) => !isRedirect);
      const away = ({ reached }) => reached.filter(({ host }) => host === `127.0.0.1:${port}`).length;
      return {
        expect: {
          "same: two pauses": hops(same).join() === "GET /redirect/same,GET /api/orders" && same.answer.status === 200,
          "a hop is paused before it leaves": same.pauses[1]?.logSize === same.start + 1,
          "login: two pauses": hops(login).join() === "GET /redirect/login,GET /login.html",
          "other, let through, is reached": away(followed) === 1,
          "other, refused, is never reached": away(refused) === 0 && refused.answer.error !== undefined,
          "nor with a header that needs a preflight": away(refusedToken) === 0 && refusedToken.answer.error !== undefined,
          "a site can replace the fragment on a hop": renamed.pauses[1]?.fragment === "#other" && away(renamed) === 0,
          "but not the networkId": renamed.pauses[1]?.networkId === renamed.pauses[0]?.networkId && renamed.pauses[1]?.isRedirect === true,
          "a preflight after a hop has neither": renamedToken.pauses[1]?.method === "OPTIONS" && renamedToken.pauses[1].fragment === "#other" && renamedToken.pauses[1].networkId !== renamedToken.pauses[0].networkId,
          "refusing by networkId lets out that preflight only": byId.reached.filter(({ host }) => host === `127.0.0.1:${port}`).map(({ method }) => method).join() === "OPTIONS",
          "which does not hold the token": !JSON.stringify(byId.reached.filter(({ host }) => host === `127.0.0.1:${port}`)).includes(TOKEN),
          "its initiator names our request": initiator?.type === "preflight" && initiator.requestId === byId.pauses[0].networkId,
          "307 pauses the second POST": hops(repeated).join() === "POST /redirect/307,POST /api/orders" && repeated.reached.length === 1,
        },
        seen: {
          hopFragment: same.pauses[1]?.fragment, sameNetworkId: same.pauses[0]?.networkId === same.pauses[1]?.networkId,
          isRedirect: same.pauses.map(({ isRedirect }) => isRedirect), withToken: hops(refusedToken),
          byId: hops(byId), initiatorToldBeforePause: told < paused,
        },
      };
    }));

  await probe(5, "the page's own requests while Fetch is on", () =>
    withTab("/app.html", async (tab) => {
      await tab.js("loaded");
      const { pauses, stop } = await tab.intercept();
      const start = log.length;
      const results = await tab.js(`(async () => {
        const loads = (tag, address) => new Promise((resolve) => {
          const element = document.createElement(tag);
          element.onload = () => resolve("load");
          element.onerror = () => resolve("error");
          element.src = address;
          document.body.append(element);
        });
        const get = (address) => fetch(address).then(({ status }) => status, () => "refused");
        const xhr = new Promise((resolve) => {
          const request = new XMLHttpRequest();
          request.onloadend = () => resolve(request.status);
          request.open("GET", "/api/echo?xhr");
          request.send();
        });
        return {
          fetch: await get("/api/echo?fetch"), xhr: await xhr, script: await loads("script", "/asset.js"),
          frame: await loads("iframe", "/login.html"), otherFrame: await loads("iframe", "${other}/login.html"),
          many: (await Promise.all(Array.from({ length: 30 }, (_, index) => get("/api/echo?many=" + index)))).filter((status) => status === 200).length,
          blocked: await get("/blocked"), blockedHop: await get("/redirect/blocked"),
        };
      })()`);
      await tab.contents.loadURL(`${home}/login.html?away`);
      await stop();
      const reached = log.slice(start).map(({ url }) => url);
      return {
        expect: {
          "all go through": results.fetch === 200 && results.xhr === 200 && results.script === "load" && results.frame === "load" && results.otherFrame === "load" && results.many === 30,
          "a navigation too": tab.contents.getURL().endsWith("?away"),
          "blocked ones stay blocked": results.blocked === "refused" && results.blockedHop === "refused" && !reached.includes("/blocked"),
        },
        seen: {
          ...results, pauses: pauses.length, errors: pauses.filter(({ error }) => error).map(({ error }) => error),
          blockedPauses: pauses.filter(({ url }) => url.endsWith("/blocked")).map(({ isRedirect }) => (isRedirect ? "hop" : "direct")),
        },
      };
    }));

  await probe(6, "a CORS preflight", () =>
    withTab("/app.html", async (tab) => {
      await tab.js("loaded");
      const world = await tab.world();
      const go = async (name, isAllowed) => {
        const start = log.length;
        const { pauses, stop } = await tab.intercept(isAllowed);
        const answer = await world(pageFetch, `${other}/api/echo?${name}${NONCE}`, post({ credentials: "include" }));
        await sleep(200);
        await stop();
        return {
          pauses: pauses.map(({ method, fragment, networkId, logSize }) => ({ method, fragment, sameId: networkId === pauses[0].networkId, arrivedBefore: log.slice(start, logSize).map((entry) => entry.method) })),
          reached: log.slice(start).map(({ method }) => method), result: answer.status ?? answer.error,
        };
      };
      const through = await go("through", () => true);
      const refused = await go("refused", ({ method }) => method !== "POST");
      const noOptions = await go("no-options", ({ method }) => method !== "OPTIONS");
      return {
        expect: {
          "goes through once continued": through.result === 200 && through.reached.join() === "OPTIONS,POST",
          "the preflight pauses first, with the nonce": through.pauses.map(({ method, fragment }) => method + fragment).join() === `OPTIONS${NONCE},POST${NONCE}`,
          "a refused POST never leaves, its preflight did": refused.reached.join() === "OPTIONS",
          "a refused preflight stops both": noOptions.reached.length === 0,
        },
        seen: { through, refused, noOptions },
      };
    }));

  await probe(7, "bypassing the service worker for one send", () =>
    withTab("/sw.html", async (tab) => {
      await tab.js("ready");
      await tab.contents.loadURL(`${home}/sw.html`);
      await until("the worker", () => tab.js("navigator.serviceWorker.controller !== null"));
      const world = await tab.world();
      const fromPage = async (name) => (await tab.js(`(${pageFetch})("/api/echo?sw=${name}", {})`)).text;
      const pageBefore = await fromPage("page-before");
      const before = await world(pageFetch, "/api/echo?sw=before", {});
      await tab.send("Network.setBypassServiceWorker", { bypass: true });
      const { pauses, stop } = await tab.intercept();
      const during = await world(pageFetch, `/api/echo?sw=during${NONCE}`, {});
      const pageDuring = await fromPage("page-during");
      await stop();
      await tab.send("Network.setBypassServiceWorker", { bypass: false });
      const pageAfter = await fromPage("page-after");
      const reached = log.filter(({ url }) => url.startsWith("/api/echo?sw=")).map(({ url }) => url.split("sw=")[1]);
      return {
        expect: {
          "the worker answers the page": pageBefore === "from-worker",
          "but not the isolated world, even without the bypass": before.status === 200 && before.text !== "from-worker" && reached.includes("before"),
          "our request reaches the site": during.status === 200 && during.text !== "from-worker" && reached.includes("during"),
          "it is paused": pauses.some(({ fragment }) => fragment === NONCE),
          "the bypass takes the worker from the page too": pageDuring !== "from-worker" && reached.includes("page-during"),
          "the worker answers the page again after": pageAfter === "from-worker" && !reached.includes("page-after"),
        },
        seen: { reached },
      };
    }));

  await probe(8, "getResponseBody at loadingFinished", () =>
    withTab("/app.html", async (tab) => {
      await tab.js("loaded");
      const bodies = new Map();
      const ids = new Map();
      const ask = (requestId) =>
        tab.send("Network.getResponseBody", { requestId }).then(({ body }) => body.length, (error) => error.message);
      tab.on((method, params) => {
        if (method === "Network.requestWillBeSent" && params.request.url.includes("/api/big")) ids.set(params.requestId, params.request.url.split("&name=")[1]);
        if (method === "Network.loadingFinished" && ids.has(params.requestId)) bodies.set(ids.get(params.requestId), ask(params.requestId));
      });
      const body = async (name) => until(name, () => bodies.get(name));
      const get = (name, bytes) => `fetch("/api/big?bytes=${bytes}&name=${name}").then((answer) => answer.text())`;
      await tab.js(`${get("small", 1000)}.then(() => 0)`);
      await tab.js(`${get("near", 2 * MIB - 1000)}.then(() => 0)`);
      await tab.js(`${get("over", 3 * MIB)}.then(() => 0)`);
      const plain = { small: await body("small"), near: await body("near"), over: await body("over") };
      // The page leaves as soon as it has its answer, to its own site and to another.
      const leaving = { same: [], other: [] };
      for (const [kind, target] of [["same", `${home}/app.html`], ["other", `${other}/login.html`]]) {
        for (let index = 0; index < 10; index += 1) {
          await tab.contents.loadURL(`${home}/app.html`);
          const name = `${kind}${index}`;
          const left = new Promise((resolve) => tab.contents.once("did-finish-load", resolve));
          await tab.js(`void ${get(name, 100_000)}.then(() => { location.href = "${target}"; }); 0`);
          await left;
          leaving[kind].push(await body(name));
        }
      }
      const [lateId] = [...ids].find(([, name]) => name === "same9");
      const count = (list) => list.filter((size) => size === 100_000).length;
      return {
        expect: {
          "a body": plain.small === 1000,
          "a body just under the limit": plain.near === 2 * MIB - 1000,
          "over the limit it is refused": typeof plain.over === "string",
          "kept when the page leaves for its own site": count(leaving.same) === 10,
          "kept when it leaves for another": count(leaving.other) === 10,
        },
        seen: { over: plain.over, same: count(leaving.same), other: count(leaving.other), lost: [...leaving.same, ...leaving.other].find((size) => size !== 100_000), askedLate: await ask(lateId) },
      };
    }));

  await probe(9, "getRequestPostData", () =>
    withTab("/app.html", async (tab) => {
      await tab.js("loaded");
      await tab.js(`window.bodies = {
        small: '{"a":"é"}',
        large: JSON.stringify({ text: "é".repeat(150000) }),
        blob: new Blob(["blob-body"]),
        form: (() => { const form = new FormData(); form.append("field", "form-value"); form.append("file", new File(["file-body"], "a.txt")); return form; })(),
      }; 0`);
      const seen = {};
      for (const name of ["small", "large", "blob", "form", "capped"]) {
        if (name === "capped") {
          await tab.send("Network.enable", { ...BUFFERS, maxPostDataSize: 65_536 });
          await tab.js("bodies.capped = bodies.large; 0");
        }
        await tab.js(`fetch("/api/echo?post=${name}", { method: "POST", body: bodies.${name} }).then((answer) => answer.text())`);
        const sent = await until(name, () => tab.sent("/api/echo").find(({ request }) => request.url.endsWith(`=${name}`)));
        const entry = log.find(({ url }) => url === `/api/echo?post=${name}`);
        const asked = await tab.send("Network.getRequestPostData", { requestId: sent.requestId }).then(({ postData }) => postData, (error) => error);
        seen[name] = {
          told: sent.request.hasPostData === true, inEvent: sent.request.postData === entry.body,
          asked: typeof asked === "string" ? (asked === entry.body ? "whole" : `differs: ${asked.length} of ${entry.body.length}`) : asked.message,
        };
      }
      return {
        expect: {
          "text is in the event, whatever its size": seen.small.inEvent && seen.large.inEvent,
          "a blob, a form with a file and a body over maxPostDataSize are not": ["blob", "form", "capped"].every((name) => seen[name].told && !seen[name].inEvent),
          "and are whole when asked": ["blob", "form", "capped"].every((name) => seen[name].asked === "whole"),
        },
        seen,
      };
    }));

  await probe(10, "a stream read in the isolated world of a hidden tab", () =>
    withTab("/app.html", async (tab) => {
      await tab.js("loaded");
      tab.view.setVisible(false);
      const world = await tab.world();
      const start = (path) =>
        world((url) => {
          const state = { chunks: [], done: false, error: null, abort: new AbortController() };
          globalThis.stream = state;
          fetch(url, { signal: state.abort.signal }).then(async (answer) => {
            const reader = answer.body.getReader();
            const decoder = new TextDecoder();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              state.chunks.push(decoder.decode(value, { stream: true }));
            }
            state.done = true;
          }).catch((error) => (state.error = error.name));
        }, path);
      const poll = () => world(() => ({ chunks: globalThis.stream.chunks, done: globalThis.stream.done, error: globalThis.stream.error }));
      const counts = new Set();
      const visibility = await tab.js("document.visibilityState");

      // Fetch is turned off in the middle: the sender does not keep it on while an answer comes.
      const { pauses, stop } = await tab.intercept();
      await start(`/api/stream${NONCE}`);
      let state = await until("a chunk", async () => {
        const now = await poll();
        return now.chunks.length > 0 && now;
      });
      counts.add(state.chunks.length);
      await stop();
      state = await until("the end", async () => {
        const now = await poll();
        counts.add(now.chunks.length);
        return (now.done || now.error) && now;
      });

      await start("/api/stream-silent");
      await until("the silent chunk", async () => (await poll()).chunks.length === 1);
      await sleep(300);
      const wasOpen = logged("/api/stream-silent")[0].closed === false;
      await world(() => globalThis.stream.abort.abort());
      const closed = await until("the site to see the end", () => logged("/api/stream-silent")[0].closed, 3000).catch(() => false);
      return {
        expect: {
          "chunks come one by one": [1, 2, 3].every((count) => counts.has(count)),
          "and the end": state.done && state.error === null,
          "paused once": pauses.length === 1,
          "open until aborted": wasOpen,
          "closed at the site after": closed === true,
        },
        seen: { visibility, counts: [...counts], aborted: (await poll()).error },
      };
    }));

  await probe(11, "Network.getCookies", () =>
    withTab("/app.html", async (tab) => {
      await tab.js("loaded");
      const names = ({ cookies }) => cookies.map(({ name, httpOnly }) => `${name}${httpOnly ? " (HttpOnly)" : ""}`).sort();
      const page = await tab.send("Network.getCookies");
      const api = await tab.send("Network.getCookies", { urls: [`${home}/app.html`, `${home}/api/orders`] });
      return {
        expect: {
          "the HttpOnly value": page.cookies.some(({ name, value, httpOnly }) => name === "session" && value === SESSION && httpOnly),
          "a cookie of another path, when its address is given": api.cookies.some(({ value }) => value === SCOPED),
        },
        seen: { page: names(page), withAddresses: names(api) },
      };
    }));

  site.close();
}

app.on("window-all-closed", () => undefined);
app
  .whenReady()
  .then(run)
  .catch((error) => {
    failures += 1;
    console.log("FAIL the run stopped:", error);
  })
  .finally(() => {
    console.log(failures === 0 ? "all probes as written" : `${failures} failed`);
    finish(failures === 0 ? 0 : 1);
  });
