// Checks the agent's tabs, its process and the coordinator together in a real Electron, against
// pages served on this computer and a model that follows a script. `npm run e2e:agent-tab`: one line
// per check, exit code 1 when one fails. No network; the window stays off the screen.
"use strict";

const { app, BaseWindow, BrowserWindow, utilityProcess, webContents } = require("electron");
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const dist = join(__dirname, "..", "..", "dist");
const { AgentCoordinator } = require(join(dist, "main/agent/coordinator.js"));
const { AgentHost } = require(join(dist, "main/agent/host.js"));
const { LibraryStore } = require(join(dist, "main/stores/library-store.js"));
const { AgentFiles } = require(join(dist, "main/stores/agent-files.js"));
const { AgentSettingsStore } = require(join(dist, "main/stores/agent-settings-store.js"));
const { ApprovalStore } = require(join(dist, "main/stores/approval-store.js"));
const { TabManager } = require(join(dist, "main/tab-manager.js"));

const profile = mkdtempSync(join(tmpdir(), "chipper-e2e-"));
app.setPath("userData", profile);
app.commandLine.appendSwitch("host-resolver-rules", "MAP * 127.0.0.1");

let failures = 0;
function check(name, passed, detail) {
  failures += passed ? 0 : 1;
  console.log(passed ? "ok  " : "FAIL", name, passed ? "" : JSON.stringify(detail));
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test) {
  for (let i = 0; i < 200; i++) {
    if (test()) {
      return true;
    }
    await sleep(50);
  }
  return false;
}
function finish(code) {
  rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
setTimeout(() => {
  console.log("FAIL the run took too long");
  finish(1);
}, 300_000);

const STYLE = "<style>body{margin:0}a,button,iframe{position:fixed;left:0;width:200px;height:40px;border:0}</style>";
const pages = {
  "/user": "<title>User</title>The user's page",
  "/main": `${STYLE}<title>Main</title><script>window.hits=[]</script>
    <a href="/popup" target="_blank" style="top:0">Details</a>
    <button role="tab" style="top:50px" onclick="hits.push('tab')">Overview</button>
    <button role="tab" style="top:100px" onclick="document.documentElement.requestFullscreen()">Wide</button>
    <button style="top:150px" onclick="hits.push('sent')">Send</button>
    <iframe style="top:200px" src="http://b.test:PORT/frame"></iframe>`,
  "/frame": `${STYLE}<button role="tab" onclick="document.title='x';this.textContent='Pressed'">Inner</button>`,
  "/popup": "<title>Popup</title>Popup text",
  "/start": `${STYLE}<title>Start</title><script>window.hits=[]</script>
    <button role="tab" style="top:0" onclick="setTimeout(()=>{location='/slow'},400)">Go</button>
    <a href="/slow" target="_blank" style="top:50px">Later</a>
    <button style="top:100px" onclick="fetch('/sent')">Send</button>
    <button role="tab" style="top:250px" onclick="new EventSource('/events');fetch('/late').then((r)=>r.text()).then((t)=>{news.textContent=t})">Update</button>
    <button role="tab" style="top:300px" onclick="fetch('/hang')">Poll</button>
    <p id="news" style="position:fixed;top:350px">Old news</p>
    <label style="position:fixed;top:150px">Name <input onkeydown="hits.push(event.key);document.title=hits.join()"></label>
    <p style="position:fixed;top:200px">First text</p>`,
  "/live": `${STYLE}<title>Live</title><script>
      const poll = () => fetch('/hang').catch(() => undefined);
      poll();
      setInterval(() => fetch('/late?' + Math.random()), 700);
    </script>
    <button role="tab" style="top:0" onclick="state.textContent='Opened'">Details</button>
    <button role="tab" style="top:50px" onclick="fetch('/hang')">Poll</button>
    <p id="state" style="position:fixed;top:100px">Closed</p>`,
  "/slow": "<title>Slow</title>Slow text",
  "/late": "New news",
};

/** "Send" is the fourth element of the page. */
const SCRIPT = (site) => ({
  toolCalls: [
    [{ id: "1", name: "open_url", args: { url: `${site}/main` } }],
    [{ id: "2", name: "snapshot", args: {} }],
    [{ id: "3", name: "click", args: { ref: "e4" } }],
    [{ id: "4", name: "expect", args: { text: "Overview" } }],
  ],
  text: "All done",
});

/**
 * A link of the panel (ui/js/markdown.js): no way of clicking it may send a request. Chromium turns
 * an Option-click on an `href` into a download, which leaves before anyone can ask.
 */
async function checkPanelLinks() {
  const hits = [];
  const server = createServer((request, response) => {
    const files = {
      "/panel": ["text/html", '<style>a{position:fixed;left:0;top:0;width:200px;height:200px}</style><script type="module" src="/page.js"></script>'],
      "/page.js": ["text/javascript", 'import { renderMarkdown } from "./markdown.js";\ndocument.body.append(renderMarkdown(document, "[x](http://localhost:" + location.port + "/leak)"));'],
      "/markdown.js": ["text/javascript", readFileSync(join(__dirname, "..", "..", "ui", "js", "markdown.js"))],
    };
    const [type, body] = files[request.url] ?? ["text/plain", "ok"];
    if (files[request.url] === undefined && request.url !== "/favicon.ico") {
      hits.push(request.url);
    }
    response.setHeader("content-type", type);
    response.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const window = new BrowserWindow({ show: false, paintWhenInitiallyHidden: true, width: 400, height: 400 });
  const { webContents: contents } = window;
  let asked = 0;
  let downloads = 0;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.session.on("will-download", (event) => {
    downloads += 1;
    event.preventDefault();
  });
  // As the panel does: the navigation is refused, and the question is asked instead.
  contents.on("will-frame-navigate", (event) => {
    asked += 1;
    event.preventDefault();
  });
  await window.loadURL(`http://127.0.0.1:${server.address().port}/panel`);
  await sleep(500);
  contents.debugger.attach();
  for (const [name, button, modifiers] of [["plain", "left", 0], ["option", "left", 1], ["command", "left", 4], ["shift", "left", 8], ["middle", "middle", 0]]) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await contents.debugger.sendCommand("Input.dispatchMouseEvent", { type, x: 50, y: 50, button, modifiers, clickCount: 1 });
    }
    await sleep(500);
    check(`${name} click on a panel link sends nothing`, hits.length === 0 && downloads === 0, { hits, downloads });
    check(`${name} click on a panel link ${button === "left" ? "asks" : "does nothing"}`, asked === (button === "left" ? 1 : 0), asked);
    asked = 0;
  }
  window.destroy();
  server.close();
}

async function run() {
  await checkPanelLinks();
  const requests = [];
  const cut = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url === "/hang") {
      return;
    }
    if (request.url === "/redirect/slow") {
      setTimeout(() => response.writeHead(302, { location: "/redirected" }).end(), 700);
      return;
    }
    if (request.url === "/events") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: 1\n\n");
      return;
    }
    response.on("close", () => {
      if (!response.writableFinished) {
        cut.push(request.url);
      }
    });
    response.setHeader("content-type", "text/html;charset=utf-8");
    // Longer than a replay waits on a page where nothing moves.
    setTimeout(() => {
      response.end((pages[request.url] ?? "none").replaceAll("PORT", String(server.address().port)));
    }, { "/slow": 2500, "/late": 3000, "/sent": 3000 }[request.url] ?? 0);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const site = `http://localhost:${server.address().port}`;

  const window = new BaseWindow({ width: 900, height: 700, x: -5000, y: 0, show: false });
  window.showInactive();
  const effects = [];
  const acted = [];
  let coordinator = null;
  const tabs = new TabManager({
    host: { window, tabArea: () => ({ x: 0, y: 0, width: 900, height: 700 }), isOsFullscreen: () => false, applyFullscreen: (effect) => effects.push(effect) },
    preloadPath: join(dist, "preload/preload.js"),
    blocklist: {
      isBlocked: (url) => url.hostname === "blocked.test",
      isBlockedAddress: (url) => URL.canParse(url) && new URL(url).hostname === "blocked.test",
    },
    bookmarks: { onChange: () => undefined, contains: () => false },
    history: { visit: () => false, setTitle: () => undefined },
    ads: { shouldBlockPopup: () => false, shouldBlock: () => false },
    notify: () => undefined,
    changed: () => undefined,
    userActed: (id) => {
      acted.push(id);
      coordinator?.userActed(id);
    },
  });
  const user = tabs.create({ url: `${site}/user` });
  const views = () => window.contentView.children;

  // --- The tab alone
  const tab = tabs.createAgentTab();
  const first = webContents.fromId(tab.webContentsId);
  const { driver } = tab;
  check("the agent's tab is behind, and drawn", tabs.activeId === user && views()[0].webContents === first && views()[0].getVisible());
  await driver.open(`${site}/main`);
  await sleep(500);
  let page = await driver.snapshot();
  const ref = (name) => page.split("\n").find((line) => line.includes(`"${name}"`))?.match(/\[(e\d+)\]/)?.[1];
  const click = async (name) => {
    page = await tab.driver.snapshot();
    const { token } = await tab.driver.inspect(ref(name));
    await tab.driver.click(ref(name), token);
    await sleep(300);
  };
  check("the frame's address is told", driver.sources().some((url) => url.startsWith("http://b.test")), driver.sources());
  check("a picture of a tab behind", (await driver.screenshot()).length > 1000);
  await click("Overview");
  await click("Inner");
  page = await driver.snapshot();
  check("clicks land, in a frame of another site too", page.includes('"Pressed"') && (await first.executeJavaScript("hits.join()")) === "tab", page);
  const { token } = (await driver.inspectFocused()) ?? { token: null };
  await driver.pressKey("Tab", token);
  check("the agent's own input is not the user's", acted.length === 0, acted);
  await click("Wide");
  await sleep(300);
  check("a page behind does not take the window", effects.every(({ setOs, chromeHidden }) => setOs !== true && chromeHidden !== true), effects);
  check("a blocked site is refused", await driver.open("http://blocked.test/").then(() => false, (error) => /blocklist/.test(error.message)));

  await click("Details");
  await until(() => tab.webContentsId !== first.id && tab.driver.currentUrl().endsWith("/popup"));
  await sleep(300);
  check("the popup is the agent's tab, and the user's stays in front", tab.webContentsId !== first.id && tabs.activeId === user, tab.driver.currentUrl());
  check("the popup is driven", (await tab.driver.readText()).includes("Popup text"));
  check("both tabs are the agent's, the user's is not", tab.owns(first.id) && tab.owns(tab.webContentsId) && !tab.owns(views().find((one) => one.webContents.getURL().endsWith("/user")).webContents.id));
  tabs.close(tabs.idOfWebContents(tab.webContentsId));
  check("closing the popup gives the first tab back", tab.webContentsId === first.id && !tab.closed());

  first.sendInputEvent({ type: "mouseDown", x: 20, y: 160, button: "left", clickCount: 1 });
  first.sendInputEvent({ type: "mouseUp", x: 20, y: 160, button: "left", clickCount: 1 });
  await sleep(200);
  check("the user's click is the user's", acted.length > 0 && acted.every((id) => id === first.id), acted);
  const count = tabs.list().length;
  first.sendInputEvent({ type: "mouseDown", x: 20, y: 20, button: "left", clickCount: 1 });
  first.sendInputEvent({ type: "mouseUp", x: 20, y: 20, button: "left", clickCount: 1 });
  await until(() => tabs.list().length > count);
  check("a popup the user opened there is not the agent's", tab.webContentsId === first.id && tabs.list().length === count + 1);

  tabs.activate(tabs.idOfWebContents(first.id));
  check("the agent's tab comes to the front", views().at(-1).webContents === first);
  tabs.activate(user);
  check("and goes back behind, still drawn", views()[0].webContents === first && views()[0].getVisible());

  first.forcefullyCrashRenderer();
  await sleep(300);
  await driver.open(`${site}/main`).catch(() => driver.open(`${site}/main`));
  check("the tab works again after a crash", (await driver.snapshot()).includes("Overview"));
  tabs.close(tabs.idOfWebContents(first.id));
  await sleep(200);
  check("a closed tab is closed", tab.closed() && driver.currentUrl() === "", [tab.closed(), driver.currentUrl()]);

  // --- Quitting while a request is on its way
  const { parseRequest } = require("../../dist/shared/request.js");
  for (const [name, leave] of [["quitting", () => undefined], ["quitting right after the tab closed", (id) => tabs.close(id)]]) {
    const made = tabs.createAgentTab(true);
    await made.driver.open(`${site}/main`);
    const { network } = made.driver;
    const { token } = await network.prepare(parseRequest({ method: "GET", url: `${site}/redirect/slow` }), new Map());
    const sent = network.send(token, { timeoutMs: 9000, endMarker: null, signal: new AbortController().signal, accounts: [] }).catch((error) => error.message);
    const gone = () => requests.filter((url) => url === "/redirect/slow").length;
    const start = gone();
    await until(() => gone() > start);
    leave(tabs.idOfWebContents(made.webContentsId));
    const from = Date.now();
    await tabs.stopSending();
    const took = Date.now() - from;
    const end = await sent;
    await sleep(1000);
    check(`${name} stops the request, and its redirect never leaves`, /stopped/.test(end) && took < 5500 && !requests.includes("/redirected"), [end, took]);
    made.release();
  }
  await tabs.stopSending();

  // --- Tabs the agent lets go of
  const open = async () => {
    const made = tabs.createAgentTab();
    await made.driver.open(`${site}/main`);
    return { made, contents: webContents.fromId(made.webContentsId) };
  };
  const viewOf = (contents) => views().find((one) => one.webContents === contents);
  const unused = await open();
  const before = tabs.list().length;
  unused.made.release();
  check("a tab nobody used closes with the task", unused.made.closed() && tabs.list().length === before - 1 && tabs.activeId === user, tabs.list().length);

  const used = await open();
  used.contents.sendInputEvent({ type: "mouseDown", x: 20, y: 160, button: "left", clickCount: 1 });
  used.contents.sendInputEvent({ type: "mouseUp", x: 20, y: 160, button: "left", clickCount: 1 });
  await sleep(200);
  check("it is held until then", used.contents.debugger.isAttached() && viewOf(used.contents).getVisible());
  used.made.release();
  await until(() => !used.contents.debugger.isAttached());
  check("a tab the user used stays, no longer held", !used.made.closed() && !used.contents.debugger.isAttached() && !viewOf(used.contents).getVisible() && used.contents.getBackgroundThrottling(), viewOf(used.contents).getVisible());
  const actedBefore = acted.length;
  tabs.activate(tabs.idOfWebContents(used.contents.id));
  used.contents.sendInputEvent({ type: "mouseDown", x: 20, y: 160, button: "left", clickCount: 1 });
  used.contents.sendInputEvent({ type: "mouseUp", x: 20, y: 160, button: "left", clickCount: 1 });
  await sleep(200);
  check("it is a tab like the others", views().at(-1).webContents === used.contents && viewOf(used.contents).getVisible() && acted.length === actedBefore, acted.length);
  tabs.activate(user);
  check("and is hidden like them", !viewOf(used.contents).getVisible());
  tabs.close(tabs.idOfWebContents(used.contents.id));

  const watched = await open();
  tabs.activate(tabs.idOfWebContents(watched.contents.id));
  watched.made.release();
  await until(() => !watched.contents.debugger.isAttached());
  check("a tab the user looks at does not close", !watched.made.closed() && viewOf(watched.contents).getVisible() && tabs.activeId === tabs.idOfWebContents(watched.contents.id));
  tabs.close(tabs.activeId);
  tabs.activate(user);

  // --- A task, with the real agent process
  const script = join(profile, "script.json");
  process.env.CHIPPER_FAKE_MODEL = script;
  const dir = join(profile, "agent");
  const settings = new AgentSettingsStore(dir, {
    isAvailable: () => true,
    encrypt: (text) => Buffer.from(text),
    decrypt: (data) => data.toString(),
  });
  const approvals = new ApprovalStore(dir);
  await Promise.all([settings.load(), approvals.load()]);
  await settings.saveProvider({ provider: "anthropic", model: "", region: null, baseUrl: null }, { apiKey: "none" });
  const processes = [];
  const library = new LibraryStore(profile);
  const host = new AgentHost({
    fork: (...args) => {
      processes.push(utilityProcess.fork(...args));
      return processes.at(-1);
    },
    isPackaged: false,
    env: process.env,
  });
  coordinator = new AgentCoordinator({
    link: () => host.link(),
    openTab: () => tabs.createAgentTab(),
    settings,
    approvals,
    files: new AgentFiles(dir),
    library,
    skillsDir: join(dist, "..", "skills"),
    allowLoopback: true,
    changed: () => undefined,
  });
  const agentPage = () => webContents.getAllWebContents().find((one) => one.getURL() === `${site}/main`);
  writeFileSync(script, JSON.stringify(SCRIPT(site)));

  await coordinator.ask("Send it", null);
  check("the click waits for the user", await until(() => coordinator.state().approval !== null), coordinator.state());
  await sleep(300);
  check("nothing was sent", (await agentPage().executeJavaScript("hits.length")) === 0);
  await coordinator.answer(coordinator.state().approval.id, "once", null);
  check("the task ends", await until(() => !coordinator.state().running) && coordinator.state().error === null, coordinator.state());
  check("it was sent once", (await agentPage().executeJavaScript("hits.join()")) === "sent");
  const { steps, messages } = coordinator.state().conversation;
  check("the steps are kept", steps.map(({ status }) => status).join() === "done,done,done,done" && messages.at(-1).text === "All done", steps);
  const trace = coordinator.trace();
  check(
    "what was done is recorded, to be done again",
    trace.blocked === null &&
      JSON.stringify(trace.steps) ===
        JSON.stringify([
          { do: "open", url: `${site}/main` },
          { do: "click", target: { role: "button", name: "Send", within: [], frame: new URL(site).origin } },
          { do: "expect", text: "Overview" },
        ]),
    trace,
  );

  const firstTask = agentPage();
  await coordinator.ask("Again", null);
  await until(() => coordinator.state().approval !== null);
  check("the tab of the conversation left is closed", await until(() => firstTask.isDestroyed()));
  const exited = new Promise((resolve) => processes.at(-1).once("exit", () => resolve(true)));
  coordinator.stop();
  check("a stop ends the process", await Promise.race([exited, sleep(5000).then(() => false)]));
  await coordinator.ask("Once more", null);
  await until(() => coordinator.state().approval !== null);
  processes.at(-1).kill();
  check("a dead process ends the task", (await until(() => !coordinator.state().running)) && coordinator.state().approval === null && coordinator.state().error !== null);
  check("nothing more was sent", (await agentPage().executeJavaScript("hits.length")) === 0);

  // --- Library entries, replayed with no agent process
  await coordinator.flush();
  const count0 = processes.length;
  const play = async (...steps) => {
    const entry = { version: 1, name: "e2e", kind: "test", description: "", params: [], needsUser: false, steps };
    return coordinator.run(await library.add(entry), {});
  };
  const opens = { do: "open", url: `${site}/start` };
  const target = (role, name) => ({ role, name, within: [], frame: new URL(site).origin });
  const readsPage = { do: "read", target: null, as: "page" };
  const tabsBefore = tabs.list().length;
  let played = await play(opens, { do: "click", target: target("tab", "Go") }, readsPage);
  check("a replay reads the page that came late, not the one before", played.status === "passed" && played.reads.page.includes("Slow text"), played);
  played = await play(opens, { do: "click", target: target("link", "Later") }, readsPage);
  check("and the popup that came late", played.status === "passed" && played.reads.page.includes("Slow text"), played);
  const name = target("textbox", "Name");
  played = await play(opens, { do: "type", target: name, text: "Ann" }, { do: "press", target: name, key: "ArrowDown" }, { do: "read", target: name, as: "field" });
  check("a key goes to the element it was recorded on", played.status === "passed", played);
  played = await play(opens, { do: "press", target: name, key: "ArrowDown" });
  check("and to no other", played.status === "failed" && played.step === 2 && /focus/.test(played.reason), played);
  const live = { do: "open", url: `${site}/live` };
  played = await play(live, { do: "click", target: target("tab", "Details") }, readsPage, { do: "click", target: target("tab", "Details") });
  check("a page that always has requests under way is replayed", played.status === "passed" && played.reads.page.includes("Opened"), played);
  played = await play(live, { do: "click", target: target("tab", "Poll") });
  check("but what the click itself sent there is waited for", played.status === "failed" && played.step === 2 && /may have been done/.test(played.reason), played);
  const sending = play(opens, { do: "click", target: target("button", "Send") });
  check("a replayed click waits for the user", await until(() => coordinator.state().approval !== null), coordinator.state());
  check("nothing was sent before the answer", !requests.includes("/sent"));
  await coordinator.answer(coordinator.state().approval.id, "once", null);
  played = await sending;
  check("then it is sent, once, and the tab stays until it is answered", played.status === "passed" && requests.filter((url) => url === "/sent").length === 1 && !cut.includes("/sent"), [played, cut]);
  played = await play(opens, { do: "click", target: target("tab", "Update") }, readsPage);
  check("a read waits for what the click asked the site for", played.status === "passed" && played.reads.page.includes("New news"), played);
  played = await play(opens, { do: "click", target: target("tab", "Poll") });
  check("a last click that is never answered is not passed", played.status === "failed" && played.step === 2 && /may have been done/.test(played.reason), played);
  played = await play(opens, { do: "click", target: target("tab", "Gone") });
  check("an element that is gone fails its step", played.status === "failed" && played.step === 2, played);
  check("the tabs of the replays are closed, and no process was started", tabs.list().length === tabsBefore && processes.length === count0, tabs.list().length);

  console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
  finish(failures === 0 ? 0 : 1);
}

app.on("window-all-closed", () => undefined);
app.whenReady().then(run).catch((error) => {
  console.log("FAIL", error);
  finish(1);
});
