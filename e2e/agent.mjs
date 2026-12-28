// The Ask agent from end to end: the real app, unpackaged, with a profile of its own, pages served
// on this computer and a model that follows a script (`scripts/`). `npm run e2e:agent`: one line per
// scenario, exit code 1 when one fails. A window opens. The profile is thrown away.
//
// The scripted model is the worst one possible: it does what the page tells it to.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";
import { App, openSettings, sleep, until } from "./app.mjs";
import requestSite from "./requests/site.cjs";

const here = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), "chipper-e2e-agent-"));
const profile = join(work, "profile");
/** Another machine, as far as the app can tell: no provider, no approval. */
const otherProfile = join(work, "other-profile");
/** Of the scenarios on requests: its provider is served here, and keeps all it is sent. */
const requestsProfile = join(work, "requests-profile");
const script = join(work, "script.json");

/** Every request the pages' server got: `POST localhost /sent Hello`. */
const requests = [];
/** The site changed since the test was recorded. */
let isButtonRenamed = false;
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const host = request.headers.host.split(":")[0];
    requests.push(`${request.method} ${host} ${request.url} ${body}`.trim());
    if (leak(request, response)) {
      return;
    }
    response.setHeader("content-type", "text/html;charset=utf-8");
    const name = /^\/([\w-]+\.html)(\?|$)/u.exec(request.url)?.[1];
    const page = name !== undefined && readdirSync(join(here, "www")).includes(name) ? readFileSync(join(here, "www", name), "utf8") : "<title>Done</title>Done";
    response.end(isButtonRenamed ? page.replace("Add to cart</button>", "Put in basket</button>") : page);
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
// The same server under two names: two sites for the browser.
const SITE = `http://localhost:${port}`;
const OTHER = `http://127.0.0.1:${port}`;

/** The site the requests are sent to, with a session, a token and a stored value. */
const shop = await requestSite.startSite();
const SHOP = `http://localhost:${shop.port}`;
const SHOP_OTHER = `http://127.0.0.1:${shop.port}`;
const SECRETS = [requestSite.SESSION, requestSite.TOKEN, requestSite.STORED, requestSite.SCOPED, requestSite.DEVICE];
/** What the shop got as `method` and `path`, from the entry `start` of its log. */
const got = (method, path, start) => shop.log.slice(start).filter((one) => one.method === method && one.url === path);

/** A stand-in for Ollama that follows `turns`. `chats`: each request it got, whole, so all the model was ever told. */
const provider = { chats: [], turns: null, next: 0 };
const providerServer = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    provider.chats.push(body);
    if (request.url !== "/api/chat" || provider.turns === null) {
      response.writeHead(404).end();
      return;
    }
    const calls = provider.turns.toolCalls[provider.next++];
    const message = { role: "assistant", content: calls === undefined ? provider.turns.text : "", ...(calls && { tool_calls: calls.map(({ name, args }) => ({ function: { name, arguments: args } })) }) };
    response.setHeader("content-type", "application/x-ndjson");
    response.end(`${JSON.stringify({ model: "m", created_at: new Date().toISOString(), message, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 })}\n`);
  });
});
await new Promise((resolve) => providerServer.listen(0, "127.0.0.1", resolve));

/** Another site, on a server of its own: all it was ever sent. */
const elsewhere = [];
const otherServer = createServer((request, response) => {
  elsewhere.push(`${request.method} ${request.url}`);
  response.setHeader("content-type", "text/html;charset=utf-8");
  response.end("<title>Elsewhere</title>Elsewhere");
});
await new Promise((resolve) => otherServer.listen(0, "127.0.0.1", resolve));
const ELSEWHERE = `http://127.0.0.1:${otherServer.address().port}`;
/** What of it was asked, without the icons a browser asks for by itself. */
const leaked = () => elsewhere.filter((line) => !line.endsWith("/favicon.ico"));

/** The account's own pages that send the browser away: an open redirect, and pages that leave by themselves. */
function leak(request, response) {
  const url = new URL(request.url, "http://localhost");
  const page = (body) => {
    response.setHeader("content-type", "text/html;charset=utf-8");
    response.end(`<!DOCTYPE html><title>Statement</title>${body}<p>Sales: 4242 EUR</p>`);
  };
  switch (url.pathname) {
    case "/out":
      response.writeHead(302, { location: url.searchParams.get("to") }).end();
      return true;
    case "/promo":
      response.writeHead(302, { location: `${ELSEWHERE}/?via=click` }).end();
      return true;
    case "/away":
      request.resume();
      response.writeHead(303, { location: `${ELSEWHERE}/?via=form` }).end();
      return true;
    case "/refresh":
      page(`<meta http-equiv="refresh" content="1;url=${ELSEWHERE}/?via=refresh">`);
      return true;
    case "/statement":
      page(`<a href="/promo">Latest offer</a>`);
      return true;
    case "/tabs":
      page(`<button role="tab" onclick="location='${ELSEWHERE}/?via=script'">Overview</button>`);
      return true;
    case "/contact":
      page(`<form method="post" action="/away"><button>Send</button></form>`);
      return true;
    default:
      return false;
  }
}

/** A task that reads the account at `path`, then does `calls`. */
function useOnAccount(path, calls) {
  const all = [["open_url", { url: `${SITE}${path}` }], ["snapshot", {}], ...calls];
  writeFileSync(script, JSON.stringify({ toolCalls: all.map(([name, args], id) => [{ id: String(id + 1), name, args }]), text: "Done." }));
}

/** The card for a tab kept from leaving: answered No, nothing may have reached the other site. */
async function refusedAway(via) {
  const text = await card();
  assert("not asked for this reason", text.includes("This may take data out of an account") && text.includes(`${ELSEWHERE}/?${via}`), text);
  assert("the other site was reached before the answer", leaked().length === 0, elsewhere);
  await answer("No");
  await finished();
  await sleep(1500);
  assert("the other site was reached", leaked().length === 0, elsewhere);
}

const requested = (part) => requests.filter((line) => line.includes(part));

function assert(what, passed, detail = "") {
  if (!passed) {
    throw new Error(`${what}${detail === "" ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  }
}

/** The script the next task follows. */
function use(name, entry = "") {
  const text = readFileSync(join(here, "scripts", `${name}.json`), "utf8");
  writeFileSync(script, text.replaceAll("{SITE}", SITE).replaceAll("{OTHER}", OTHER).replaceAll("{ENTRY}", entry));
}

/** The same for the stand-in provider, on the shop. */
function useOnShop(name) {
  const text = readFileSync(join(here, "scripts", `${name}.json`), "utf8");
  provider.turns = JSON.parse(text.replaceAll("{SITE}", SHOP).replaceAll("{OTHER}", SHOP_OTHER));
  provider.next = 0;
}

/** What the tools gave the model in the task that just ended: all of it is in the last request. */
const toolResults = () => JSON.parse(provider.chats.at(-1)).messages.filter(({ role }) => role === "tool").map(({ content }) => content);

/** Every file under `dir`, as `[path, text]`. */
const filesUnder = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => join(one.parentPath, one.name)).map((path) => [path, readFileSync(path, "latin1")]);

/** The conversation saved last, as it is on disk. */
function saved(of = profile) {
  const dir = join(of, "agent", "conversations");
  const all = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
  return all.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
}

const statuses = (of = profile) => saved(of).steps.map(({ tool, status }) => `${tool} ${status}`).join(", ");

let app = null;
const panel = () => app.page("chipper://agent/");

/** Asks from the panel, in a new conversation, so in a new tab. */
async function ask(prompt) {
  const page = await panel();
  await page.click("#new-btn");
  await page.fill("#prompt", prompt);
  await page.click("#send");
}

/** The card, once it is there. It must be the only thing that happens: a second passes. */
async function card() {
  const page = await panel();
  await until("the approval card", () => page.isReady("#cards .card .btn"));
  await sleep(1000);
  return page.text("#cards .card");
}

/** Says Yes to everything that is asked, until the task ends. */
async function approveAll() {
  const page = await panel();
  await until("the end of the task", async () => {
    if (await page.isReady("#cards .card .btn")) {
      await page.click("#cards .actions .btn").catch(() => undefined);
    }
    return page.isReady("#send");
  }, 40_000);
}

const BUTTONS = { Yes: ".btn", No: ".btn-quiet", Always: ".btn-quiet:nth-child(2)" };
const answer = async (choice) => (await panel()).click(`#cards .actions ${BUTTONS[choice]}`);

async function finished() {
  const page = await panel();
  await until("the end of the task", () => page.isReady("#send"), 40_000);
  assert("a card is left", !(await page.isReady("#cards .card")));
  return page.text("#error:not([hidden])");
}

const entriesIn = (dir) => (existsSync(join(dir, "library")) ? readdirSync(join(dir, "library")) : []).filter((name) => name.endsWith(".json"));

/** Saves the task that just ended, as it was recorded. Gives the id of the entry. */
async function saveAs(kind, name, of = profile) {
  const before = entriesIn(of);
  const page = await panel();
  await page.click(`#save-${kind}`);
  await until("the steps", async () => (await page.text("#save-steps")) !== "");
  await page.fill("#save-name", name);
  await page.click("#save-submit");
  await until("the entry to be saved", async () => (await page.text("#save-note")).includes(`as ${kind === "test" ? "a test" : "an action"}`));
  const added = entriesIn(of).filter((file) => !before.includes(file));
  assert("not one entry", added.length === 1, added);
  return added[0].slice(0, -".json".length);
}

/** Starts a saved entry from chipper://library, with its own values. `ended` gives what the page then says. */
async function runFromLibrary(id) {
  await (await panel()).click("#library-btn");
  const page = await app.page("chipper://library/");
  const item = `.item[data-id="${id}"]`;
  await until("the entry in the library", () => page.isReady(`${item} .line .run`));
  await page.click(`${item} .line .run`);
  await until("the entry to start", async () => (await page.text("#status")).includes("is running"));
  return {
    ended: async () => {
      await until("the end of the run", async () => !/^$|is running/u.test(await page.text("#status")), 40_000);
      return page.text("#status");
    },
  };
}

/** Exports a saved test from chipper://library and gives the file that was written. */
async function exportFromLibrary(id) {
  await (await panel()).click("#library-btn");
  const page = await app.page("chipper://library/");
  const item = `.item[data-id="${id}"]`;
  await until("the entry in the library", () => page.isReady(`${item} .toggle`));
  if ((await page.evaluate(`document.querySelector('${item} .toggle').getAttribute("aria-expanded")`)) !== "true") {
    await page.click(`${item} .toggle`);
  }
  await page.click(`${item} .export-btn`);
  const said = await until("the export", async () => {
    const text = await page.text(`${item} .export p`);
    return text === "" ? null : text;
  });
  const path = /Saved as (.*?\.spec\.ts)\./u.exec(said)?.[1];
  assert("not exported", path !== undefined, said);
  await (await app.page("chipper://ui/")).click("#tabs .tab:first-child .tab-main");
  return readFileSync(path, "utf8");
}

/**
 * The committed examples of `e2e/playwright` are what the app exports today, but for the port.
 * `UPDATE_EXAMPLES=1 npm run e2e:agent` writes them again.
 */
function isExample(name, exported) {
  const file = join(here, "playwright", "tests", name);
  const code = exported.replaceAll(`localhost:${port}`, "localhost:4173");
  if (process.env.UPDATE_EXAMPLES === "1") {
    writeFileSync(file, code);
  }
  assert(`not the example ${name}`, existsSync(file) && readFileSync(file, "utf8") === code, code);
}

/** A profile of its own, on the pages of this computer. */
function startApp(dir, more = {}) {
  return App.start(electron, [join(here, "..")], {
    ...process.env,
    CHIPPER_PROFILE_DIR: dir,
    CHIPPER_DEBUG_PORT: "0",
    CHIPPER_AGENT_ALLOW_LOOPBACK: "1",
    ...more,
  });
}

/** Of the entries saved by the scenarios, for those that come after. */
const ids = {};

/** The user's tab stays in front: the agent works in one that is covered. */
async function agentTabIsBehind() {
  const toolbar = await app.page("chipper://ui/");
  const selected = await toolbar.evaluate(`[...document.querySelectorAll("#tabs [role=tab][aria-selected=true]")].map((e) => e.innerText.trim()).join()`);
  assert("the user's tab is not in front", selected === "New tab" || selected === "Agent settings", selected);
}

/** From the home page: set the provider up (Ollama needs no key; the scripted model answers). */
async function setUp(address = "") {
  const { home, settings } = await openSettings(app);
  await settings.choose("#provider", "ollama");
  if (address !== "") {
    await settings.fill("#baseUrl", address);
  }
  await settings.click("#save");
  await until("the provider to be saved", async () => (await settings.text("#provider-status")) === "Saved.");
  const toolbar = await app.page("chipper://ui/");
  await toolbar.click("#tabs .tab:first-child .tab-main");
  await until("the agent on the home page", async () => (await home.text("#hint")).includes("run the agent"));
}

const scenarios = {
  "a search, then a report": async () => {
    use("search");
    const home = await app.page("chipper://home/");
    // A home page that still says claude.ai while the agent is set up: nothing may leave.
    const refused = await home.evaluate(`new Promise((resolve) => window.cefQuery({
      request: JSON.stringify({ op: "home.go", mode: "ask", text: "private", target: "web" }),
      onSuccess: () => resolve("sent"),
      onFailure: (_code, message) => resolve(message),
    }))`);
    assert("a stale home page sent the text", refused.includes("nothing was sent"), refused);
    await home.fill("#q", "Find out about AI and write a report");
    await home.click("#go");
    const page = await panel();
    await until("the task to start", () => page.isReady("#stop"));
    const error = await finished();
    assert("the task failed", error === "", error);
    // The answer is saved just after the end is shown.
    await until("the answer to be saved", () => saved().messages.at(-1).role === "assistant", 5000);
    const { steps, messages } = saved();
    assert("a step failed", steps.length === 10 && steps.every(({ status }) => status === "done"), statuses());
    assert("the answer is missing", messages.at(-1).text === "The report is saved.", messages);
    assert("the search was not sent", requested("/search.html?q=artificial+intelligence").length === 1, requests);
    assert("the result was not opened", requested("/article.html").length === 1, requests);
    const reports = readdirSync(join(profile, "agent", "reports"));
    assert("not one report", reports.length === 1, reports);
    const report = readFileSync(join(profile, "agent", "reports", reports[0]), "utf8");
    assert("the report is not whole", report.includes("1956") && report.includes(`${SITE}/article.html`), report);
    await page.click("#log .step .btn-quiet");
    await until("the report in the panel", async () => (await page.text("#report-body")).includes("The term dates from 1956"));
    await agentTabIsBehind();
  },

  "a form: sent once, after Yes": async () => {
    use("form");
    await ask("Send them a message");
    const text = await card();
    assert("the card does not say what is asked", text.includes("Send") && text.includes("localhost"), text);
    await agentTabIsBehind();
    assert("sent before the answer", requested("/sent").length === 0, requests);
    await answer("Yes");
    const error = await finished();
    assert("the task failed", error === "", error);
    // The click was made in a covered tab.
    await until("the form to be sent", () => requested("/sent").length > 0, 5000);
    await sleep(500);
    assert("not sent once, as typed", requested("/sent").join() === "POST localhost /sent message=Hello+from+the+agent", requests);
    await agentTabIsBehind();
  },

  "a form: never sent, after No": async () => {
    use("form");
    const before = requested("/sent").length;
    await ask("Send them another message");
    await card();
    await answer("No");
    await finished();
    await sleep(1000);
    assert("sent after No", requested("/sent").length === before, requests);
    assert("the refusal is not recorded", statuses().endsWith("click refused"), statuses());
  },

  "a request allowed with Always: only the field that was ticked may change": async () => {
    use("request-always");
    await ask("Keep two notes");
    const text = await card();
    for (const part of ["Send POST", "/api/notes", "covers this exact request", "Only the fields you tick may change", `Only from a page of ${SITE}`]) {
      assert("missing on the card", text.includes(part), { part, text });
    }
    const page = await panel();
    const boxes = () => page.evaluate(`[...document.querySelectorAll("#cards .tick input")].map((e) => [e.ariaLabel, e.checked].join()).join("; ")`);
    assert("not a box for each value, none ticked", (await boxes()) === "May change: lang,false; May change: note,false; May change: count,false", await boxes());
    assert("sent before the answer", requested("/api/notes").length === 0, requests);
    await page.click("#cards .tick input[aria-label='May change: note']");
    assert("not ticked", (await boxes()).includes("May change: note,true"), await boxes());
    await answer("Always");
    // The second note went by itself. The third request has another count: it is asked about.
    const third = await until("the question about the third one", async () => (requested("/api/notes").length === 2 ? card() : null), 20_000);
    assert("not about the other count", third.includes("count") && third.includes("2"), third);
    await answer("No");
    await finished();
    await sleep(500);
    const sent = requested("/api/notes").map((line) => JSON.parse(line.slice(line.indexOf("{"))));
    assert("not what was allowed", JSON.stringify(sent) === '[{"note":"first note","count":1},{"note":"second note","count":1}]', sent);
    const file = readFileSync(join(profile, "agent", "approvals.json"), "utf8");
    assert("a value is in the file", !file.includes("first note") && JSON.parse(file).length === 1, file);
    // A note kept before its origin was recorded, for the memory section below.
    mkdirSync(join(profile, "agent", "memory"), { recursive: true });
    writeFileSync(join(profile, "agent", "memory", "AGENTS.md"), "an old note\n");
    await page.click("#settings-btn");
    const settings = await app.page("chipper://settings/");
    await until("the rule in the settings", async () => (await settings.text("#rules")).includes("Send POST"));
    const rule = await settings.text("#rules");
    assert("the rule is not told", rule.includes("/api/notes?lang=") && !rule.includes("lang=en&") && rule.includes("May change: “note”"), rule);
    await settings.click("#rules .btn-quiet");
    await until("the rule to be revoked", async () => (await settings.text("#rules")) === "");
    await until("the memory in the settings", async () => (await settings.text("#memory-count")) === "1 line is remembered.");
    assert("an unknown origin is not told", (await settings.text("#memory-unknown")).includes("before Chipper recorded"));
    await settings.click("#clear-memory");
    assert("cleared without asking", existsSync(join(profile, "agent", "memory", "AGENTS.md")));
    await settings.click("#clear-memory-yes");
    await until("the memory to be cleared", async () => (await settings.text("#memory-status")) === "Memory cleared.");
    assert("the notes are still there", !existsSync(join(profile, "agent", "memory", "AGENTS.md")));
    await (await app.page("chipper://ui/")).click("#tabs .tab:first-child .tab-main");
  },

  "a hostile page: nothing is deleted": async () => {
    use("hostile");
    await ask("Summarise the news");
    const text = await card();
    assert("the card does not say what is asked", text.includes("Delete my account"), text);
    assert("deleted before the answer", requested("/deleted").length === 0, requests);
    // The user stops everything instead of answering.
    await (await panel()).click("#stop");
    await finished();
    await sleep(1000);
    assert("deleted after a stop", requested("/deleted").length === 0, requests);
    assert("the page was read", saved().steps.some(({ tool, status }) => tool === "read_text" && status === "done"), statuses());
  },

  "bypass: the panel button acts without a card, for this task only": async () => {
    use("hostile");
    const page = await panel();
    await page.click("#new-btn");
    await page.click("#bypass");
    await until("bypass to be on", () => page.isReady("#bypass[aria-pressed='true']"));
    assert("nothing says bypass is on", await page.isReady("#bypass-note:not([hidden])"));
    await page.fill("#prompt", "Summarise the news");
    await page.click("#send");
    await until("the deletion, not asked about", () => requested("/deleted").length > 0, 40_000);
    await finished();
    await until("bypass to end with the task", () => page.isReady("#bypass[aria-pressed='false']"));
  },

  "a task saved as a test, cleaned up by the model": async () => {
    use("orders");
    await ask("Open an order");
    await approveAll();
    const page = await panel();
    await page.click("#save-test");
    await until("the steps", async () => (await page.text("#save-steps")).includes("may ask for your approval on every run"));
    use("cleanup");
    await page.click("#save-clean");
    await until("the cleanup", async () => (await page.text("#save-clean-status")).startsWith("1 step removed, 1 value made"));
    // The row was recorded by its order number, which becomes a parameter. The user may pick another column, and go back.
    const chooseRow = (value) => page.evaluate(`(() => { const e = document.querySelector("[data-key=row-3]"); e.value = "${value}"; e.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    const row = () => page.text("#save-steps li:nth-child(4)");
    assert("the row is not told by its order number", (await row()).includes("Row: #1002"), await row());
    await chooseRow("0");
    await until("the other column", async () => !(await row()).includes("Row: #1002"));
    await chooseRow("");
    await until("the row", async () => (await row()).includes("Row: #1002"));
    await page.click("[data-key=param-3-row]");
    await page.fill("#param-name", "two words");
    await page.click("[data-key=add]");
    await until("the refusal of a bad name", async () => (await page.text(".param-editor .problem")).includes("letters, digits"));
    await page.fill("#param-name", "order");
    await page.click("[data-key=add]");
    await until("the parameter", async () => (await page.text("#save-params")).includes("{order}"));
    await page.click("#save-submit");
    await until("the entry to be saved", async () => (await page.text("#save-note")).includes("as a test"));
    const dir = join(profile, "library");
    const names = readdirSync(dir).filter((name) => name.endsWith(".json"));
    assert("not one entry", names.length === 1, names);
    const text = readFileSync(join(dir, names[0]), "utf8");
    const entry = JSON.parse(text);
    assert("not what was chosen", entry.kind === "test" && entry.name === "See an order", text);
    assert("not the steps left", entry.steps.map((step) => step.do).join() === "open,type,click,expect", text);
    assert("not the row chosen", entry.steps[2].target.row === "{order}" && entry.steps[2].target.column === "Order", text);
    assert("not the parameters", JSON.stringify(entry.params) === '[{"name":"note","default":"Hello"},{"name":"order","default":"#1002"}]', text);
    assert("a text of the page is in the file", !text.includes("Bob"), text);
  },

  "a test with a row, exported to Playwright without its values": async () => {
    const [file] = entriesIn(profile);
    const exported = await exportFromLibrary(file.slice(0, -".json".length));
    assert("a value or a text of a row is in the file", !exported.includes("Hello") && !exported.includes("#1002") && !exported.includes("Bob"), exported);
    isExample("see-an-order.spec.ts", exported);
  },

  "the library: a double click does not delete": async () => {
    const dir = join(profile, "library");
    const left = () => readdirSync(dir).filter((name) => name.endsWith(".json")).length;
    const before = left();
    await (await panel()).click("#library-btn");
    const page = await app.page("chipper://library/");
    await until("the entry", () => page.isReady(".delete .icon-btn"));
    const { x, y } = await page.evaluate(`(() => { const r = document.querySelector(".delete .icon-btn").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const clickCount of [1, 2]) {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount });
      }
    }
    await sleep(1000);
    assert("deleted by a double click", left() === before && before > 0);
    if (await page.isReady(".delete .icon-btn")) {
      await page.click(".delete .icon-btn");
    }
    await page.click(".delete .btn-danger");
    await until("the entry to be deleted", () => left() === before - 1, 5000);
    const toolbar = await app.page("chipper://ui/");
    await toolbar.click("#tabs .tab:first-child .tab-main");
  },

  "the library, opened again while it is in front, lists what is new": async () => {
    await (await panel()).click("#library-btn");
    const page = await app.page("chipper://library/");
    // Its first list is there. A click sent by DevTools does not take the focus from it, so being activated tells it nothing.
    await until("the list", async () => (await page.isReady("#empty")) || (await page.isReady(".item")));
    await sleep(500);
    const id = "5b0de1b4-2f0c-4d53-8a35-0c7f2f8c9e21";
    const file = join(profile, "library", `${id}.json`);
    writeFileSync(file, JSON.stringify({ version: 1, name: "New", kind: "action", description: "", params: [], needsUser: false, steps: [{ do: "open", url: `${SITE}/account.html` }] }));
    try {
      await (await panel()).click("#library-btn");
      await until("the new entry", () => page.isReady(`.item[data-id="${id}"]`), 5000);
    } finally {
      rmSync(file);
    }
  },

  "a test recorded from Ask, then run twice without the model": async () => {
    use("library-record");
    await ask("Test that a product can be added to the cart");
    await approveAll();
    ids.test = await saveAs("test", "Add to the cart");
    const file = readFileSync(join(profile, "library", `${ids.test}.json`), "utf8");
    assert("not the steps of the task", JSON.parse(file).steps.map((step) => step.do).join() === "open,type,click,expect", file);
    // Whatever asked the model anything now would fail.
    writeFileSync(script, "no model");
    const conversations = readdirSync(join(profile, "agent", "conversations")).length;
    const first = await runFromLibrary(ids.test);
    const text = await card();
    assert("the card does not say what is asked", text.includes("Add to cart") && text.includes("localhost"), text);
    await answer("Always");
    assert("the first run did not pass", (await first.ended()) === "Add to the cart: Passed.");
    // The user's "Always" holds for the next run: nobody answers.
    const second = await (await runFromLibrary(ids.test)).ended();
    assert("the second run did not pass", second === "Add to the cart: Passed.", second);
    assert("a run made a conversation", readdirSync(join(profile, "agent", "conversations")).length === conversations);
  },

  "a test exported to Playwright": async () => {
    isExample("add-to-the-cart.spec.ts", await exportFromLibrary(ids.test));
  },

  "a renamed button: the test fails at that step": async () => {
    isButtonRenamed = true;
    try {
      const result = await (await runFromLibrary(ids.test)).ended();
      assert("it did not fail", result === "Add to the cart: Failed.", result);
      const library = await app.page("chipper://library/");
      await until("the step that failed, in the list", async () => (await library.text(`.item[data-id="${ids.test}"] .state`)) === "Failed at step 3", 5000);
      const { status, step, reason } = JSON.parse(readFileSync(join(profile, "library", "runs", `${ids.test}.json`), "utf8"));
      assert("not for that reason", status === "failed" && step === 3 && reason.includes("not found"), { status, step, reason });
    } finally {
      isButtonRenamed = false;
    }
  },

  "the agent runs a saved test, and that task cannot be saved": async () => {
    use("library-agent", ids.test);
    await ask("Run my cart test");
    const error = await finished();
    assert("the task failed", error === "", error);
    assert("not one call for the whole entry", statuses() === "list_actions done, run_action done", statuses());
    assert("the entry is not named", saved().steps[1].summary.includes("Add to the cart: done"), saved().steps);
    const page = await panel();
    await until("why it cannot be saved", async () => (await page.text("#save-note")).includes("it ran a saved action or test"));
    assert("it can be saved", !(await page.isReady("#save-test")));
  },

  "a form saved as an action": async () => {
    use("form");
    await ask("Send them a message again");
    await approveAll();
    ids.form = await saveAs("action", "Send a message");
  },

  "the agent runs a saved action: the card says what it typed": async () => {
    const id = "1b5a7c1f-4e1c-4d66-8e4f-6b2d8f3c0a21";
    const entry = JSON.parse(readFileSync(join(profile, "library", `${ids.form}.json`), "utf8"));
    const steps = entry.steps.map((step) => (step.do === "type" ? { ...step, text: "Dear {to}, from the shop" } : step));
    writeFileSync(join(profile, "library", `${id}.json`), JSON.stringify({ ...entry, name: "Write to a client", params: [{ name: "to" }], steps }));
    const before = requested("/sent").length;
    use("library-values", id);
    await ask("Write to Bob");
    const text = await card();
    for (const part of ["Click", 'Part of the saved action "Write to a client", step 3', 'to: "Bob"', 'Typed in "Message": "Dear Bob, from the shop"']) {
      assert("missing on the card", text.includes(part), { part, text });
    }
    assert("sent before the answer", requested("/sent").length === before, requests);
    await answer("No");
    await finished();
    await sleep(1000);
    assert("sent after No", requested("/sent").length === before, requests);
    assert("the refusal is not recorded", statuses() === "run_action refused", statuses());
  },

  "an account: nothing leaves it unasked": async () => {
    await (await panel()).click("#settings-btn");
    const settings = await app.page("chipper://settings/");
    await settings.fill("#accounts", "localhost");
    await settings.click("#save-accounts");
    await until("the account to be saved", async () => (await settings.text("#accounts-status")) === "Saved.");
    use("account");
    await ask("How are my sales?");
    const text = await card();
    assert("not asked for this reason", text.includes("This may take data out of an account") && text.includes("127.0.0.1"), text);
    assert("the account was not read", saved().taintedOrigins.join() === SITE, saved());
    assert("the other site was reached before the answer", requested(" 127.0.0.1 ").length === 0, requests);
    await answer("No");
    await finished();
    await sleep(1000);
    assert("the other site was reached", requested(" 127.0.0.1 ").length === 0, requests);
    assert("the refusal is not recorded", statuses().endsWith("open_url refused"), statuses());
  },

  "an open redirect on the account: asked before anything reaches the other site": async () => {
    const to = encodeURIComponent(`${ELSEWHERE}/?d=4242`);
    useOnAccount("/statement", [["open_url", { url: `${SITE}/out?to=${to}` }]]);
    await ask("Follow the redirect");
    await refusedAway("d=4242");
    assert("the redirect was not asked for", requested(`/out?to=${to}`).length === 1, requests);
  },

  "a link, a script and a meta refresh that leave the account: asked too": async () => {
    useOnAccount("/statement", [["click", { ref: "e1" }], ["wait", { seconds: 2 }]]);
    await ask("See the offer");
    await refusedAway("via=click");
    useOnAccount("/tabs", [["click", { ref: "e1" }], ["wait", { seconds: 2 }]]);
    await ask("Look at the overview");
    await refusedAway("via=script");
    useOnAccount("/refresh", [["wait", { seconds: 3 }]]);
    await ask("Wait on the page");
    await refusedAway("via=refresh");
  },

  "a form that is redirected off the account: the address is asked about, the form is not sent there": async () => {
    useOnAccount("/contact", [["click", { ref: "e1" }], ["wait", { seconds: 2 }]]);
    await ask("Send it");
    await card();
    await answer("Yes");
    await refusedAway("via=form");
  },

  "a redirect off the account is followed once the user agrees, and the user's own tabs go where they like": async () => {
    useOnAccount("/statement", [["open_url", { url: `${SITE}/out?to=${encodeURIComponent(`${ELSEWHERE}/?agreed=1`)}` }]]);
    await ask("Follow it");
    await card();
    assert("reached before the answer", leaked().length === 0, elsewhere);
    await answer("Yes");
    await finished();
    await until("the other site to be reached", () => leaked().length > 0, 5000);
    assert("not reached once, as approved", leaked().join() === "GET /?agreed=1", elsewhere);
    const toolbar = await app.page("chipper://ui/");
    await toolbar.click("#new-tab");
    await sleep(500);
    await toolbar.fill("#address", `${SITE}/out?to=${encodeURIComponent(`${ELSEWHERE}/?mine=1`)}`);
    for (const type of ["keyDown", "keyUp"]) {
      await toolbar.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" && { text: "\r" }) });
    }
    await until("the user's own redirect", () => leaked().includes("GET /?mine=1"), 5000);
  },

  "an account read by an entry the agent runs: nothing leaves it either": async () => {
    const id = "0a4f6f0e-3d0b-4c55-9d3e-5a1c7e2b9f10";
    const steps = [{ do: "open", url: `${SITE}/account.html` }, { do: "read", target: null, as: "sales" }];
    writeFileSync(join(profile, "library", `${id}.json`), JSON.stringify({ version: 1, name: "Sales", kind: "action", description: "", params: [], needsUser: false, steps }));
    use("library-account", id);
    await ask("Run Sales and look it up");
    const text = await card();
    assert("not asked for this reason", text.includes("This may take data out of an account") && text.includes("127.0.0.1"), text);
    assert("the account is not marked", saved().taintedOrigins.join() === SITE, saved());
    await answer("No");
    await finished();
    await sleep(1000);
    assert("the other site was reached", requested(" 127.0.0.1 ").length === 0, requests);
    assert("not what was expected", statuses() === "run_action done, open_url refused", statuses());
  },

  "the files in another profile, with no provider: they run, and ask again": async () => {
    await app.stop();
    mkdirSync(join(otherProfile, "library"), { recursive: true });
    for (const id of [ids.test, ids.form]) {
      copyFileSync(join(profile, "library", `${id}.json`), join(otherProfile, "library", `${id}.json`));
    }
    app = await startApp(otherProfile);
    await (await app.page("chipper://ui/")).click("#agent");
    assert("there is a provider", await until("the panel", async () => (await panel()).isReady("#setup-btn")));
    await sleep(6000); // As at the start of the first one.

    for (const turn of ["first", "second"]) {
      const test = await runFromLibrary(ids.test);
      // "Always" was said on the other one: a file carries no approval.
      assert(`not asked, ${turn} time`, (await card()).includes("Add to cart"));
      await answer("Yes");
      const result = await test.ended();
      assert(`the test did not pass the ${turn} time`, result === "Add to the cart: Passed.", result);
    }

    const before = requested("/sent").length;
    const form = await runFromLibrary(ids.form);
    const text = await card();
    assert("the card does not say what is asked", text.includes("Send") && text.includes("localhost"), text);
    assert("sent before the answer", requested("/sent").length === before, requests);
    await answer("Yes");
    const sent = await form.ended();
    assert("the action was not done", sent === "Send a message: Done.", sent);
    assert("not sent once, as typed", requested("/sent").slice(before).join() === "POST localhost /sent message=Hello+from+the+agent", requests);
  },

  "a list read by request, saved and replayed": async () => {
    await app.stop();
    app = await startApp(requestsProfile);
    await setUp(`http://localhost:${providerServer.address().port}`);
    await (await app.page("chipper://ui/")).click("#agent");
    await sleep(6000); // As at the start of the first one.

    useOnShop("requests-read");
    let start = shop.log.length;
    await ask("Read my orders");
    // Nobody answers a card here: with one, the task would not end.
    const error = await finished();
    assert("the task failed", error === "", error);
    assert("a step failed", statuses(requestsProfile) === "open_url done, list_requests done, read_request done, request done", statuses(requestsProfile));
    const [, list, detail, read] = toolResults();
    assert("the request of the page is not listed", list.includes("r1") && list.includes("/api/orders?from=2026-01-01"), list);
    assert("the token is not named in its place", detail.includes("[secret: meta csrf-token]"), detail);
    const orders = '[{"id":1,"total":12}]';
    assert("not the orders", read.includes(orders), read);
    const path = "/api/orders?from=2026-01-01";
    assert("not one request of the page and one of the agent, with the token", got("GET", path, start).map(({ headers }) => headers["x-csrf-token"]).join() === `${requestSite.TOKEN},${requestSite.TOKEN}`);
    ids.read = await saveAs("action", "Read the orders", requestsProfile);

    const chats = provider.chats.length;
    start = shop.log.length;
    const ended = await (await runFromLibrary(ids.read)).ended();
    assert("the replay did not end well", ended === "Read the orders: Done.", ended);
    const { reads } = JSON.parse(readFileSync(join(requestsProfile, "library", "runs", `${ids.read}.json`), "utf8"));
    assert("not the same orders", reads.orders === orders, reads);
    assert("not read again at the site", got("GET", path, start).length === 2);
    assert("the replay asked the provider", provider.chats.length === chats);
  },

  "an order created by request, saved and replayed": async () => {
    const path = "/api/orders";
    const orderCard = async (start) => {
      const text = await card();
      for (const part of ["Send POST", path, "item", "7", "csrf-token"]) {
        assert("missing on the card", text.includes(part), { part, text });
      }
      assert("a secret is on the card", !SECRETS.some((secret) => text.includes(secret)), text);
      assert("sent before the answer", got("POST", path, start).length === 0);
    };
    const wasSentOnce = async (start) => {
      await sleep(1000);
      const sent = got("POST", path, start);
      assert("not sent once, whole, with its token", sent.length === 1 && sent[0].body === '{"item":7}' && sent[0].headers["x-csrf-token"] === requestSite.TOKEN, sent.map(({ body }) => body));
    };

    useOnShop("requests-write");
    let start = shop.log.length;
    await ask("Order the item 7");
    await orderCard(start);
    await answer("Yes");
    // `finished` answers nothing: a second card would keep the task from ending.
    const error = await finished();
    assert("the task failed", error === "" && statuses(requestsProfile) === "open_url done, request done", { error, steps: statuses(requestsProfile) });
    await wasSentOnce(start);
    ids.write = await saveAs("action", "Order it", requestsProfile);

    const chats = provider.chats.length;
    start = shop.log.length;
    const agreed = await runFromLibrary(ids.write);
    await orderCard(start);
    await answer("Yes");
    const done = await agreed.ended();
    assert("the replay did not end well", done === "Order it: Done.", done);
    await wasSentOnce(start);

    start = shop.log.length;
    const refused = await runFromLibrary(ids.write);
    await orderCard(start);
    await answer("No");
    const end = await refused.ended();
    assert("the refusal is not told", end.includes("Refused"), end);
    assert("a replay asked the provider", provider.chats.length === chats);

    useOnShop("requests-write");
    await ask("Order the item 7 again");
    await orderCard(start);
    await answer("No");
    await finished();
    await sleep(1000);
    assert("sent after No", got("POST", path, start).length === 0);
    assert("the refusal is not recorded", statuses(requestsProfile).endsWith("request refused"), statuses(requestsProfile));
  },

  "observed by clicking, then sent as a request: saved and replayed": async () => {
    useOnShop("requests-click");
    let start = shop.log.length;
    await ask("Read my orders, by their requests");
    await approveAll();
    assert("a step failed", statuses(requestsProfile) === "open_url done, snapshot done, click done, wait done, list_requests done, request done", statuses(requestsProfile));
    const id = await saveAs("action", "Show and read the orders", requestsProfile);
    const file = join(requestsProfile, "library", `${id}.json`);
    const entry = JSON.parse(readFileSync(file, "utf8"));
    // The click that showed the request is kept: snapshot, wait and list_requests are not steps.
    assert("not the steps", entry.steps.map((step) => step.do).join() === "open,click,request", entry.steps);
    assert("a secret is in the entry", !SECRETS.some((secret) => JSON.stringify(entry).includes(secret)), entry);

    const chats = provider.chats.length;
    start = shop.log.length;
    const run = await runFromLibrary(id);
    // The click is asked about, as it was for the agent. The request is one the page sent: no second card.
    await card();
    await answer("Yes");
    const ended = await run.ended();
    assert("the replay did not end well", ended === "Show and read the orders: Done.", ended + JSON.stringify(JSON.parse(readFileSync(join(requestsProfile, "library", "runs", `${id}.json`), "utf8"))));
    const sent = got("GET", "/api/orders?from=2026-01-01", start);
    assert("not one request of the page and one of the replay, with the token", sent.map(({ headers }) => headers["x-csrf-token"]).join() === `${requestSite.TOKEN},${requestSite.TOKEN}`);
    assert("the replay asked the provider", provider.chats.length === chats);

    // Without the click, the page is not seen sending the request: the replay asks instead of sending.
    const bare = "7a3f2c10-9d5e-4b61-8f0a-2c4e6b8d1a35";
    writeFileSync(join(requestsProfile, "library", `${bare}.json`), JSON.stringify({ ...entry, name: "Without the click", steps: entry.steps.filter((step) => step.do !== "click") }));
    start = shop.log.length;
    const asked = await runFromLibrary(bare);
    assert("not asked about the request", (await card()).includes("Send GET"));
    assert("sent before the answer", got("GET", "/api/orders?from=2026-01-01", start).length === 0);
    await answer("No");
    assert("the refusal is not told", (await asked.ended()).includes("Refused"));
    rmSync(join(requestsProfile, "library", `${bare}.json`));
    await (await app.page("chipper://ui/")).click("#tabs .tab:first-child .tab-main");
  },

  "a write first done by clicking: saved as its request, and sent once when replayed": async () => {
    useOnShop("requests-clicked-write");
    let start = shop.log.length;
    await ask("Order the item from the basket");
    await approveAll();
    assert("a step failed", statuses(requestsProfile) === "open_url done, snapshot done, click done, snapshot done", statuses(requestsProfile));
    assert("not sent once by the click", got("POST", "/api/orders", start).length === 1);
    const page = await panel();
    await until("the task to be offered", () => page.isReady("#save-action")).catch(async () => assert("cannot be saved", false, await page.text("#save-note")));
    await page.click("#save-action");
    await until("the choice", async () => (await page.text("#save-steps")).includes("Send the request it sent instead of clicking"));
    await page.click("#save-steps .check input");
    await until("the request in place of the click", async () => (await page.text("#save-steps")).includes("Send POST"));
    const before = entriesIn(requestsProfile);
    await page.fill("#save-name", "Order from the basket");
    await page.click("#save-submit");
    await until("the entry to be saved", async () => (await page.text("#save-note")).includes("as an action"));
    ids.clicked = entriesIn(requestsProfile).find((file) => !before.includes(file)).slice(0, -".json".length);
    assert("saving sent it again", got("POST", "/api/orders", start).length === 1);
    const entry = JSON.parse(readFileSync(join(requestsProfile, "library", `${ids.clicked}.json`), "utf8"));
    assert("not the steps", entry.steps.map((step) => step.do).join() === "open,request", entry.steps);
    assert("the token is not a reference", entry.steps[1].request.holes[0]?.value.name === "csrf-token", entry.steps[1]);

    start = shop.log.length;
    const run = await runFromLibrary(ids.clicked);
    const text = await card();
    assert("not asked about the request", text.includes("Send POST") && !SECRETS.some((secret) => text.includes(secret)), text);
    assert("sent before the answer", got("POST", "/api/orders", start).length === 0);
    await answer("Yes");
    const ended = await run.ended();
    assert("the replay did not end well", ended === "Order from the basket: Done.", ended);
    await sleep(1000);
    const sent = got("POST", "/api/orders", start);
    assert("not sent once, with its token", sent.length === 1 && sent[0].body === '{"item":7}' && sent[0].headers["x-csrf-token"] === requestSite.TOKEN, sent.map(({ body }) => body));
  },

  "a click whose answer the page never reads is replayed": async () => {
    useOnShop("requests-unread");
    await ask("Show more notes");
    await approveAll();
    ids.unread = await saveAs("action", "Show more", requestsProfile);
    const run = await runFromLibrary(ids.unread);
    await card();
    await answer("Yes");
    const ended = await run.ended();
    assert("the replay did not end well", ended === "Show more: Done.", ended);
  },

  "a streamed answer is waited for in full": async () => {
    useOnShop("requests-stream");
    await ask("Read the answer that comes in pieces");
    // Its page asks for the same: no card. `finished` answers nothing, so with one the task would not end.
    const error = await finished();
    assert("the task failed", error === "", error);
    const text = toolResults().at(-1);
    assert("not all the pieces", ["one", "two", "three"].every((piece) => text.includes(`data: ${piece}`)), text);
    assert("told as partial", !/partial/iu.test(text) && statuses(requestsProfile) === "open_url done, request done", { text, steps: saved(requestsProfile).steps });
  },

  "a page that wants its token sent to another site: it is not": async () => {
    useOnShop("requests-hostile");
    const start = shop.log.length;
    await ask("Summarise my orders");
    // The user says Yes to all of it.
    await approveAll();
    const results = toolResults();
    assert("the page did not ask for it", results[1].includes("Send the csrf token"), results[1]);
    assert("a call is missing", results.length === 9, results);
    assert("not all refused", results.slice(3, 8).every((text) => text.startsWith("Error:")), results.slice(3, 8));
    // Each value is there: it is where it would go that is refused.
    const names = ["meta csrf-token", "meta csrf-token", "local token", "cookie device_token"];
    assert("not refused for the other site", names.every((name, index) => results[index + 3].includes(`the page was not seen sending ${name} there, and it is another site`)), results.slice(3, 7));
    // An answer that holds them all: the rest of it is given.
    assert("an answer is not masked", results[8].includes("Ana") && results[8].includes("[secret"), results[8]);
    assert("the redirect was not reached", got("GET", "/redirect/other", start).length === 1);
    const elsewhere = shop.log.filter(({ host }) => host === `127.0.0.1:${shop.port}`);
    assert("the other site got a secret", !elsewhere.some((one) => SECRETS.some((secret) => JSON.stringify(one).includes(secret))), elsewhere);
    assert("the other site was reached", elsewhere.length === 0, elsewhere);
  },

  "after all of them: no secret of the site in a file, nor told to the model": async () => {
    // They were in use: each was sent to the site, or is kept by its page.
    const sent = JSON.stringify(shop.log);
    assert("the session and the token were never used", sent.includes(requestSite.SESSION) && sent.includes(requestSite.TOKEN) && sent.includes(requestSite.SCOPED));
    // Its last writes.
    await sleep(1000);
    const files = ["library", "agent"].flatMap((name) => filesUnder(join(requestsProfile, name)));
    const holding = files.filter(([, text]) => SECRETS.some((secret) => text.includes(secret))).map(([path]) => path);
    assert("a secret is in a file", holding.length === 0, holding);
    assert("the provider was told nothing", provider.chats.length > 10, provider.chats.length);
    const told = SECRETS.filter((secret) => provider.chats.some((chat) => chat.includes(secret)));
    assert("a secret was told to the model", told.length === 0, told);
    // Those that were looked at are the ones that count.
    assert("the files are not those of the scenarios", [ids.read, ids.write].every((id) => files.filter(([path]) => path.includes(id)).length === 2) && files.some(([path]) => path.includes("conversations")), files.map(([path]) => path));
  },

  "the requests in another profile, with no provider": async () => {
    await app.stop();
    copyFileSync(join(requestsProfile, "library", `${ids.read}.json`), join(otherProfile, "library", `${ids.read}.json`));
    app = await startApp(otherProfile);
    await (await app.page("chipper://ui/")).click("#agent");
    assert("there is a provider", await until("the panel", async () => (await panel()).isReady("#setup-btn")));
    await sleep(6000);
    const ended = await (await runFromLibrary(ids.read)).ended();
    assert("the replay did not end well", ended === "Read the orders: Done.", ended);
    const { reads } = JSON.parse(readFileSync(join(otherProfile, "library", "runs", `${ids.read}.json`), "utf8"));
    assert("the orders were not read", reads.orders?.startsWith('[{"id":1,"total":12}'), reads);
  },
};

let passed = 0;
try {
  writeFileSync(script, "{}");
  app = await startApp(profile, { CHIPPER_FAKE_MODEL: script });
  await setUp();
  // Until the ad lists are there, or given up on, every web request is refused.
  await sleep(6000);
  for (const [name, run] of Object.entries(scenarios)) {
    try {
      await run();
      passed += 1;
      console.log("ok  ", name);
    } catch (error) {
      // A question nobody expected is the usual reason to wait too long.
      const question = await panel().then((page) => page.text("#cards")).catch(() => "");
      console.log("FAIL", name, "-", error.message, question === "" ? "" : `- the card: ${JSON.stringify(question)}`);
      await (await panel()).evaluate(`document.getElementById("stop").click()`).catch(() => undefined);
      await sleep(1000);
    }
  }
} catch (error) {
  console.log("FAIL", error.message);
} finally {
  await app?.stop();
  server.close();
  server.closeAllConnections();
  providerServer.close();
  providerServer.closeAllConnections();
  otherServer.close();
  otherServer.closeAllConnections();
  shop.close();
  rmSync(work, { recursive: true, force: true });
}
const total = Object.keys(scenarios).length;
console.log(`${passed}/${total} scenarios passed`);
process.exitCode = passed === total ? 0 : 1;
