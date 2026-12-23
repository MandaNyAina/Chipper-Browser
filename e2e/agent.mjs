// The Ask agent from end to end: the real app, unpackaged, with a profile of its own, pages served
// on this computer and a model that follows a script (`scripts/`). `npm run e2e:agent`: one line per
// scenario, exit code 1 when one fails. A window opens. The profile is thrown away.
//
// The scripted model is the worst one possible: it does what the page tells it to.

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import electron from "electron";
import { App, openSettings, sleep, until } from "./app.mjs";

const here = import.meta.dirname;
const work = mkdtempSync(join(tmpdir(), "chipper-e2e-agent-"));
const profile = join(work, "profile");
const script = join(work, "script.json");

/** Every request the pages' server got: `POST localhost /sent Hello`. */
const requests = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    const host = request.headers.host.split(":")[0];
    requests.push(`${request.method} ${host} ${request.url} ${body}`.trim());
    response.setHeader("content-type", "text/html;charset=utf-8");
    const name = /^\/(\w+\.html)(\?|$)/u.exec(request.url)?.[1];
    response.end(name !== undefined && readdirSync(join(here, "www")).includes(name) ? readFileSync(join(here, "www", name)) : "<title>Done</title>Done");
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
// The same server under two names: two sites for the browser.
const SITE = `http://localhost:${port}`;
const OTHER = `http://127.0.0.1:${port}`;

const requested = (part) => requests.filter((line) => line.includes(part));

function assert(what, passed, detail = "") {
  if (!passed) {
    throw new Error(`${what}${detail === "" ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  }
}

/** The script the next task follows. */
function use(name) {
  const text = readFileSync(join(here, "scripts", `${name}.json`), "utf8");
  writeFileSync(script, text.replaceAll("{SITE}", SITE).replaceAll("{OTHER}", OTHER));
}

/** The conversation saved last, as it is on disk. */
function saved() {
  const dir = join(profile, "agent", "conversations");
  const all = readdirSync(dir).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")));
  return all.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
}

const statuses = () => saved().steps.map(({ tool, status }) => `${tool} ${status}`).join(", ");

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

const answer = async (choice) => (await panel()).click(`#cards .actions .btn${choice === "Yes" ? "" : "-quiet"}`);

async function finished() {
  const page = await panel();
  await until("the end of the task", () => page.isReady("#send"), 40_000);
  assert("a card is left", !(await page.isReady("#cards .card")));
  return page.text("#error:not([hidden])");
}

/** The user's tab stays in front: the agent works in one that is covered. */
async function agentTabIsBehind() {
  const toolbar = await app.page("chipper://ui/");
  const selected = await toolbar.evaluate(`[...document.querySelectorAll("#tabs [role=tab][aria-selected=true]")].map((e) => e.innerText.trim()).join()`);
  assert("the user's tab is not in front", selected === "New tab" || selected === "Agent settings", selected);
}

/** From the home page: set the provider up (Ollama needs no key; the scripted model answers). */
async function setUp() {
  const { home, settings } = await openSettings(app);
  await settings.choose("#provider", "ollama");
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
    // The row by its order number, which becomes a parameter.
    await page.evaluate(`(() => { const e = document.querySelector("[data-key=row-3]"); e.value = "0"; e.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    await until("the row", async () => (await page.text("#save-steps li:nth-child(4)")).includes("Row: #1002"));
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
};

let passed = 0;
try {
  writeFileSync(script, "{}");
  app = await App.start(electron, [join(here, "..")], {
    ...process.env,
    CHIPPER_PROFILE_DIR: profile,
    CHIPPER_DEBUG_PORT: "0",
    CHIPPER_FAKE_MODEL: script,
    CHIPPER_AGENT_ALLOW_LOOPBACK: "1",
  });
  await setUp();
  // Until the ad lists are there, or given up on, every web request is refused.
  await sleep(6000);
  for (const [name, run] of Object.entries(scenarios)) {
    try {
      await run();
      passed += 1;
      console.log("ok  ", name);
    } catch (error) {
      console.log("FAIL", name, "-", error.message);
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
  rmSync(work, { recursive: true, force: true });
}
const total = Object.keys(scenarios).length;
console.log(`${passed}/${total} scenarios passed`);
process.exitCode = passed === total ? 0 : 1;
