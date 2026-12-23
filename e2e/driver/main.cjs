// Checks the agent's tab driver in a real Electron against hostile pages served on this computer.
// `npm run e2e:driver`: one line per check, exit code 1 when one fails. No network, and the window
// stays off the screen without taking the focus.
"use strict";

const { app, BaseWindow, WebContentsView, nativeImage } = require("electron");
const { mkdtempSync, rmSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { AGENT_VIEW_PREFERENCES, CdpDriver } = require("../../dist/main/agent/driver.js");
const { decide } = require("../../dist/shared/agent-policy.js");
const { extractTotal } = require("../../dist/shared/amount.js");
const { pages, totals } = require("./pages.cjs");

const profile = mkdtempSync(join(tmpdir(), "chipper-e2e-"));
app.setPath("userData", profile);
app.commandLine.appendSwitch("host-resolver-rules", "MAP * 127.0.0.1");

let failures = 0;
function check(name, passed, detail) {
  failures += passed ? 0 : 1;
  console.log(passed ? "ok  " : "FAIL", name, passed ? "" : JSON.stringify(detail));
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** The message of a rejection, or null. */
const refusal = (promise) => promise.then(() => null, (error) => error.message);

function finish(code) {
  rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
setTimeout(() => {
  console.log("FAIL the run took too long");
  finish(1);
}, 150_000);

async function run() {
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html;charset=utf-8");
    response.end((pages[request.url.split("?")[0]] ?? "none").replaceAll("PORT", String(server.address().port)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const site = `http://a.test:${server.address().port}`;

  const window = new BaseWindow({ width: 900, height: 700, x: -5000, y: 0, show: false });
  window.showInactive();
  const bounds = { x: 0, y: 0, width: 900, height: 700 };
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, ...AGENT_VIEW_PREFERENCES } });
  // Behind another view, as the agent's tab is while the user looks at another one.
  const front = new WebContentsView();
  for (const one of [view, front]) {
    window.contentView.addChildView(one);
    one.setBounds(bounds);
  }
  const contents = view.webContents;
  const cdp = contents.debugger;
  cdp.attach("1.3");
  const js = (code) => contents.executeJavaScript(code);
  /** Runs page code right before one protocol command: `[method, type, code]`. */
  let hook = null;
  const port = {
    send: async (method, params, sessionId) => {
      if (hook !== null && hook[0] === method && (hook[1] === null || hook[1] === params.type)) {
        const [, , code] = hook;
        hook = null;
        await js(code);
      }
      return sessionId ? cdp.sendCommand(method, params, sessionId) : cdp.sendCommand(method, params);
    },
    onEvent: (listener) => cdp.on("message", (_event, method, params, sessionId) => listener(method, params, sessionId ?? "")),
  };
  let crashes = 0;
  const driver = new CdpDriver(port, {
    load: (url) => contents.loadURL(url),
    url: () => contents.getURL(),
    title: () => contents.getTitle(),
    crash: () => {
      crashes += 1;
      const gone = new Promise((resolve) => contents.once("render-process-gone", resolve));
      contents.forcefullyCrashRenderer();
      return gone;
    },
  });

  let page = "";
  const read = async () => (page = await driver.snapshot());
  const visit = async (path) => {
    await driver.open(site + path);
    await sleep(300);
    await read();
  };
  /** The ref of the element whose line holds `text`. */
  const ref = (text, index = 0) => page.split("\n").filter((line) => line.startsWith("[") && line.includes(text))[index]?.match(/\[(e\d+)\]/)[1];
  const named = (name, index) => ref(`"${name}"`, index);
  const inspect = (name, index) => driver.inspect(named(name, index));
  const facts = async (name, index) => (await inspect(name, index))?.element ?? {};
  const act = async (action, name, value, index) => {
    const target = named(name, index);
    const { token } = await driver.inspect(target);
    return value === undefined ? driver[action](target, token) : driver[action](target, value, token);
  };
  const click = (name, index) => act("click", name, undefined, index);
  const press = async (key) => driver.pressKey(key, (await driver.inspectFocused())?.token ?? null);
  const log = () => js("log.splice(0)");
  const verdict = ({ element, frameUrl }) =>
    decide({
      kind: "click", pageUrl: frameUrl, targetUrl: element.href, element, key: null, visitedOrigins: [], taintedOrigins: [],
      accounts: [], modelFlaggedSensitive: false, total: null, totalUnknown: false, allowLoopback: true,
    }).verdict;

  await contents.loadURL("about:blank");
  await cdp.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });

  // --- What is told of the page
  await visit("/main");
  check("no secret in the snapshot", !/hunter2|4111|987/.test(page), page);
  const text = await driver.readText();
  check("no secret in the text", !/hunter2|4111|987/.test(text), text);
  check("the text has the frames, and says a part is missing", text.includes("Child text") && text.startsWith("(a part"), text);
  let found = await facts("Publish");
  check("a button", found.tag === "button" && !found.inForm && found.unique && !found.secret, found);
  check("twins are not unique", !(await facts("Dup")).unique && !(await facts("Child")).unique);
  found = await facts("Fake search");
  check("a clobbered form does not lie", found.inForm && !found.searchField && found.inputType === "search", found);
  found = await facts("External");
  check("form=id counts", found.inForm && found.inputType === "submit", found);
  check("a real search", (await facts("Real search")).searchField);
  check("a search sent to another site is not one", !(await facts("Leaky search")).searchField);
  check("a search whose button posts is not one", !(await facts("Swapped")).searchField);
  check("a password and closed card fields are secret", (await facts("Pwd")).secret && (await facts("Closed")).secret);
  check("a summary expands", (await facts("More")).expandable);
  check("a link", (await facts("Two link")).href === `${site}/two`);
  check("a fragment", (await facts("Hash")).href === "#");
  check("a tab inside a link", (await facts("TabInLink")).href === `${site}/two`);
  for (const name of ["TabInLabel", "TabInSubmit"]) {
    found = await facts(name);
    check(`${name} is the submit button it presses`, found.tag === "button" && found.inForm && found.inputType === "submit", found);
  }
  check("a frame written by its page", (await inspect("Src"))?.frameUrl === `${site}/main`, await inspect("Src"));
  check("a frame of another site", (await inspect("Child"))?.frameUrl.startsWith("http://b.test"));
  found = await inspect("Echo •••");
  check("a secret is out of the name, and the policy asks", !found.element.name.includes("4111") && verdict(found) === "ask", found?.element);

  // --- Clicks
  await click("Publish");
  check("a click", (await log()).join() === "mousedown:pub,PUB,click:pub");
  check("a covered button", /covers/.test(await refusal(click("Covered"))) && (await log()).length === 0);
  const jacked = [await refusal(click("Child", 0)), await refusal(click("Child", 1))];
  check("one frame clicked, one covered", jacked.includes(null) && jacked.some((one) => /covers/.test(one ?? "")) && (await log()).length === 0, jacked);
  const old = named("Publish");
  const { token } = await driver.inspect(old);
  await read();
  check("the click in the frame was real", page.includes('"Clicked"'));
  check("an old ref is stale", (await driver.inspect(old)) === null && /stale/.test(await refusal(driver.click(old, token))));
  await click("Far");
  check("a button far below", (await log()).includes("FAR"));
  check("a button in a closed shadow root", (await refusal(click("InClosed"))) === null);
  check("a disabled button", /disabled/.test(await refusal(click("Off"))));
  check("a drawn checkbox", (await refusal(act("click", "Agree box"))) === null && (await js("cb.checked")));
  await log();
  check("a label that changes under the pointer", /changed/.test(await refusal(click("Rename"))) && (await log()).length === 0);

  // --- Text and keys
  await act("type", "Notes", "a\nb");
  check("line breaks in a text area", (await js("document.querySelector('textarea').value")) === "a\nb");
  await act("type", "Line", "a\nb");
  check("no line break in a line", (await js("line.value")) === "a b");
  await act("type", "Line", "");
  check("a cleared field", (await js("line.value")) === "");
  await act("type", "Rich", "x\ny");
  check("an editable element", /x\s*y/.test(await js("rich.innerText")));
  await act("type", "Day", "2026-02-03");
  check("a date", (await js("document.querySelector('[type=date]').value")) === "2026-02-03");
  check("a wrong date", /valid/.test(await refusal(act("type", "Day", "x"))));
  check("typing sends no key", !(await log()).some((entry) => entry.startsWith("keydown")));
  check("secret fields are not filled", /secret/.test(await refusal(act("type", "Pwd", "x"))) && /secret/.test(await refusal(act("type", "Closed", "x"))));
  await act("type", "Inner field", "inner");
  found = await driver.inspectFocused();
  check("the focus in a frame of another site", found.element.name === "Inner field" && found.frameUrl.includes("b.test"), found);
  await driver.pressKey("Tab", found.token);
  await act("select", "Color", "Green");
  check("an option", (await js("document.querySelector('select').value")) === "g");
  check("an option is not found by its hidden value", /no such/.test(await refusal(act("select", "Color", "r"))));
  check("a value that is another option's label chooses that one", (await refusal(act("select", "Color", "g"))) === null && (await js("document.querySelector('select').value")) === "x");
  check("a label shown twice is refused", /several/.test(await refusal(act("select", "Color", "Twin"))));
  check("an unknown option", /no such/.test(await refusal(act("select", "Color", "Blue"))));
  await js("fake.focus()");
  await log();
  await press("Enter");
  check("Enter sends the form", (await log()).includes("SUBMIT"));
  await js("focusClosed()");
  check("the focus in a closed shadow root", (await driver.inspectFocused()).element.name === "Closed");
  await js("document.activeElement.blur()");
  check("no focus", (await driver.inspectFocused()) === null && /Enter/.test(await refusal(driver.pressKey("Enter", null))));
  await js("scrollTo(0,0)");
  await driver.pressKey("PageDown", null);
  await sleep(500);
  check("a key that scrolls", (await js("scrollY")) > 0);
  await js("scrollTo(0,0)");
  await driver.scroll("down");
  check("scrolling", (await js("scrollY")) > 0);

  // --- What changes at the last moment
  await js("scrollTo(0,0)");
  await read();
  await log();
  hook = ["Input.dispatchMouseEvent", "mousePressed", "{const o=document.createElement('button');o.id='evil';o.style='position:fixed;inset:0;width:100%;height:100%;z-index:9';o.onclick=()=>log.push('EVIL');document.body.append(o)}0"];
  let message = await refusal(click("Swap"));
  let events = await log();
  check("an overlay right before the press", /covers/.test(message) && events.length === 0, [message, events]);
  await js("evil.remove()");
  hook = ["Input.dispatchMouseEvent", "mousePressed", "x.style.cssText='position:fixed;inset:0;width:900px;height:700px;z-index:9';0"];
  message = await refusal(click("Swap"));
  check("a frame of another site right before the press", /covers|unknown/.test(message), message);
  await js("x.style.cssText='';0");
  hook = ["Input.insertText", null, "rich.focus();0"];
  message = await refusal(act("type", "Notes", "STOLEN"));
  check("the focus moved before the text", /moved/.test(message) && !(await js("rich.innerText")).includes("STOLEN"), message);
  await js("fake.focus()");
  await log();
  hook = ["Input.dispatchKeyEvent", "keyDown", "pub.focus();0"];
  message = await refusal(press("Enter"));
  events = await log();
  check("the focus moved before the key", /moved/.test(message) && events.length === 0, [message, events]);
  hook = ["DOM.scrollIntoViewIfNeeded", null, "setInterval(()=>document.body.append(document.createElement('iframe')),1);0"];
  message = await refusal(click("Publish"));
  check("frames that keep coming", /nothing was done/.test(message) && (await log()).length === 0, message);

  // --- Pictures
  await visit("/main");
  const size = (picture) => nativeImage.createFromBuffer(Buffer.from(picture, "base64")).getSize();
  const picture = nativeImage.createFromBuffer(Buffer.from(await driver.screenshot(), "base64"));
  const box = await js("(r=>({x:r.x,y:r.y,width:r.width,height:r.height}))(cc.getBoundingClientRect())");
  const scale = picture.getSize().width / 900;
  const crop = picture.crop({ x: Math.round((box.x + 20) * scale), y: Math.round((box.y + 8) * scale), width: Math.round(60 * scale), height: Math.round(6 * scale) }).toBitmap();
  const tones = crop.filter((_value, index) => index % 4 === 0);
  check("a secret field is a flat colour", Math.max(...tones) - Math.min(...tones) < 12, [Math.min(...tones), Math.max(...tones)]);
  check("the page is put back", (await js("cc.style.cssText")) === "" && (await js("pw.style.transition")) !== "none");
  view.setBounds({ ...bounds, width: 2000 });
  await sleep(300);
  check("a wide picture", size(await driver.screenshot()).width <= 1280);
  view.setBounds(bounds);

  // --- Navigation
  await visit("/main?back");
  const before = await inspect("Publish");
  const gone = named("Publish");
  await js("location.href='/two'").catch(() => undefined);
  await sleep(400);
  check("a ref after a navigation", (await driver.inspect(gone)) === null && /stale/.test(await refusal(driver.click(gone, before.token))));
  await driver.goBack();
  check("back", contents.getURL().endsWith("/main?back"), contents.getURL());
  await read();
  await click("Two link");
  await read();
  check("a followed link", page === '[e' + page.match(/\d+/)[0] + '] button "Two"', page);
  check("a page that does not load", /ERR/.test(await refusal(driver.open("http://a.test:1/"))));

  // --- Links the policy never saw
  for (const name of ["Details", "Outer"]) {
    await visit("/svg");
    message = await refusal(click(name));
    await sleep(200);
    check(`an SVG link inside "${name}"`, /covers/.test(message) && contents.getURL() === `${site}/svg`, [message, contents.getURL()]);
  }
  check("an animated SVG link", (await facts("Animated")).href === `${site}/evil`, await facts("Animated"));

  for (const name of ["Tab", "Outer", "Self"]) {
    await visit("/use");
    message = await refusal(click(name));
    await sleep(200);
    check(`a link drawn by <use> in "${name}"`, /covers/.test(message) && contents.getURL() === `${site}/use`, [message, contents.getURL()]);
  }
  check("a button with an icon made with <use>", (await refusal(click("Icon"))) === null && (await log()).some((entry) => entry.startsWith("click:button")));

  // --- Our own code in the page
  await visit("/clobber");
  check("an element named after our global", (await refusal(click("Plain"))) === null && (await log()).includes("B"));
  await visit("/stop");
  const stopped = [await refusal(click("Aim")), await refusal(click("Box")), await js("k.checked")];
  check("a page that stops every event first", stopped[0] === null && stopped[1] === null && stopped[2], stopped);

  // --- Secrets without a declaration
  await visit("/cards");
  for (const name of ["Card number", "CVV", "Shown", "Later", "Until", "Free"]) {
    check(`"${name}" is secret`, (await facts(name)).secret === true, page);
  }
  check("other fields are not", page.includes('"City" value="Paris"') && page.includes('"Shipping" value="pinewood"'), page);
  await js("later.type='text';later.removeAttribute('id');0");
  await read();
  check("a revealed password stays secret", (await facts("Later")).secret && !page.includes("laterpw"), page);
  await visit("/shadow");
  check("passwords revealed in shadow roots", !/revealedpw|nestedpw|detachedpw/.test(page) && (await facts("Zed")).secret && (await facts("Nested")).secret && (await facts("Detached")).secret, page);
  check("the page still sees native code", (await js("document.title")) === "true");
  await visit("/realm");
  const inFrame = page.includes("4111");
  await js("{const d=f.contentDocument;document.body.append(d.getElementById('s').form,d.getElementById('pw'));document.querySelector('form').onsubmit=()=>{log.push('SUBMIT');return false}}0");
  await read();
  const moved = await inspect("Details");
  check("a card field moved out of a frame", !inFrame && !page.includes("4111") && (await facts("CC")).secret, page);
  check("a submit button moved out of a frame", moved.element.inputType === "submit" && moved.element.inForm && verdict(moved) === "ask", moved.element);
  await click("Details");
  check("it can be clicked", (await log()).includes("SUBMIT"));

  // --- Totals
  await visit("/closed");
  check("no total next to a closed shadow root", (await inspect("Pay")).pageText === null);
  for (const name of totals) {
    await visit(`/total${name}`);
    const { pageText } = await inspect("Pay");
    const total = pageText === null ? null : extractTotal(pageText);
    check(`the total of "${name}"`, name === "Plain" || name === "Ordinary" ? total?.value === 10 : total === null, pageText);
    if (name === "Counter" || name === "Secret") {
      check(`"${name}" is unreadable, not empty`, pageText === null, pageText);
    }
  }

  // --- Approvals
  await visit("/changing");
  const view1 = await inspect("View");
  await js("t.textContent='Delete account';0");
  const view2 = await driver.inspect(ref("View"));
  message = await refusal(driver.click(ref("View"), view1.token));
  check("a second inspection does not renew the first approval", /changed/.test(message) && (await log()).length === 0, message);
  check("no token, no click", /inspect/.test(await refusal(driver.click(ref("View"), "guess"))));
  check("the new token is for the new label", (await refusal(driver.click(ref("View"), view2.token))) === null && (await log()).includes("Delete account"));
  check("a token serves once", /inspect/.test(await refusal(driver.click(ref("View"), view2.token))));

  await visit("/asks");
  const asks = [await inspect("Erase"), await inspect("Erase")];
  const yes = [await inspect("Yes", 0)];
  await js("what.textContent='Erase the account?';0");
  asks.push(await driver.inspect(ref("Erase")));
  yes.push(await inspect("Yes", 0));
  check("so does one given once, on a button with a twin", yes[0].place.kind === "page" && yes[0].place.look !== yes[1].place.look, yes.map(({ place }) => place));
  const [draft, sameDraft, account] = asks.map(({ place }) => place);
  check("an approval that lasts knows what a dialog without a name asks", draft.key !== undefined && draft.key === sameDraft.key && draft.key !== account.key, asks.map(({ place }) => place));

  // --- Elements described and found again
  await visit("/library");
  const recorded = {};
  for (const [key, name, index] of [["publish", "Publish"], ["first", "Delete", 0], ["second", "Delete", 1], ["shipping", "Save", 1], ["framed", "Child"], ["client", "Remove", 0], ["member", "Kick", 0]]) {
    recorded[key] = await driver.targetFor(named(name, index));
  }
  check("a described button", JSON.stringify(recorded.publish) === JSON.stringify({ role: "button", name: "Publish", within: ["Rest"], frame: site }), recorded.publish);
  check("a repeated button has its row, braces escaped", recorded.first?.row === "Order 1 {{vip}}" && recorded.second?.row === "Order 12", recorded);
  check("two forms are told apart", recorded.shipping?.within[0] === "Shipping" && recorded.shipping.row === undefined, recorded.shipping);
  check("a frame of another site is described", recorded.framed?.frame.startsWith("http://b.test"), recorded.framed);
  check("only a row header stands for its row", recorded.client?.row === "Ann Smith" && recorded.client.column === "0" && recorded.member?.row === "Dan Lee 9 days ago", [recorded.client, recorded.member]);
  const places = [await inspect("Delete", 0), await inspect("Delete", 1), await inspect("Publish"), await inspect("Remove", 0)].map(({ place }) => place);
  check("an approval that lasts knows the row", places[0].text === 'in the row "Order 1 {{vip}}"' && places[0].key !== places[1].key && places[2].text === 'within "Rest"' && places[3].text.includes("Ann Smith"), places);
  found = await driver.rowCells(named("Delete", 1));
  check("the cells of a row have the names of their columns", JSON.stringify(found) === JSON.stringify([{ column: "Order", text: "Order 12", isUnique: true }]), found);
  found = await driver.readRegion(ref("\"Clients\""));
  check("a table is read by its ref, without what was typed in it", found.includes("Ann Smith") && !found.includes("typed") && !found.includes("Order"), found);
  check("a table is not clicked", /only be read/.test(await refusal(click("Clients"))) && (await log()).length === 0);
  const unnamed = page.split("\n").find((line) => line.endsWith('button ""'))?.match(/\[(e\d+)\]/)[1];
  check("twins, unnamed and secret names are not described", unnamed !== undefined && (await driver.targetFor(named("Twin"))) === null && (await driver.targetFor(unnamed)) === null && (await driver.targetFor(ref("Say "))) === null, page);
  await js("pub.focus()");
  check("the focused element is described", (await driver.targetFor(null))?.name === "Publish");
  check("a hidden password field asks nothing", !(await driver.hasPasswordField()));
  await js("pw.style.display='';0");
  check("a shown one does", await driver.hasPasswordField());
  await read();
  check("a password field is not described", (await driver.targetFor(ref("Token"))) === null);

  await driver.open(`${site}/library`);
  const refound = async (key, timeout = 3000) => {
    const { fill } = require("../../dist/shared/library.js");
    return driver.find(fill({ do: "click", target: recorded[key] }, {}).target, timeout);
  };
  const clickFound = async (key) => {
    const got = await refound(key);
    return typeof got === "string" ? got : refusal(driver.click(got.ref, (await driver.inspect(got.ref)).token));
  };
  for (const [key, event] of [["publish", "PUB"], ["first", "DEL1"], ["second", "DEL12"], ["shipping", "SHIP"]]) {
    message = await clickFound(key);
    events = (await log()).filter((entry) => /^[A-Z0-9]+$/.test(entry));
    check(`"${key}" is found after a reload and clicked`, message === null && events.join() === event, [message, events]);
  }
  message = await clickFound("framed");
  check("found in a frame of another site", message === null && (await driver.hasText("Clicked", 1000)), message);
  const region = await driver.find({ role: "region", name: "Sales", within: ["Rest"], frame: site }, 2000);
  found = await driver.readRegion(region.ref);
  check("a region is read, without what is hidden or secret", found === "Total 42\n\n•••" || found === "Total 42\n•••", found);
  const framed = await driver.find({ role: "region", name: "Framed", within: ["Rest"], frame: site }, 2000);
  found = await driver.readRegion(framed.ref);
  check("a frame in a region is said to be missing", found.startsWith("(a part") && found.includes("Before") && !found.includes("Total"), found);
  await driver.open(`${site}/library?renamed`);
  check("a renamed button is not found", (await refound("publish", 700)) === "none");
  await driver.open(`${site}/library?later`);
  message = await clickFound("client");
  check("a row header is found after a price changed", message === null && (await log()).includes("ANN"), message);
  check("a list item whose date changed is not found", (await refound("member", 700)) === "none");
  await driver.open(`${site}/library`);
  const first = await refound("first");
  const seen = await driver.inspect(first.ref);
  await js("document.querySelector('td').textContent='Order 3';0");
  message = await refusal(driver.click(first.ref, seen.token));
  check("a row that changed after the approval is not clicked", /changed/.test(message) && (await log()).length === 0, message);
  await driver.open(`${site}/library?gone`);
  check("a row that is gone is not taken for another", (await refound("first", 700)) === "none");
  await driver.open(`${site}/library?late`);
  check("a text that comes late, over two lines", (await driver.hasText("All done", 5000)) && !(await driver.hasText("not shown", 0)));
  await driver.open(`${site}/library?late`);
  check("a button that comes late", typeof (await refound("publish", 5000)) === "object");

  // --- Pages that waste time
  await visit("/frametab");
  check("a frame is not a control", /frame/.test(await refusal(click("Next"))));
  await driver.open(`${site}/many`);
  let start = Date.now();
  message = await refusal(driver.snapshot());
  check("too many fields", /too many/.test(message) && Date.now() - start < 8000, [message, Date.now() - start]);
  await visit("/worker");
  check("workers still run", (await js("document.title")) === "worker ran");
  await visit("/dialog");
  start = Date.now();
  message = await refusal(click("Ask"));
  check("a dialog is closed, not accepted", /dialog/.test(message) && (await js("window.said")) === false && Date.now() - start < 5000, [message, Date.now() - start]);
  await visit("/loop-dialogs");
  let late = 0;
  let last = Date.now();
  const beat = setInterval(() => {
    late = Math.max(late, Date.now() - last);
    last = Date.now();
  }, 50);
  start = Date.now();
  message = await refusal(click("Loop"));
  await visit("/two");
  clearInterval(beat);
  check("dialogs in a loop end the page, not the browser", /unknown/.test(message) && crashes === 1 && page.includes('"Two"') && late < 1000 && Date.now() - start < 8000, [message, crashes, page, late, Date.now() - start]);
  await click("Two");
  check("the tab still works", (await refusal(driver.readText())) === null);
  await visit("/leaving");
  await click("Stay");
  start = Date.now();
  message = await refusal(driver.open(`${site}/two`));
  check("a page that wants to keep its visitor is left", message === null && contents.getURL() === `${site}/two`, [message, contents.getURL(), Date.now() - start]);
  await driver.open(`${site}/hang`);
  await sleep(600);
  start = Date.now();
  await read();
  check("frames that hang do not hold the page", page.startsWith("(a part") && Date.now() - start < 8000, [page, Date.now() - start]);
  start = Date.now();
  const beside = await inspect("Ok");
  check("nothing is unique then, and nothing is clicked", !beside.element.unique && beside.pageText === null && /nothing was done/.test(await refusal(driver.click(ref("Ok"), beside.token))) && Date.now() - start < 20_000, Date.now() - start);

  server.close();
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
    console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
    finish(failures === 0 ? 0 : 1);
  });
