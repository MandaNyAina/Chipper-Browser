// Asks a real Electron how the Chrome DevTools Protocol behaves where the requests feature rests on it.
// `npm run e2e:requests`: one line per probe with what was seen, exit code 1 when one is not as
// written in docs/development.md. From 13 on they check our own modules on the same site. Local pages only, and the window stays off the screen.
"use strict";

const { app, BaseWindow, WebContentsView, session } = require("electron");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { AGENT_VIEW_PREFERENCES } = require("../../dist/main/agent/driver.js");
const { controlTab } = require("../../dist/main/agent/agent-tab.js");
const { startSite, startSecureSite, SESSION, TOKEN, STORED, SCOPED } = require("./site.cjs");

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
}, 240_000);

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
      /** Pauses every request; `isAllowed` says whether one goes on, or is held (`"hold"`). */
      intercept: async (isAllowed = () => true) => {
        const pauses = [];
        const off = tab.on(async (method, params) => {
          if (method !== "Fetch.requestPaused") return;
          const pause = {
            requestId: params.requestId, postData: params.request.postData,
            method: params.request.method, url: params.request.url, fragment: params.request.urlFragment ?? null,
            networkId: params.networkId ?? null, isRedirect: params.redirectedRequestId !== undefined, logSize: log.length,
          };
          pauses.push(pause);
          try {
            const verdict = await isAllowed(pause);
            if (verdict === "hold") return;
            if (verdict) await send("Fetch.continueRequest", { requestId: params.requestId });
            else await send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" });
          } catch (error) {
            pause.error = error.message;
          }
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
      await tab.js("fetch('/api/echo?patched').then(() => 0)");
      const callsByPage = await tab.js("calls");
      const world = await tab.world();
      const answer = await world(pageFetch, "/api/orders", post());
      const [entry] = logged("/api/orders").filter(({ method }) => method === "POST");
      return {
        expect: {
          "accepted by the site": answer.status === 201,
          "the site's Origin": entry?.headers.origin === home,
          "the HttpOnly cookie": entry?.headers.cookie?.includes(SESSION) === true,
          "sent as same-origin": entry?.headers["sec-fetch-site"] === "same-origin",
          "the page's own call counts": callsByPage === 1,
          "ours does not": (await tab.js("calls")) === 1,
        },
        seen: { status: answer.status, origin: entry?.headers.origin, site: entry?.headers["sec-fetch-site"] },
      };
    }));

  await probe(2, "the page's CSP", () =>
    withTab("/csp.html", async (tab) => {
      await tab.js("window.violations = []; document.addEventListener('securitypolicyviolation', (event) => violations.push(event.blockedURI)); 0");
      const fromPage = await tab.js(`(${pageFetch})("/api/echo?csp=page", {})`);
      const answer = await (await tab.world())(pageFetch, "/api/echo?csp=world", {});
      await sleep(200);
      const violations = await tab.js("violations");
      return {
        expect: {
          "the page itself is refused": fromPage.error !== undefined,
          "the isolated world is refused too": answer.error === "TypeError: Failed to fetch",
          "nothing leaves": !log.some(({ url }) => url.includes("csp=")),
          "the page is told of ours, with its address": violations.includes(`${home}/api/echo?csp=world`),
        },
        seen: { answer, violations },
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
      const timings = await tab.js(`performance.getEntriesByType("resource").map(({ name }) => name)`);
      return {
        expect: {
          "in Network.requestWillBeSent": sent?.request.urlFragment === NONCE,
          "in Fetch.requestPaused": pauses[0]?.fragment === NONCE,
          "the same networkId": pauses[0]?.networkId === sent?.requestId,
          "never at the site": entry !== undefined && !JSON.stringify(log).includes(NONCE.slice(1)),
          "not in the protocol's url": [sent?.request.url, pauses[0]?.url].every((url) => url === `${home}/api/echo?probe=3`),
          "not in the answer's url": answer.url === `${home}/api/echo?probe=3`,
          "webRequest sees it": filtered.includes(`${home}/api/echo?probe=3${NONCE}`),
          "the page's timings do not": timings.length > 0 && !timings.some((name) => name.includes(NONCE)),
        },
        seen: { pageTimingHasTheAddress: timings.includes(`${home}/api/echo?probe=3`) },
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
      const filteredBefore = filtered.length;
      const results = await tab.js(`(async () => {
        const loads = (tag, address) => new Promise((resolve) => {
          const element = document.createElement(tag);
          element.onload = () => resolve("load");
          element.onerror = () => resolve("error");
          element.src = address;
          document.body.append(element);
        });
        const get = (address) => fetch(address).then(({ status }) => status, () => "refused");
        const refusals = async (address) => {
          let count = 0;
          for (let index = 0; index < 10; index += 1) count += (await get(address)) === "refused" ? 1 : 0;
          return count;
        };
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
          cross: await fetch("${other}/api/echo?cross", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then(({ status }) => status, () => "refused"),
          blocked: await refusals("/blocked"), blockedHop: await refusals("/redirect/blocked"),
        };
      })()`);
      await tab.contents.loadURL(`${home}/login.html?away`);
      await stop();
      const reached = log.slice(start).map(({ method, host, url }) => `${method} http://${host}${url}`);
      const paused = pauses.map(({ method, url }) => `${method} ${url}`);
      // A frame fires `load` for an error page too: only the site's log says it was fetched.
      const wanted = [
        ...["/api/echo?fetch", "/api/echo?xhr", "/asset.js", "/login.html", "/redirect/blocked", "/login.html?away"].map((path) => `GET ${home}${path}`),
        ...Array.from({ length: 30 }, (_, index) => `GET ${home}/api/echo?many=${index}`),
        `GET ${other}/login.html`, `OPTIONS ${other}/api/echo?cross`, `POST ${other}/api/echo?cross`,
      ];
      // The first address of a chain only: `/redirect/blocked` itself is not blocked.
      const blockedPauses = pauses.filter(({ url }) => new URL(url).pathname === "/blocked");
      return {
        expect: {
          "all go through": results.fetch === 200 && results.xhr === 200 && results.script === "load" && results.frame === "load" && results.otherFrame === "load" && results.many === 30 && results.cross === 200,
          "each reaches the site, frames of both hosts too": wanted.every((line) => reached.includes(line)),
          "each is paused": wanted.every((line) => paused.includes(line)),
          "each pause has a networkId": pauses.every(({ networkId }) => networkId !== null),
          "the filter saw both blocked ones": filtered.slice(filteredBefore).filter((url) => url === `${home}/blocked`).length === 20,
          "one blocked from the start never pauses": !blockedPauses.some(({ isRedirect }) => !isRedirect),
          "a navigation too": tab.contents.getURL().endsWith("?away"),
          "blocked ones stay blocked": results.blocked === 10 && results.blockedHop === 10 && !reached.includes(`GET ${home}/blocked`),
        },
        seen: {
          ...results, pauses: pauses.length, blockedHopPauses: blockedPauses.length, errors: pauses.filter(({ error }) => error).map(({ error }) => error),
          notReached: wanted.filter((line) => !reached.includes(line)), notPaused: wanted.filter((line) => !paused.includes(line)),
          withoutNetworkId: pauses.filter(({ networkId }) => networkId === null).map(({ method, url }) => `${method} ${url}`),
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
        const answer = await world(pageFetch, `${other}/api/echo?${name}${NONCE}`, post({ credentials: "include", cache: "no-store" }));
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
          "each with a networkId of its own": through.pauses[0]?.sameId === true && through.pauses[1]?.sameId === false,
          "the request pauses once its preflight was answered": through.pauses[0]?.arrivedBefore.length === 0 && through.pauses[1]?.arrivedBefore.join() === "OPTIONS",
          "no-store adds no header to the preflight": log.find(({ method, url }) => method === "OPTIONS" && url === "/api/echo?through")?.headers["access-control-request-headers"] === "content-type,x-csrf-token",
          "a refused POST never leaves, its preflight did": refused.reached.join() === "OPTIONS",
          "a refused preflight stops both": noOptions.reached.length === 0,
        },
        seen: { through, refused, noOptions },
      };
    }));

  await probe(7, "the service worker and the isolated world", () =>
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

      // No bypass, with interception: a hop and a request to another origin must not reach the worker either.
      const start = log.length;
      const plain = await tab.intercept();
      const hop = await world(pageFetch, `/redirect/same${NONCE}`, withToken());
      const cross = await world(pageFetch, `${other}/api/echo?sw=cross${NONCE}`, post());
      const ours = log.slice(start).map(({ method, url }) => `${method} ${url}`);
      await tab.js(`fetch("${other}/api/echo?sw=page-cross").then(() => 0)`);
      await plain.stop();
      const workerLog = (await tab.js("fetch('/worker-log').then((answer) => answer.json())")).map((line) => line.replace(home, "").replace(other, "other"));
      const reached = log.filter(({ url }) => url.startsWith("/api/echo?sw=")).map(({ url }) => url.split("sw=")[1]);
      return {
        expect: {
          "the worker answers the page": pageBefore === "from-worker",
          "but not the isolated world, even without the bypass": before.status === 200 && before.text !== "from-worker" && reached.includes("before"),
          "our request reaches the site": during.status === 200 && during.text !== "from-worker" && reached.includes("during"),
          "it is paused": pauses.some(({ fragment }) => fragment === NONCE),
          "the bypass takes the worker from the page too": pageDuring !== "from-worker" && reached.includes("page-during"),
          "a redirect of ours goes to the site": hop.status === 200 && hop.text.includes("orders"),
          "a POST of ours to another origin too": cross.status === 200 && cross.text !== "from-worker",
          "all of it at the site": ours.join() === "GET /redirect/same,GET /api/orders,OPTIONS /api/echo?sw=cross,POST /api/echo?sw=cross",
          "all of it paused": plain.pauses.filter(({ fragment }) => fragment === NONCE).length === 4,
          "the worker got the page's requests and none of ours":
            workerLog.filter((line) => !line.includes("/sw.html")).join() === "GET /api/echo?sw=page-before,GET /api/echo?sw=page-after,GET other/api/echo?sw=page-cross",
          "the worker answers the page again after": pageAfter === "from-worker" && !reached.includes("page-after"),
        },
        seen: { reached, workerLog },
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
      const askedLate = await ask(lateId);
      const count = (list) => list.filter((size) => size === 100_000).length;
      return {
        expect: {
          "a body": plain.small === 1000,
          "a body just under the limit": plain.near === 2 * MIB - 1000,
          "over the limit it is refused": plain.over === "Request content was evicted from inspector cache",
          "and asked after the page left": askedLate === "No resource with given identifier found",
          "kept when the page leaves for its own site": count(leaving.same) === 10,
          "kept when it leaves for another": count(leaving.other) === 10,
        },
        seen: { over: plain.over, askedLate, lost: [...leaving.same, ...leaving.other].filter((size) => size !== 100_000) },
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
      // What a sender can compare while its request is paused.
      const atPause = {};
      const { stop } = await tab.intercept(async (pause) => {
        const name = pause.url.split("post=")[1];
        const asked = await tab.send("Network.getRequestPostData", { requestId: pause.networkId }).then(({ postData }) => postData, (error) => error.message);
        atPause[name] = { data: pause.postData, asked };
        return true;
      });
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
          pausedHasIt: atPause[name].data === entry.body, askedAtPause: atPause[name].asked === entry.body,
          asked: typeof asked === "string" ? (asked === entry.body ? "whole" : `differs: ${asked.length} of ${entry.body.length}`) : asked.message,
        };
      }
      await stop();
      return {
        expect: {
          "text of 300,000 characters is in the event": seen.small.inEvent && seen.large.inEvent,
          "a blob, a form with a file and a body over maxPostDataSize are not": ["blob", "form", "capped"].every((name) => seen[name].told && !seen[name].inEvent),
          "and are whole when asked": ["blob", "form", "capped"].every((name) => seen[name].asked === "whole"),
          "Fetch.requestPaused has the same text": seen.small.pausedHasIt && seen.large.pausedHasIt,
          "and what the event leaves out": ["blob", "form", "capped"].every((name) => seen[name].pausedHasIt),
          "a body can be asked during the pause": Object.values(seen).every(({ askedAtPause }) => askedAtPause),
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
      const all = await session.defaultSession.cookies.get({});
      return {
        expect: {
          "a cookie of another path is missing by default": !page.cookies.some(({ name }) => name === "scoped"),
          "session.cookies.get({}) has them all": [["session", SESSION], ["scoped", SCOPED]].every(([name, value]) => all.some((cookie) => cookie.name === name && cookie.value === value && cookie.httpOnly)),
          "the HttpOnly value": page.cookies.some(({ name, value, httpOnly }) => name === "session" && value === SESSION && httpOnly),
          "a cookie of another path, when its address is given": api.cookies.some(({ value }) => value === SCOPED),
        },
        seen: { page: names(page), withAddresses: names(api), session: names({ cookies: all }) },
      };
    }));

  await probe(12, "stopping while a request is paused", async () => {
    /** Starts a fetch that can be aborted, and says how it ended. */
    const begin = (url) => {
      const job = { abort: new AbortController(), end: null };
      globalThis.job = job;
      job.settled = fetch(url, { signal: job.abort.signal }).then(({ status }) => (job.end = status), (error) => (job.end = error.name));
    };
    const abort = async () => {
      globalThis.job.abort.abort();
      await globalThis.job.settled;
      return globalThis.job.end;
    };
    /** One send, `leave`d once `isReady`; what the other origin got after it. */
    const go = (path, holds, isReady, leave) =>
      withTab("/app.html", async (tab) => {
        await tab.js("loaded");
        const world = await tab.world();
        const start = log.length;
        let isStopping = false;
        const { pauses, stop } = await tab.intercept((pause) => (isStopping ? false : holds(pause) ? "hold" : true));
        await world(begin, path + NONCE);
        await until("the moment to stop", () => isReady(pauses, log.slice(start)));
        const end = await leave({
          stop,
          detach: () => tab.contents.debugger.detach(),
          // The order the sender must keep: refuse what is held, abort, wait for the end, then disable.
          safely: async () => {
            isStopping = true;
            for (const { requestId } of pauses.filter(holds)) await tab.send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
            const ended = await world(abort);
            await stop();
            return ended;
          },
        });
        await sleep(700);
        if (!tab.contents.debugger.isAttached()) tab.contents.debugger.attach("1.3");
        const reached = log.slice(start);
        return { end, site: reached.filter(({ host }) => host.startsWith("localhost")).length, away: reached.filter(({ host }) => host.startsWith("127.")).length };
      });
    const isHop = ({ isRedirect }) => isRedirect;
    const hopHeld = (pauses) => pauses.some(isHop);
    const disabled = await go("/redirect/other", isHop, hopHeld, ({ stop }) => stop());
    const detached = await go("/redirect/other", isHop, hopHeld, ({ detach }) => detach());
    const onHop = await go("/redirect/other", isHop, hopHeld, ({ safely }) => safely());
    const onFirst = await go("/redirect/other", () => true, (pauses) => pauses.length === 1, ({ safely }) => safely());
    const beforeHop = await go("/redirect/slow", isHop, (_pauses, reached) => reached.length === 1, ({ safely }) => safely());
    return {
      expect: {
        "Fetch.disable alone lets the held hop leave": disabled.away === 1,
        "so does detaching": detached.away === 1,
        "refused, aborted, then disabled: it never leaves": onHop.away === 0 && onHop.site === 1 && typeof onHop.end === "string",
        "nor does a first request": onFirst.away === 0 && onFirst.site === 0,
        "nor a hop that was still to come": beforeHop.away === 0 && beforeHop.site === 1 && beforeHop.end === "AbortError",
      },
      seen: { disabled, detached, onHop, onFirst, beforeHop },
    };
  });

  // --- The real modules ---

  /** A tab as the browser makes it for the agent. */
  const withAgentTab = async (path, body) => {
    const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, ...AGENT_VIEW_PREFERENCES } });
    window.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 900, height: 700 });
    const control = controlTab(view.webContents, { isListed: () => false, isAd: (url) => new URL(url).pathname === "/ad" }, () => undefined, true);
    try {
      await control.driver.open(path.startsWith("https") ? path : home + path);
      return await body({ control, network: control.driver.network, js: (code) => view.webContents.executeJavaScript(code) });
    } finally {
      control.release();
      window.contentView.removeChildView(view);
      view.webContents.close();
    }
  };
  /** Every way the values are written here: whole, encoded, in base64 at any offset. */
  const holds = (value, secrets) => {
    const text = JSON.stringify(value);
    const base64 = (secret) => [0, 1, 2].map((offset) => Buffer.from(" ".repeat(offset) + secret).toString("base64").slice(offset === 0 ? 0 : 4, -4));
    const forms = secrets.flatMap((secret) => [secret, encodeURIComponent(secret), Buffer.from(secret).toString("hex"), ...base64(secret)]);
    return forms.filter((form) => text.includes(form));
  };

  await probe(13, "the agent sees the requests of its page, without their secrets", () =>
    withAgentTab("/app.html", async ({ network, js }) => {
      await js("loaded");
      const encoded = `[${JSON.stringify(TOKEN)}, encodeURIComponent(${JSON.stringify(TOKEN)}), btoa(${JSON.stringify(STORED)}), ${JSON.stringify(SESSION)}, btoa(${JSON.stringify(SCOPED)})]`;
      await js(`fetch("/api/echo?t=${TOKEN}", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(${encoded}) }).then(() => 0)`);
      await js(`fetch("/api/echo?blob", { method: "POST", body: new Blob([${JSON.stringify(`blob ${STORED}`)}]) }).then(() => 0)`);
      await js(`fetch("/api/echo?file", { method: "POST", body: new Blob(["x".repeat(600 * 1024)]) }).then(() => 0)`);
      await js(`fetch("/api/echo?text", { method: "POST", body: "x".repeat(600 * 1024) }).then(() => 0)`);
      await js(`fetch("/api/big?bytes=700000").then((answer) => answer.text()).then(() => 0)`);
      const list = await network.list();
      const sources = network.sources();
      const orders = list.find(({ url }) => url.includes("/api/orders"));
      const details = [];
      for (const { id } of list) details.push(await network.detail(id));
      const detail = details.find(({ id }) => id === orders?.id);
      return {
        expect: {
          "the list has /api/orders": orders?.url === `${home}/api/orders?from=2026-01-01` && orders.status === 200 && orders.documentUrl === `${home}/app.html`,
          "and all that was sent": list.length === 6,
          "what is too large is told, not kept": ["?file", "?text", "?bytes=700000"].every((end) => details.some((one) => one.url.endsWith(end) && one.requestBody === null && one.note?.includes("over 512 KiB"))),
          "it comes from the page": sources.join() === `${home}/`,
          "the detail has the answer": detail?.responseBody?.includes('"orders"') === true,
          "and names the token": /^\[secret: \w+ [\w-]+\]$/u.test(detail?.requestHeaders["x-csrf-token"] ?? ""),
          "a blob is read": details.some((one) => one.requestBody?.startsWith("blob [secret") === true),
          "no secret, however written": holds([list, details], [SESSION, TOKEN, STORED, SCOPED]).length === 0,
        },
        seen: { list, detail, notes: details.map(({ note }) => note), found: holds([list, details], [SESSION, TOKEN, STORED, SCOPED]) },
      };
    }));

  await probe(14, "a password typed during a hold", () =>
    withAgentTab("/app.html", async ({ control, network, js }) => {
      const password = 'hunter "2é';
      await js("loaded");
      await js(`document.body.insertAdjacentHTML("beforeend", '<form><input type="password" name="p"></form>'); 0`);
      const send = (name) =>
        js(`fetch("/api/echo?${name}=" + encodeURIComponent(document.querySelector("[name=p]").value), { method: "POST", headers: { "x-p": btoa(encodeURIComponent(document.querySelector("[name=p]").value)) }, body: JSON.stringify({ p: document.querySelector("[name=p]").value }) }).then(() => 0)`);
      control.hold(true);
      await js(`document.querySelector("[name=p]").value = ${JSON.stringify(password)}; 0`);
      await send("during");
      control.hold(false);
      await send("before-the-look");
      await control.driver.snapshot(); // As the agent does first: by then the fields were looked at.
      // Sent once the agent acts again, as when it is the one to press "Sign in".
      await js(`fetch("/api/echo?after", { method: "POST", body: JSON.stringify({ p: document.querySelector("[name=p]").value }) }).then(() => 0)`);
      const list = await network.list();
      const details = [];
      for (const { id } of list) details.push(await network.detail(id));
      const after = details.find(({ url }) => url.endsWith("?after"));
      return {
        expect: {
          "the one sent meanwhile is not there": !list.some(({ url }) => url.includes("during") || url.includes("before-the-look")) && logged("/api/echo").some(({ url }) => url.includes("during")),
          "the one sent after is, without its body": after !== undefined && after.requestBody === null && after.note !== null,
          "the password appears nowhere": holds([list, details], [password, JSON.stringify(password).slice(1, -1)]).length === 0,
        },
        seen: { urls: list.map(({ url }) => url), note: after?.note },
      };
    }));

  // --- Sending ---

  const { parseRequest } = require("../../dist/shared/request.js");
  const HOLE = { headers: { "x-csrf-token": "" }, holes: [{ at: "/headers/x-csrf-token", value: { ref: "meta", name: "csrf-token" } }] };
  const sender = (network) => async (path, { signal = new AbortController().signal, timeoutMs = 5000, endMarker = null, ...more } = {}) => {
    const start = log.length;
    let facts = null;
    let result;
    try {
      const prepared = await network.prepare(parseRequest({ method: "GET", url: path.startsWith("http") ? path : home + path, ...more }), new Map());
      facts = prepared.facts;
      result = await network.send(prepared.token, { timeoutMs, endMarker, signal, accounts: ["localhost", "127.0.0.1"] });
    } catch (error) {
      result = { error: error.message };
    }
    await sleep(150); // For what would leave late.
    return { ...result, facts, reached: log.slice(start).map(({ method, host, url }) => `${method} ${host.split(":")[0]}${url}`) };
  };

  await probe(15, "a read from the page, with its token by reference", () =>
    withAgentTab("/app.html", async ({ network, js }) => {
      const send = sender(network);
      await js("loaded");
      const read = await send("/api/orders?from=2026-01-01", HOLE);
      const shown = await network.shown(read, []);
      const newQuery = await send("/api/orders?other=1", HOLE);
      const bare = await send("/api/orders?from=2026-01-01");
      const followed = await send("/redirect/same", HOLE);
      const post = await send("/api/echo", { method: "POST", body: { type: "json", value: { a: "é" } } });
      const marked = await send("/api/stream-marker", { endMarker: "[DONE]" });
      const cut = await send("/api/big?bytes=1500000");
      const ours = (await network.list()).filter(({ url }) => url.includes("other=1") || url.includes("chipper"));
      return {
        expect: {
          "the list is read": read.status === 200 && JSON.parse(read.text).orders.length > 0 && read.end === "closed",
          "as the page sends it": read.facts?.wasSeen === true && read.facts.unseen.length === 0,
          "once": read.reached.join() === "GET localhost/api/orders?from=2026-01-01",
          "the answer can be shown": shown.text?.includes("orders") === true,
          "a new query name was not seen": newQuery.facts?.wasSeen === false && newQuery.status === 200,
          "without the token the site refuses": bare.status === 403,
          "a redirect on the site is followed": followed.status === 200 && followed.url === `${home}/api/orders`,
          "a body is compared and sent": post.status === 200 && logged("/api/echo").at(-1)?.body === '{"a":"é"}',
          "a stream ends at its marker": marked.end === "marker" && marked.text.includes("two"),
          "a long answer is cut": cut.isCut === true && cut.text.length === MIB,
          "ours are not recorded as the page's": ours.length === 0,
        },
        seen: { read, newQuery: newQuery.status, bare: bare.status, followed, post, marked, cut: cut.text?.length },
      };
    }));

  await probe(16, "what must not leave does not", () =>
    withAgentTab("/app.html", async ({ network, js }) => {
      const send = sender(network);
      await js("loaded");
      const before = logged("/api/orders", `127.0.0.1:${port}`).length; // Of the probes before.
      const hop = await send("/redirect/other");
      const fragment = await send("/redirect/fragment");
      const ad = await send("/ad");
      const filter = await send("/blocked");
      const away = await send(`${other}/api/orders`, HOLE);
      const stopper = new AbortController();
      setTimeout(() => stopper.abort(), 150);
      const stopped = await send("/redirect/slow", { signal: stopper.signal });
      await sleep(600);
      const late = logged("/api/orders", `127.0.0.1:${port}`).length - before;
      const pageStill = await js(`fetch("/api/echo?after").then((answer) => answer.status)`);
      return {
        expect: {
          "a hop to another origin": hop.reached.join() === "GET localhost/redirect/other" && hop.error?.includes("another site") === true,
          "nor with another fragment": fragment.reached.join() === "GET localhost/redirect/fragment",
          "an address of the ad engine": ad.reached.length === 0 && ad.error?.includes("ad blocker") === true,
          "one that the browser filters": filter.reached.length === 0 && filter.error !== undefined,
          "a secret to another site": away.reached.length === 0 && away.error?.includes("another site") === true,
          "a hop after Stop": stopped.reached.join() === "GET localhost/redirect/slow" && late === 0,
          "the page still works": pageStill === 200,
        },
        seen: { hop, fragment, ad, filter, away, stopped, late },
      };
    }));

  await probe(17, "the service worker does not answer us", () =>
    withAgentTab("/sw.html", async ({ network, js }) => {
      await js("ready");
      const byPage = await js(`fetch("/api/echo?page").then((answer) => answer.text())`);
      const ours = await sender(network)("/api/echo?ours");
      const seen = await js(`fetch("/worker-log").then((answer) => answer.json())`);
      return {
        expect: {
          "it answers the page": byPage === "from-worker",
          "ours reaches the site": ours.status === 200 && ours.text.includes("size") && ours.reached.join() === "GET localhost/api/echo?ours",
          "it sees nothing of ours": !seen.some((line) => line.includes("ours")),
        },
        seen: { byPage, ours, seen },
      };
    }));

  await probe(18, "a page whose CSP allows no request", () =>
    withAgentTab("/csp.html", async ({ network }) => {
      const ours = await sender(network)("/api/echo?csp");
      return { expect: { "it fails": ours.error !== undefined, "it is told as not sent": ours.error?.includes("nothing was sent") === true, "nothing leaves": ours.reached.length === 0 }, seen: ours };
    }));

  await probe(19, "closing during a request", () =>
    withAgentTab("/app.html", async ({ control, network, js }) => {
      await js("loaded");
      const start = log.length;
      const sending = sender(network)("/redirect/slow");
      await until("the request to leave", () => log.length > start);
      const stopping = control.stopSending();
      await stopping;
      const result = await sending;
      await sleep(600);
      // But for the browser itself, which may look for a new version of a worker.
      const reached = log.slice(start).map(({ host, url }) => host.split(":")[0] + url).filter((line) => !line.endsWith("/sw.js"));
      return { expect: { "there was one to stop": stopping !== null, "it is stopped": result.error?.includes("stopped") === true, "the hop never leaves": reached.join() === "localhost/redirect/slow" }, seen: { result, reached } };
    }));

  await probe(20, "streams: closed, silent, at the marker", () =>
    withAgentTab("/app.html", async ({ network, js }) => {
      const send = sender(network);
      await js("loaded");
      const since = Date.now();
      const closed = await send("/api/stream", { timeoutMs: 20_000 });
      const silent = await send("/api/stream-silent", { timeoutMs: 20_000 });
      const marker = await send("/api/stream-marker", { timeoutMs: 20_000, endMarker: "[DONE]" });
      const late = await send("/api/stream-endless", { timeoutMs: 2500 });
      const all = { closed, silent, marker, late };
      const hungUp = (path) => logged(path).at(-1).closed;
      return {
        expect: {
          "closed, whole": closed.end === "closed" && closed.text === "data: one\n\ndata: two\n\ndata: three\n\n",
          "silent, with what came": silent.end === "silent" && silent.text === "data: one\n\n",
          "at the marker": marker.end === "marker" && marker.text.includes("[DONE]"),
          "at its time, with what came": late.end === "timeout" && late.text.includes("part-0"),
          "none is left open at the site": ["/api/stream-silent", "/api/stream-marker", "/api/stream-endless"].every(hungUp),
        },
        seen: { ends: Object.values(all).map(({ end, error }) => end ?? error), ms: Date.now() - since },
      };
    }));

  await probe(21, "a stream of 25 s is received whole", () =>
    withAgentTab("/app.html", async ({ control, network, js }) => {
      await js("loaded");
      const sending = sender(network)("/api/stream-long", { timeoutMs: 60_000 });
      await sleep(3000);
      // The tab is not held meanwhile.
      const text = await control.driver.readText();
      const long = await sending;
      const parts = Array.from({ length: 25 }, (_, index) => `data: part-${index}\n\n`).join("");
      return { expect: { "whole": long.end === "closed" && long.text === parts, "the page can be read meanwhile": text.includes("Orders") }, seen: { end: long.end, error: long.error, length: long.text?.length } };
    }));

  await probe(22, "Stop and closing the tab end a stream at the site", async () => {
    const go = (stop) =>
      withAgentTab("/app.html", async ({ control, network, js }) => {
        await js("loaded");
        const start = log.length;
        const stopper = new AbortController();
        const sending = sender(network)("/api/stream-endless", { signal: stopper.signal, timeoutMs: 60_000 });
        const entry = await until("the stream", () => log.slice(start).find(({ url }) => url === "/api/stream-endless"));
        await sleep(1200); // Chunks come by now, and the interception is off.
        const wasOpen = !entry.closed;
        const from = Date.now();
        await stop({ stopper, control });
        const closed = await until("the site to see the end", () => entry.closed, 2000).catch(() => false);
        return { wasOpen, closed, ms: Date.now() - from, error: (await sending).error };
      });
    const stopped = await go(({ stopper }) => stopper.abort());
    const closing = await go(({ control }) => control.stopSending());
    return {
      expect: Object.fromEntries(Object.entries({ stopped, closing }).map(([name, { wasOpen, closed, error }]) => [name, wasOpen && closed === true && error?.includes("stopped") === true])),
      seen: { stopped, closing },
    };
  });

  const { ToolRunner } = require("../../dist/main/agent/tool-runner.js");
  const { entryOf } = require("../../dist/main/agent/saving.js");
  const { replay } = require("../../dist/main/agent/replay.js");
  const { LibraryStore } = require("../../dist/main/stores/library-store.js");
  const { TraceRecorder } = require("../../dist/shared/trace.js");
  const asked = [];
  /** Runs while the user looks at the card. */
  let onCard = () => undefined;
  /** The run as the tools see it, with a user who agrees to all. */
  const newRun = () => ({
    conversation: { visitedOrigins: [], taintedOrigins: [] },
    signal: new AbortController().signal,
    takeovers: [],
    doubted: [],
    isPaused: () => false,
    resumed: () => Promise.resolve(),
    throwIfOver: () => undefined,
    sleep,
    approve: async (_call, _look, reason) => {
      asked.push(reason);
      await onCard();
      return true;
    },
    question: () => Promise.reject(new Error("no question")),
  });
  const tabOf = ({ driver }) => ({ webContentsId: 1, driver, arm: () => undefined, raise: () => undefined, takeStopped: () => null, owns: () => false, closed: () => false, hold: () => undefined, release: () => undefined });
  const approvals = { list: () => [] };
  /** The tools of the agent on a tab, with a user who agrees to all. */
  const toolsOn = (control, trace) => {
    const tab = tabOf(control);
    const settings = { view: () => ({ accounts: [], lockedReason: null }) };
    return new ToolRunner({ settings, approvals, files: {}, allowLoopback: true, trace, library: {}, tab: () => tab, openTab: () => tab }, newRun());
  };

  await probe(23, "a saved read is replayed with another date, without a model", async () => {
    const request = { method: "GET", url: `${home}/api/orders?from=2026-01-01`, extract: [{ path: "orders", as: "orders" }] };
    /** Does the task as the model would, and gives what was recorded. */
    const record = (headers) =>
      withAgentTab("/app.html", async ({ control }) => {
        const trace = new TraceRecorder();
        const tools = toolsOn(control, trace);
        await tools.execute("open_url", { url: `${home}/app.html` });
        const { ok, content } = await tools.execute("request", { ...request, ...headers });
        return { trace: trace.trace(), ok, content };
      });
    const { trace, ok } = await record(HOLE);
    const written = await record({ headers: { "x-csrf-token": TOKEN } });
    const params = [{ step: 1, field: "/query/0", part: "2026-01-01", name: "from" }];
    const entry = entryOf(trace, { drop: [], params, rows: [], cleared: [] }, { name: "Orders", kind: "action", description: "" });
    const store = new LibraryStore(profile);
    const id = await store.add(entry);
    const file = readFileSync(join(profile, "library", `${id}.json`), "utf8");
    const start = log.length;
    const result = await withAgentTab("/login.html", async ({ control }) => {
      const tab = tabOf(control);
      return replay(await store.get(id), { from: "2026-02-03" }, { run: newRun(), approvals, allowLoopback: true, accounts: () => [], tab: () => tab, openTab: () => tab });
    });
    await store.setLastRun(id, result);
    const sent = log.slice(start).filter(({ url }) => url === "/api/orders?from=2026-02-03");
    const secrets = [SESSION, TOKEN, STORED, SCOPED];
    return {
      expect: {
        "the task is recorded": ok && trace.blocked === null && trace.steps.length === 2,
        "a token written out keeps it from being saved": written.trace.blocked?.includes("it holds") === true && holds(written.trace.steps, secrets).length === 0,
        "version 2": entry.version === 2,
        "no secret of the site in the file": holds(file, secrets).length === 0,
        "nor in what is kept of the run": holds(result, secrets).length === 0,
        "the replay passes": result.status === "passed" && "orders" in result.reads,
        "one request, with the other date": sent.length === 1,
      },
      seen: { status: result.status, reason: result.reason, step: result.step, reads: Object.keys(result.reads), blocked: trace.blocked, asked },
    };
  });

  /** What the site got of `path`, but for reads. */
  const writesTo = (path, start) => log.slice(start).filter(({ method, url }) => method !== "GET" && url === path);
  const ORDER = { method: "POST", ...HOLE, body: { type: "json", value: { item: 7 } } };

  /** Sends writes that lose their connection while the page always asks for something. `counts`: how often each was received. */
  const whilePolling = async ({ network, js, log: received, url, poll, times }) => {
    await js(`window.polls = 0; window.isOn = true; for (let i = 0; i < 4; i++) (async () => {
      while (window.isOn) await fetch(${JSON.stringify(poll)}).then((answer) => answer.text()).then(() => (window.polls += 1), () => 0);
    })(); 0`);
    let counts = "";
    for (let index = 0; index < times; index++) {
      const prepared = await network.prepare(parseRequest({ method: "POST", url: `${url}?${index}`, body: { type: "json", value: {} } }), new Map());
      await network.send(prepared.token, { timeoutMs: 5000, endMarker: null, signal: new AbortController().signal, accounts: [] }).catch(() => undefined);
      await sleep(15);
      counts += String(received.filter((entry) => entry.method === "POST" && entry.url.endsWith(`/cut?${index}`)).length);
    }
    const before = await js("window.polls");
    await sleep(200);
    const isPolling = (await js("window.polls")) > before;
    await js("window.isOn = false; 0");
    return { counts, isPolling };
  };

  await probe(24, "a write leaves once, also when the site cuts the connection", () =>
    withAgentTab("/app.html", async ({ control, network, js }) => {
      await js("loaded");
      /** Leaves connections that can be used again. */
      const warm = () => js(`Promise.all([1, 2, 3].map(() => fetch("/api/echo?warm").then((answer) => answer.text()))).then(() => 0)`);
      const seen = {};
      const expect = {};
      await warm();
      let start = log.length;
      await js(`fetch("/api/orders/cut", { method: "POST", body: "{}" }).catch(() => 0).then(() => 0)`);
      seen.byPage = writesTo("/api/orders/cut", start).length;
      expect["the browser sends a page's write again by itself"] = seen.byPage > 1;
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
        await warm();
        // Of the page, on its way meanwhile: it must not be cut with the old connections.
        const own = js(`fetch("/api/stream").then((answer) => answer.text())`);
        await sleep(100);
        start = log.length;
        const cut = await sender(network)("/api/orders/cut", { method, ...HOLE });
        const count = writesTo("/api/orders/cut", start).length;
        seen[method] = { count, error: cut.error };
        expect[`${method} once, and uncertain`] = count === 1 && cut.error?.includes("the result is unknown") === true;
        expect[`${method} leaves the page's requests alone`] = (await own).includes("three");
      }
      const polled = await whilePolling({ network, js, log, url: `${home}/api/orders/cut`, poll: "/api/echo?poll", times: 60 });
      seen.polling = polled.counts;
      expect["once each while the page polls"] = polled.counts === "1".repeat(60);
      expect["and the page goes on polling"] = polled.isPolling;
      const secure = await startSecureSite(profile);
      try {
        session.defaultSession.setCertificateVerifyProc((_request, done) => done(0));
        const over = await withAgentTab(`https://localhost:${secure.port}/`, (tab) =>
          whilePolling({ ...tab, log: secure.log, url: `https://localhost:${secure.port}/cut`, poll: "/poll", times: 40 }));
        seen.http2 = over.counts;
        expect["the same over HTTP/2"] = over.counts === "1".repeat(40) && over.isPolling && secure.log.every(({ version }) => version === "2.0");
      } finally {
        session.defaultSession.setCertificateVerifyProc(null);
        secure.close();
      }
      const trace = new TraceRecorder();
      const tools = toolsOn(control, trace);
      await tools.execute("open_url", { url: `${home}/app.html` });
      await js("loaded");
      start = log.length;
      const made = await tools.execute("request", { ...ORDER, url: `${home}/api/orders` });
      const orders = writesTo("/api/orders", start);
      expect["an order is made, with the token by reference"] = made.ok && made.content.includes("Status 201") && orders.length === 1 && orders[0].headers["x-csrf-token"] === TOKEN && orders[0].body === '{"item":7}';
      expect["it was asked about, as a purchase"] = asked.at(-1) === "purchase";
      expect["and is recorded, without the token"] = trace.trace().blocked === null && trace.trace().steps.length === 2 && holds([trace.trace(), made], [TOKEN, SESSION]).length === 0;
      return { expect, seen: { ...seen, made: made.content } };
    }));

  await probe(25, "how a write ends is told as it is", () =>
    withAgentTab("/app.html", async ({ control, js }) => {
      await js("loaded");
      const send = async (path) => {
        const trace = new TraceRecorder();
        const start = log.length;
        const { ok, content, step } = await toolsOn(control, trace).execute("request", { ...ORDER, url: home + path });
        await sleep(150);
        return { ok, content, summary: step.summary, blocked: trace.trace().blocked, count: writesTo(path, start).length, reached: log.length - start };
      };
      const failed = await send("/api/orders/fail");
      const invalid = await send("/api/orders/invalid");
      const again = await send("/redirect/307");
      const form = await send("/api/orders/form");
      // The same address, in another document.
      onCard = () => control.driver.open(`${home}/app.html`);
      const reloaded = await send("/api/orders");
      onCard = () => undefined;
      return {
        expect: {
          "503 is uncertain": !failed.ok && failed.content.includes("unknown") && failed.blocked !== null && failed.count === 1,
          "422 is told with its text": !invalid.ok && invalid.content.includes("no stock") && invalid.blocked === null && invalid.count === 1,
          "307 is not followed": !again.ok && again.content.includes("unknown") && again.count === 1 && again.reached === 1,
          "303 is, to read": form.ok && form.count === 1 && form.reached === 2,
          "a page loaded again during the card sends nothing": !reloaded.ok && reloaded.content.includes("the page changed: nothing was sent") && reloaded.count === 0,
        },
        seen: { failed, invalid, again, form, reloaded },
      };
    }));

  await probe(26, "a saved write is replayed once", async () => {
    const steps = [{ do: "open", url: `${home}/app.html` }, { do: "request", request: parseRequest({ ...ORDER, url: `${home}/api/orders` }), answer: "json", extract: [{ path: "id", as: "id" }] }];
    const play = (path) =>
      withAgentTab("/login.html", async ({ control }) => {
        const tab = tabOf(control);
        const entry = { version: 2, name: "Order", kind: "action", description: "", params: [], needsUser: false, steps: steps.map((step) => (step.do === "request" ? { ...step, request: { ...step.request, url: home + path } } : step)) };
        const start = log.length;
        const result = await replay(entry, {}, { run: newRun(), approvals, allowLoopback: true, accounts: () => [], tab: () => tab, openTab: () => tab });
        return { result, count: writesTo(path, start).length };
      });
    const done = await play("/api/orders");
    const cut = await play("/api/orders/cut");
    return {
      expect: {
        "it passes, with one order": done.result.status === "passed" && done.result.reads.id !== undefined && done.count === 1,
        "cut, it may have been done, and is not sent again": cut.result.status === "failed" && cut.result.reason.includes("may have been done") && cut.count === 1,
      },
      seen: { done, cut },
    };
  });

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
