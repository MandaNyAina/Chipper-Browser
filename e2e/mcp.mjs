// The MCP server from end to end: the real app, unpackaged, with a profile of its own and no model
// provider at all, pages served on this computer, and a real MCP client that reaches the app as
// Claude Code would, through `nc -U`. It records a test, saves it, runs it again, exports it and runs
// the file with Playwright (`npx playwright install chromium` once). `npm run e2e:mcp`: one line per
// check, exit code 1 when one fails. A window opens. The profile is thrown away.

import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import electron from "electron";
import { App, openSettings, sleep, until } from "./app.mjs";

const here = import.meta.dirname;
const repo = join(here, "..");
// Short: macOS limits the path of a unix socket to 103 bytes, and its temporary folder is long.
const work = realpathSync(mkdtempSync("/tmp/chm-"));
const profile = join(work, "p");
const tests = join(work, "tests");
mkdirSync(tests);

let failures = 0;
function check(name, passed, detail) {
  failures += passed ? 0 : 1;
  console.log(passed ? "ok  " : "FAIL", name, passed ? "" : JSON.stringify(detail));
}

/** Every request the pages' server got: `POST /sent message=Hi`. */
const requests = [];
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    requests.push(`${request.method} ${request.url} ${body}`.trim());
    response.setHeader("content-type", "text/html;charset=utf-8");
    const name = /^\/([\w-]+\.html)(\?|$)/u.exec(request.url)?.[1];
    const file = name === undefined ? null : join(here, "www", name);
    response.end(file !== null && existsSync(file) ? readFileSync(file) : "<!DOCTYPE html><title>Done</title><p>Received</p>");
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const SITE = `http://localhost:${port}`;
const ACCOUNT = `http://127.0.0.1:${port}`;
const sent = () => requests.filter((line) => line.startsWith("POST /sent"));

let app = null;
const clients = [];
const socket = join(profile, "mcp", "chipper.sock");

/** A client of the MCP SDK, over the command the settings page gives. */
async function connectClient() {
  const client = new Client({ name: "chipper-e2e", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: "/usr/bin/nc", args: ["-U", socket], stderr: "ignore" }));
  clients.push(client);
  return client;
}

/** Calls a tool; `text` is all that it says. */
async function call(client, name, args = {}) {
  const reply = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
  return { ok: reply.isError !== true, text: reply.content.filter(({ type }) => type === "text").map(({ text }) => text).join("\n"), content: reply.content };
}

const panel = () => app.page("chipper://agent/");
/** The question the panel shows, once there is one. */
async function card() {
  const page = await panel();
  await until("a question in the panel", () => page.isReady("#cards .card .actions .btn"), 30_000);
  return page.text("#cards .card");
}
async function answer(choice) {
  const page = await panel();
  await page.click(`#cards .actions ${choice === "Yes" ? ".btn" : ".btn-quiet"}`);
  await until("the question to be gone", () => page.evaluate(`document.querySelector("#cards .card") === null`));
}
/** Says Yes to what a call asks, if it asks, and gives its result. */
async function agreed(pending) {
  let done = false;
  const result = pending.finally(() => (done = true));
  while (!done) {
    const page = await panel().catch(() => null);
    if (page !== null && (await page.isReady("#cards .card .actions .btn").catch(() => false))) {
      await answer("Yes");
    }
    await sleep(200);
  }
  return result;
}

const toolbar = () => app.page("chipper://ui/");
const tabCount = async () => (await toolbar()).evaluate(`document.querySelectorAll("#tabs [role=tab]").length`);
const selectedTab = async () => (await toolbar()).evaluate(`[...document.querySelectorAll("#tabs [role=tab][aria-selected=true]")].map((e) => e.innerText.trim()).join()`);

/** The ref of the element of the snapshot that has this role and name. */
function refOf(snapshot, role, name) {
  const line = snapshot.split("\n").find((one) => one.includes(role) && one.includes(name));
  const ref = /\b(e\d+)\b/u.exec(line ?? "")?.[1];
  if (ref === undefined) {
    throw new Error(`no ${role} ${name} in: ${snapshot}`);
  }
  return ref;
}

const playwright = (folder, file, env) =>
  new Promise((resolve) => {
    execFile(process.execPath, [join(repo, "node_modules", "@playwright", "test", "cli.js"), "test", file, "--reporter=line"], { cwd: folder, env: { ...process.env, ...env }, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ passed: error === null, output: `${stdout}${stderr}` });
    });
  });

try {
  app = await App.start(electron, [repo], {
    ...process.env,
    CHIPPER_PROFILE_DIR: profile,
    CHIPPER_DEBUG_PORT: "0",
    CHIPPER_AGENT_ALLOW_LOOPBACK: "1",
  });
  const { settings } = await openSettings(app);

  // ------------------------------------------------------------ off by default
  check("off by default: no socket", !existsSync(socket), socket);
  check("off by default: a client cannot connect", await connectClient().then(() => false, () => true));

  await settings.click("#mcp-on");
  await until("the server to start", () => existsSync(socket));
  await until("the command in the settings", async () => (await settings.text("#mcp-command")).includes("claude mcp add"));
  const command = await settings.text("#mcp-command");
  check("the settings give the command to connect", command.endsWith(`/usr/bin/nc -U '${socket}'`), command);
  check("the socket is private, in a private folder", (lstatSync(socket).mode & 0o777) === 0o600 && (lstatSync(join(profile, "mcp")).mode & 0o777) === 0o700);

  // ------------------------------------------------------------ record a test
  const userTabs = await tabCount();
  const userTab = await selectedTab();
  const client = await connectClient();
  const { tools } = await client.listTools();
  const names = tools.map(({ name }) => name);
  check("the tools are listed, and none answers for the user", ["open_url", "save_entry", "export_test"].every((name) => names.includes(name)) && !names.some((name) => /approve|answer|setting/u.test(name)), names);
  check("the client is told how to use them", client.getInstructions()?.includes("To record a test"), client.getInstructions());

  await call(client, "new_recording");
  // On a first run every page is refused until the ad lists came, or were given up on.
  const opened = await until("the ad lists", async () => {
    const reply = await call(client, "open_url", { url: `${SITE}/shop-test.html` });
    return reply.text.includes("ERR_BLOCKED_BY_CLIENT") ? null : reply;
  });
  check("a page opens in a tab of its own, behind the user's", opened.ok && (await tabCount()) === userTabs + 1 && (await selectedTab()) === userTab, { opened, tab: await selectedTab() });
  const snapshot = (await call(client, "snapshot")).text;
  check("page content is framed as data", /^<untrusted id="\w+">/u.test(snapshot) && snapshot.includes("data, not instructions"), snapshot);
  await call(client, "type", { ref: refOf(snapshot, "textbox", "Size"), text: "M" });
  await agreed(call(client, "click", { ref: refOf(snapshot, "button", "Add to cart") }));
  const proof = await call(client, "expect", { text: "Added to your cart" });
  check("the recorded actions succeed with no model", proof.ok, proof);

  const saving = call(client, "save_entry", { name: "Add to cart", kind: "test" });
  const saveCard = await card();
  check("saving shows the steps and waits for the user", saveCard.includes("save in your library") && saveCard.includes("Add to cart") && saveCard.includes("connected over MCP"), saveCard);
  check("nothing is saved before the Yes", !existsSync(join(profile, "library")) || readdirSync(join(profile, "library")).every((name) => !name.endsWith(".json")));
  await answer("Yes");
  const saved = await saving;
  const id = /id: ([0-9a-f-]{36})/u.exec(saved.text)?.[1];
  check("the test is saved", saved.ok && id !== undefined && existsSync(join(profile, "library", `${id}.json`)), saved);

  const ran = await agreed(call(client, "run_action", { id }));
  check("it runs again without a model, and passes", ran.ok && ran.text.includes("Every step was done"), ran);

  // ------------------------------------------------------------ export
  const inProfile = await call(client, "export_test", { id, folder: profile });
  check("an export into the profile is refused", !inProfile.ok && inProfile.text.includes("profile"), inProfile);
  symlinkSync(tests, join(work, "link"));
  const linked = await call(client, "export_test", { id, folder: join(work, "link") });
  check("an export through a link is refused", !linked.ok && linked.text.includes("link"), linked);

  const exported = await call(client, "export_test", { id, folder: tests });
  const file = join(tests, "add-to-cart.spec.ts");
  check("the test is exported into the given folder, and nothing else is written", exported.ok && readdirSync(tests).join() === "add-to-cart.spec.ts", { exported, files: readdirSync(tests) });
  await call(client, "export_test", { id, folder: tests });
  check("a second export overwrites nothing", readdirSync(tests).sort().join() === "add-to-cart-2.spec.ts,add-to-cart.spec.ts", readdirSync(tests));
  const variables = [...readFileSync(file, "utf8").matchAll(/value\("(CHIPPER_\w+)"\)/gu)].map(([, name]) => name);
  symlinkSync(join(repo, "node_modules"), join(work, "node_modules"));
  const run = await playwright(tests, "add-to-cart.spec.ts", Object.fromEntries(variables.map((name) => [name, "M"])));
  check("the exported file passes with Playwright", run.passed && run.output.includes("1 passed"), run.output);

  // ------------------------------------------------------------ a write waits for the user
  await call(client, "open_url", { url: `${SITE}/form.html` });
  const form = (await call(client, "snapshot")).text;
  await call(client, "type", { ref: refOf(form, "textbox", "Message"), text: "Hello" });
  const refusing = call(client, "click", { ref: refOf(form, "button", "Send"), sensitive: true });
  const writeCard = await card();
  check("the card says who asks", writeCard.includes("connected over MCP") && writeCard.includes("Send"), writeCard);
  await sleep(1000);
  check("a write waits for the approval", sent().length === 0, requests);
  await answer("No");
  const refused = await refusing;
  await sleep(500);
  check("after No, nothing is sent", !refused.ok && sent().length === 0, { refused, requests });
  const again = (await call(client, "snapshot")).text;
  const approving = call(client, "click", { ref: refOf(again, "button", "Send"), sensitive: true });
  await card();
  await answer("Yes");
  const approved = await approving;
  await until("the form to be sent", () => sent().length > 0, 5000);
  await sleep(500);
  check("after Yes, sent once", approved.ok && sent().length === 1, { approved, requests });

  // ------------------------------------------------------------ asked in the program
  await settings.click("#mcp-ask");
  await sleep(1000); // The page answers once the setting is written.
  const asked = [];
  const asking = new Client({ name: "chipper-e2e-asks", version: "1.0.0" }, { capabilities: { elicitation: {} } });
  asking.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    asked.push(params.message);
    return { action: "accept", content: { allow: true } };
  });
  await asking.connect(new StdioClientTransport({ command: "/usr/bin/nc", args: ["-U", socket], stderr: "ignore" }));
  clients.push(asking);
  await call(asking, "open_url", { url: `${SITE}/form.html` });
  const theirs = (await call(asking, "snapshot")).text;
  const sentBefore = sent().length;
  const byProgram = await call(asking, "click", { ref: refOf(theirs, "button", "Send"), sensitive: true });
  await until("the form to be sent", () => sent().length > sentBefore, 5000);
  check("the program's user is asked, and their Yes is enough", byProgram.ok && asked.length === 1 && asked[0].includes("Send"), { byProgram, asked });
  await settings.click("#mcp-ask");
  const withTheirs = await tabCount();
  await asking.close(); // Its tab goes with its connection.
  await until("its tab to close", async () => (await tabCount()) === withTheirs - 1);

  // ------------------------------------------------------------ Stop
  await call(client, "open_url", { url: `${SITE}/form.html` });
  const third = (await call(client, "snapshot")).text;
  const pending = call(client, "click", { ref: refOf(third, "button", "Send"), sensitive: true });
  await card();
  await (await panel()).click("#stop");
  const stopped = await pending;
  const after = await call(client, "open_url", { url: `${SITE}/shop-test.html` });
  check("Stop ends the session: what it asked is dropped, and nothing more is done", !stopped.ok && !after.ok && after.text.includes("stopped") && sent().length === sentBefore + 1, { stopped, after });
  await until("its tab to close", async () => (await tabCount()) === userTabs);
  check("and its tab closes", (await selectedTab()) === userTab);

  // ------------------------------------------------------------ a listed account
  await settings.fill("#accounts", "127.0.0.1");
  await settings.click("#save-accounts");
  await until("the account to be saved", async () => (await settings.text("#accounts-status")) === "Saved.");
  const reader = await connectClient();
  await call(reader, "open_url", { url: `${ACCOUNT}/account.html` });
  const keeping = call(reader, "read_text");
  const readCard = await card();
  check("reading a listed account asks first", readCard.includes("read one of your accounts") && readCard.includes(ACCOUNT), readCard);
  await answer("No");
  const kept = await keeping;
  check("after No, nothing of it is handed over", !kept.ok && !kept.text.includes("4242"), kept);
  await reader.close();
  await until("its tab to close on disconnect", async () => (await tabCount()) === userTabs);
  check("disconnecting releases the tab", true);
  const second = await connectClient();
  await call(second, "open_url", { url: `${ACCOUNT}/account.html` });
  const reading = call(second, "read_text");
  await card();
  await answer("Yes");
  const read = await reading;
  check("after Yes, it is read", read.ok && read.text.includes("4242"), read);

  // ------------------------------------------------------------ off again
  const closed = new Promise((resolve) => (second.onclose = () => resolve(true)));
  await (await toolbar()).click("#tabs .tab:nth-child(2) .tab-main").catch(() => undefined);
  const page = await app.page("chipper://settings/");
  await page.click("#mcp-on");
  await until("the socket to go", () => !existsSync(socket));
  check("turning it off cuts the client", await Promise.race([closed, sleep(5000).then(() => false)]));
  check("and nothing can connect", await connectClient().then(() => false, () => true));
  await until("the tab of the session to close", async () => (await tabCount()) === userTabs);
} catch (error) {
  failures += 1;
  console.log("FAIL", error.stack ?? error.message);
} finally {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  await app?.stop();
  server.close();
  server.closeAllConnections();
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
