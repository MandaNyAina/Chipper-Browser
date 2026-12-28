// The list under the address bar, in the real app: what it suggests, keyboard and mouse, that it
// is drawn over the page, and that history forgotten is gone from it. A local server only.

import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { App, sleep, until } from "./app.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const electron = createRequire(import.meta.url)("electron");

const requests = [];
const server = createServer((request, response) => {
  requests.push(request.url);
  response.setHeader("content-type", "text/html;charset=utf-8");
  const title = request.url === "/garden" ? "&lt;img src=x onerror=alert(1)&gt; Garden" : request.url === "/gazette" ? "Gazette" : "Page";
  response.end(`<!DOCTYPE html><title>${title}</title><body>${request.url}`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const SITE = `http://127.0.0.1:${server.address().port}`;

const profile = mkdtempSync(join(tmpdir(), "chipper-suggest-"));
const state = join(profile, "top-view.json");
writeFileSync(join(profile, "bookmarks.json"), JSON.stringify([{ title: "Gardening manual", url: `${SITE}/manual` }]));

const app = await App.start(electron, [join(here, "suggest", "main.cjs")], {
  ...process.env,
  CHIPPER_PROFILE_DIR: profile,
  CHIPPER_DEBUG_PORT: "0",
  CHIPPER_SUGGEST_STATE: state,
});

const topView = () => {
  try {
    return JSON.parse(readFileSync(state, "utf8"));
  } catch {
    return {};
  }
};
const listShown = () => topView().url === "chipper://suggest/" && topView().visible;

try {
  const toolbar = await app.page("chipper://ui/");
  await until("the toolbar", () => toolbar.isReady("#address"));
  await sleep(500);
  const address = () => toolbar.evaluate(`document.getElementById("address").value`);
  const key = async (name, code, text) => {
    for (const type of ["keyDown", "keyUp"]) {
      await toolbar.send("Input.dispatchKeyEvent", { type, key: name, code: name, windowsVirtualKeyCode: code, ...(type === "keyDown" && text !== undefined && { text }) });
    }
  };
  const enter = () => key("Enter", 13, "\r");
  const type = async (text) => {
    await toolbar.evaluate(`(() => { const e = document.getElementById("address"); e.blur(); e.focus(); e.select(); })()`);
    await toolbar.send("Input.insertText", { text });
  };
  const visit = async (path) => {
    // Refused while the ad blocker is still loading: asked again until the server has it.
    await until(`the page ${path}`, async () => {
      await type(`${SITE}${path}`);
      await enter();
      await sleep(500);
      return requests.includes(path);
    }, 60_000);
    await sleep(500);
  };
  const rows = async () => {
    const list = await app.page("chipper://suggest/");
    return list.evaluate(`[...document.querySelectorAll("#list .row")].map((row) => ({ title: row.querySelector(".title").textContent, url: row.querySelector(".url").textContent, selected: row.getAttribute("aria-selected") === "true" }))`);
  };
  const shownRows = async (count) => {
    await until("the list", () => listShown());
    return until(`${count} rows`, async () => {
      const found = await rows();
      return found.length === count && found;
    });
  };
  const hidden = () => until("the list to go", () => !listShown());

  // The list view is made now, from the bookmark: its first page must not take the keyboard.
  await toolbar.click("#address");
  await toolbar.send("Input.insertText", { text: "manu" });
  await shownRows(1);
  await sleep(800);
  assert.equal(await toolbar.evaluate(`document.hasFocus() && document.activeElement.id`), "address", "the field lost the keyboard");
  assert.equal(await address(), "manu", "something was filled in for the user");
  assert.ok(!topView().focused.includes("chipper://suggest/"), JSON.stringify(topView().focused));
  console.log("ok   the first list leaves the keyboard and the text to the user");

  await visit("/garden");
  await visit("/gazette");
  await visit("/other");

  // Typed: history and a bookmark never visited, over the page, the title as text.
  const before = requests.length;
  await type("gar");
  let found = await shownRows(2);
  assert.deepEqual(found.map(({ url }) => url).sort(), [`${SITE}/garden`, `${SITE}/manual`].map((url) => url.slice("http://".length)).sort());
  assert.ok(found.some(({ title }) => title === "<img src=x onerror=alert(1)> Garden"), JSON.stringify(found));
  const list = await app.page("chipper://suggest/");
  assert.equal(await list.evaluate(`document.querySelectorAll("#list img").length`), 0);
  const bounds = topView().bounds;
  assert.ok(bounds.y > 30 && bounds.height === 2 * 6 + 2 * 48 && bounds.width >= 320, JSON.stringify(bounds));
  assert.equal(requests.length, before, "typing sent something");
  console.log("ok   history and bookmarks are suggested over the page, as text");

  // Keyboard: down and up walk the rows, Escape brings back what was typed, Enter opens the row.
  await key("ArrowDown", 40);
  const first = await address();
  assert.ok(first.startsWith(SITE), first);
  await until("the first row to be highlighted", async () => (await rows())[0]?.selected);
  await key("ArrowDown", 40);
  assert.notEqual(await address(), first);
  await key("ArrowUp", 38);
  assert.equal(await address(), first);
  await key("Escape", 27);
  await hidden();
  assert.equal(await address(), "gar");
  assert.equal(await toolbar.evaluate(`document.activeElement.id`), "address");
  await type("gazet");
  await shownRows(1);
  await key("ArrowDown", 40);
  await enter();
  await until("the row to be opened", () => app.addresses().then((all) => all.includes(`${SITE}/gazette`)));
  await hidden();
  console.log("ok   keyboard: up, down, Escape, Enter");

  // Mouse: a press on a row opens it.
  await sleep(500);
  await type("manual");
  await shownRows(1);
  await (await app.page("chipper://suggest/")).click("#list .row");
  await until("the bookmark to be opened", () => app.addresses().then((all) => all.includes(`${SITE}/manual`)));
  await hidden();
  console.log("ok   mouse: a press on a row opens it");

  // Forgotten history is gone from the list; the bookmark stays.
  await type("gazet");
  await shownRows(1);
  await toolbar.evaluate(`window.cefQuery({ request: JSON.stringify({ op: "history.open" }), onSuccess() {}, onFailure() {} })`);
  const history = await app.page("chipper://history/");
  await hidden();
  await until("the history page", () => history.evaluate(`typeof window.cefQuery === "function"`));
  await history.evaluate(`new Promise((onSuccess, onFailure) => window.cefQuery({ request: JSON.stringify({ op: "history.clear" }), onSuccess, onFailure }))`);
  await type("gazet");
  await sleep(1000);
  assert.ok(!listShown(), "a forgotten page is still suggested");
  await type("manual");
  await shownRows(1);
  console.log("ok   history cleared is gone from the suggestions");
} catch (error) {
  console.log("FAIL", error.message);
  process.exitCode = 1;
} finally {
  await app.stop();
  server.close();
  server.closeAllConnections();
  rmSync(profile, { recursive: true, force: true });
}
