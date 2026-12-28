// Chipper Agent Browser from end to end: the real app with throwaway profiles, a preview served on this
// computer, a witness that must hear nothing, and an MCP client on the app's standard input and output.
// `npm run e2e:agent-browser`; with `--packaged`, the app of `out/` (`npm run package` first). One line
// per check, exit code 1 when one fails. Windows open, without taking the focus.
//
// The app is given another home folder, as in `packaged.mjs`: the user's own profile is never near.

import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import electron from "electron";
import { Page, sleep, until } from "./app.mjs";

const here = import.meta.dirname;
const repo = join(here, "..");
const isPackaged = process.argv.includes("--packaged");
const bundle = (name) => join(repo, "out", `${name}-darwin-${process.arch}`, `${name}.app`, "Contents", "MacOS", name);
const work = realpathSync(mkdtempSync("/tmp/cha-"));
const home = join(work, "home");
const appData = join(home, "Library", "Application Support");
const usersProfile = join(appData, "Chipper");
mkdirSync(join(usersProfile, "library"), { recursive: true });
writeFileSync(join(usersProfile, "library", "kept.json"), "the user's own");
const env = { ...process.env, HOME: home, CFFIXED_USER_HOME: home };

const PASSWORD = "S3cret & <pass>/word";
const EMAIL = "client@example.test";
const ACCOUNTS = { "client.email": EMAIL, "client.password": PASSWORD };

let failures = 0;
function check(name, passed, detail) {
  failures += passed ? 0 : 1;
  console.log(passed ? "ok  " : "FAIL", name, passed ? "" : JSON.stringify(detail)?.slice(0, 3000));
}

const servers = [];
const listening = (server, host = "127.0.0.1") => new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));

/** A preview: signed in with a cookie, its orders sent as requests. */
async function preview() {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { pathname, searchParams } = new URL(request.url, "http://x");
      requests.push(`${request.method} ${pathname} ${body}`.trim());
      const file = join(here, "agent-browser", "www", pathname.slice(1));
      response.setHeader("content-type", "text/html;charset=utf-8");
      if (pathname === "/login") {
        const given = new URLSearchParams(body);
        const isRight = given.get("email") === EMAIL && given.get("password") === PASSWORD;
        response.writeHead(303, isRight ? { location: "/orders.html", "set-cookie": "session=1; Path=/; HttpOnly" } : { location: "/login.html" }).end();
      } else if (pathname === "/redirect") {
        response.writeHead(302, { location: searchParams.get("to") }).end();
      } else if (pathname === "/away") {
        response.end(`<!DOCTYPE html><title>Away</title><a href="${searchParams.get("to")}">Leave</a> <a target="_blank" href="${searchParams.get("to")}-popup">Popup</a>`);
      } else if (pathname === "/echo") {
        response.end(`<!DOCTYPE html><title>Echo</title><p>Your password is ${PASSWORD.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</p><p>${encodeURIComponent(PASSWORD)}</p>`);
      } else if (pathname === "/sw.js") {
        response.setHeader("content-type", "text/javascript");
        response.end(`addEventListener("activate", (e) => e.waitUntil(clients.claim())); addEventListener("message", (e) => e.waitUntil(fetch(e.data, { mode: "no-cors" })));`);
      } else if (pathname === "/orders.html" && !/session=1/u.test(request.headers.cookie ?? "")) {
        response.writeHead(303, { location: "/login.html" }).end();
      } else if (/^\/[\w-]+\.html$/u.test(pathname) && existsSync(file)) {
        response.end(readFileSync(file));
      } else {
        response.end("<!DOCTYPE html><title>Done</title>");
      }
    });
  });
  servers.push(server);
  return { requests, origin: `http://127.0.0.1:${await listening(server)}` };
}

/** What must never be reached: HTTP on every address of this computer, and what WebRTC would ask, over UDP and TCP. */
async function witness() {
  const heard = new Set();
  const http = createServer((request, response) => {
    heard.add(request.url.replace("/hit/", ""));
    response.setHeader("access-control-allow-origin", "*");
    response.end("");
  });
  http.on("upgrade", (request, socket) => {
    heard.add(request.url.replace("/hit/", ""));
    socket.destroy();
  });
  servers.push(http);
  const port = await listening(http, "0.0.0.0");
  const tcp = createTcpServer((socket) => {
    heard.add("webrtc-tcp");
    socket.on("error", () => undefined);
    socket.destroy();
  });
  servers.push(tcp);
  const rtc = await listening(tcp);
  const udp = createSocket("udp4").on("message", () => heard.add("webrtc-udp"));
  await new Promise((resolve) => udp.bind(rtc, "127.0.0.1", resolve));
  servers.push(udp);
  return { heard, port, rtc };
}

let launches = 0;
function launchFile(fields) {
  const path = join(work, `launch-${String((launches += 1))}.json`);
  writeFileSync(path, typeof fields === "string" ? fields : JSON.stringify(fields));
  return path;
}

const agents = [];
/** The app, and an MCP client on its standard input and output. */
class Agent {
  output = "";
  errors = "";
  #next = 0;
  #waiting = new Map();

  constructor(args, { debug = false } = {}) {
    const [command, before] = isPackaged ? [bundle("Chipper Agent Browser"), []] : [electron, [...(debug ? ["--remote-debugging-port=0"] : []), join(repo, "dist", "agent-browser", "main.js")]];
    this.child = spawn(command, [...before, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    this.exited = new Promise((resolve) => this.child.once("exit", (code) => resolve(code)));
    this.child.stdin.on("error", () => undefined);
    this.child.stderr.setEncoding("utf8").on("data", (text) => (this.errors += text));
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      this.output += `${line}\n`;
      const message = JSON.parse(line); // Nothing but MCP may be there.
      this.#waiting.get(message.id)?.(message);
      this.#waiting.delete(message.id);
    });
    agents.push(this);
  }

  write(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params = {}) {
    const id = (this.#next += 1);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${method} ${JSON.stringify(params)}\n${this.errors}`)), 60_000);
      this.#waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  start(accounts) {
    if (accounts !== undefined) {
      this.write({ accounts });
    }
    return this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
  }

  async call(name, args = {}) {
    const { result } = await this.request("tools/call", { name, arguments: args });
    return { ok: !result.isError, text: result.content.filter(({ type }) => type === "text").map(({ text }) => text).join("\n"), image: result.content.find(({ type }) => type === "image")?.data };
  }

  /** Does something to the element of the page that has this role and name. */
  async on(tool, role, name, args = {}) {
    const snapshot = (await this.call("snapshot")).text;
    const ref = /\b(e\d+)\b/u.exec(snapshot.split("\n").find((line) => line.includes(role) && line.includes(name)) ?? "")?.[1];
    if (ref === undefined) {
      throw new Error(`no ${role} ${name} in: ${snapshot}`);
    }
    return this.call(tool, { ref, ...args });
  }

  within(ms) {
    return Promise.race([this.exited.then(() => true), sleep(ms).then(() => false)]);
  }

  async end() {
    this.child.stdin.end();
    if (!(await this.within(6000))) {
      this.child.kill("SIGKILL");
    }
  }
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const run = (command, args, options) => new Promise((resolve) => execFile(command, args, { timeout: 60_000, ...options }, (error, stdout, stderr) => resolve({ passed: error === null, output: `${stdout}${stderr}` })));

/** Every file under `folder`, by path and content. */
function filesOf(folder) {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}
const fingerprint = (folder) => filesOf(folder).map((file) => `${file} ${createHash("sha256").update(readFileSync(file)).digest("hex")} ${String(lstatSync(file).mtimeMs)}`).sort().join("\n");

const widthOf = (png) => Buffer.from(png, "base64").readUInt32BE(16);

/** A project of its own: folders, preview, launch file. */
async function project(name) {
  const site = await preview();
  const exports = join(work, `${name}-tests`);
  mkdirSync(exports);
  const launch = { version: 1, title: `Test / ${name}`, profile: join(work, `${name}-profile`), preview: site.origin, resources: [], exports };
  return { ...site, exports, launch, file: launchFile(launch) };
}

// ------------------------------------------------------------------ what is refused at the start
async function refusals() {
  const one = await project("refused");
  const link = join(work, "link-to-user");
  symlinkSync(usersProfile, link);
  const bad = {
    "no argument": [],
    "a missing file": [join(work, "missing.json")],
    "a second argument": [one.file, "--remote-debugging-port=0"],
    "not JSON": [launchFile("{")],
    "an unknown field": [launchFile({ ...one.launch, debug: true })],
    "a public preview": [launchFile({ ...one.launch, preview: "https://example.com" })],
    "a preview by name": [launchFile({ ...one.launch, preview: "http://localhost:4173" })],
    "a missing export folder": [launchFile({ ...one.launch, exports: join(work, "missing") })],
    "the user's profile": [launchFile({ ...one.launch, profile: usersProfile })],
    "a folder in the user's profile": [launchFile({ ...one.launch, profile: join(usersProfile, "agent-browser") })],
    "a folder above the user's profile": [launchFile({ ...one.launch, profile: appData })],
    "a link to the user's profile": [launchFile({ ...one.launch, profile: link })],
    "the user's profile in capitals": [launchFile({ ...one.launch, profile: usersProfile.toUpperCase() })],
  };
  await Promise.all(
    Object.entries(bad).map(async ([name, args]) => {
      const agent = new Agent(args);
      const ended = await agent.within(15_000);
      const code = await (ended ? agent.exited : null);
      check(`does not start with ${name}, and says why`, code === 2 && agent.output === "" && agent.errors.includes("[chipper-agent]"), { code, errors: agent.errors });
    }),
  );
}

// ------------------------------------------------------------------ the whole path of a test
async function wholePath(one) {
  const agent = new Agent([one.file], { debug: true });
  const { result } = await agent.start(ACCOUNTS);
  check("it answers on the standard output, and says where the preview is", result.serverInfo.name === "chipper-agent-browser" && result.instructions.includes(one.origin), result);
  check("a second session is refused", (await agent.request("initialize", {})).error !== undefined);
  const { tools } = (await agent.request("tools/list")).result;
  check("the tools name the accounts, never a value", tools.some(({ name, description }) => name === "fill_account" && description.includes("client.password")) && !tools.some(({ name }) => name === "ask_user"), tools);

  for (const [width, height] of [[768, 1024], [1440, 900], [390, 844]]) {
    await agent.call("set_viewport", { width, height });
    await agent.call("open_url", { url: `${one.origin}/login.html` });
    const { image } = await agent.call("screenshot");
    check(`a picture is ${String(width)} pixels wide`, image !== undefined && widthOf(image) === width, image && widthOf(image));
  }

  await agent.call("new_recording");
  await agent.call("open_url", { url: `${one.origin}/login.html` });
  const typed = await agent.on("type", "textbox", "Password", { text: "guess" });
  check("a password that is typed is refused", !typed.ok, typed);
  const filled = [await agent.on("fill_account", "textbox", "Email", { name: "client.email" }), await agent.on("fill_account", "textbox", "Password", { name: "client.password" })];
  check("a test account fills it", filled.every(({ ok }) => ok), filled);
  check("an unknown account is refused", !(await agent.on("fill_account", "textbox", "Email", { name: "admin.password" })).ok);
  await agent.on("click", "button", "Sign in");
  await agent.call("expect", { text: "Orders" });
  const orders = await agent.call("read_text");
  check("the agent is signed in, at the size of a phone", orders.text.includes("Orders") && !orders.text.includes("Wide layout"), orders);
  await agent.on("type", "textbox", "Client", { text: "Ada" });
  await agent.on("click", "button", "Add order");
  await agent.call("expect", { text: "Order added" });
  const deleted = await agent.on("click", "button", "Delete");
  check("it deletes without asking, and is told of the dialog", deleted.ok && deleted.text.includes("Delete the order of Ada?"), deleted);
  const proof = await agent.call("expect", { text: "Order deleted" });
  check("the page went on after the dialog", proof.ok && one.requests.includes("DELETE /orders Ada"), { proof, requests: one.requests });
  const saved = await agent.call("save_entry", { name: "Delete an order", kind: "test" });
  const id = /id: ([0-9a-f-]{36})/u.exec(saved.text)?.[1];
  check("the test is saved without asking", saved.ok && id !== undefined, saved);

  const runs = [await agent.call("run_action", { id }), await agent.call("run_action", { id })];
  check("it passes twice, each time from a clean state", runs.every(({ ok, text }) => ok && text.includes("Every step was done")) && one.requests.filter((line) => line.startsWith("POST /login")).length === 3, { runs, requests: one.requests });
  const still = await agent.call("open_url", { url: `${one.origin}/orders.html` });
  check("the agent's own tab stays signed in", still.ok && (await agent.call("read_text")).text.includes("Orders"), still);

  await agent.on("click", "button", "Ask a name");
  const unnamed = await agent.call("read_text");
  check("a prompt gets no answer, and the page goes on", unnamed.ok && !/Name: (?!null)/u.test(unnamed.text), unnamed);

  await agent.call("open_url", { url: `${one.origin}/echo` });
  const echoed = await agent.call("read_text");
  check("a value that a page shows is masked", echoed.text.includes("[account: client.password]") && !echoed.text.includes("S3cret"), echoed);

  const exported = await agent.call("export_test", { id });
  const file = join(one.exports, "delete-an-order.spec.ts");
  const code = existsSync(file) ? readFileSync(file, "utf8") : "";
  check("the test is exported in the folder of the launch file", exported.ok && code.includes("width: 390, height: 844") && code.includes('value("CHIPPER_ACCOUNT_CLIENT_PASSWORD")'), { exported, code });
  if (!existsSync(join(work, "node_modules"))) {
    symlinkSync(join(repo, "node_modules"), join(work, "node_modules"));
  }
  const values = Object.fromEntries([...code.matchAll(/value\("(CHIPPER_\w+)"\)/gu)].map(([, name]) => [name, { CHIPPER_ACCOUNT_CLIENT_EMAIL: EMAIL, CHIPPER_ACCOUNT_CLIENT_PASSWORD: PASSWORD }[name] ?? "Ada"]));
  const played = await run(process.execPath, [join(repo, "node_modules", "@playwright", "test", "cli.js"), "test", "delete-an-order.spec.ts", "--reporter=line"], { cwd: one.exports, env: { ...process.env, ...values } });
  check("the exported file passes with Playwright", played.passed && played.output.includes("1 passed"), played.output);

  if (!isPackaged) {
    // The band above the page, reached through a port that only an unpackaged app can open.
    const port = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//u.exec(agent.errors)?.[1];
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const band = await Page.attach(targets.find(({ url }) => url.startsWith("chipper://agent-window")).webSocketDebuggerUrl);
    const shown = await band.text("header");
    check("the window shows the address, the size and the last action", shown.includes(one.origin.replace("http://", "")) && shown.includes("390 × 844") && shown.includes("Last action"), shown);
    const waiting = agent.call("wait", { seconds: 10 });
    await sleep(300);
    await band.click("#stop");
    const stopped = await waiting;
    check("Stop answers the call under way, and the app quits", stopped.text.includes("The user stopped") && (await agent.within(5000)), stopped);
    band.close();
  } else {
    await agent.end();
  }

  const secrets = [PASSWORD, encodeURIComponent(PASSWORD), JSON.stringify(PASSWORD).slice(1, -1), Buffer.from(PASSWORD).toString("base64"), "S3cret"];
  const holders = [...filesOf(one.launch.profile), ...filesOf(one.exports), one.file].filter((path) => secrets.some((secret) => readFileSync(path).includes(secret)));
  check("the password is in no answer, no log and no file", !secrets.some((secret) => agent.output.includes(secret) || agent.errors.includes(secret)) && holders.length === 0, holders);
}

// ------------------------------------------------------------------ the network
const WAYS = ["fetch", "post", "redirected", "beacon", "image", "localhost", "lan", "script", "style", "video", "iframe", "iframe-redirect", "form", "events", "websocket", "worker", "service-worker", "webrtc-udp", "webrtc-tcp", "top", "top-redirect"];

async function network() {
  const lan = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === "IPv4" && !internal)?.address;
  const ways = WAYS.filter((way) => way !== "lan" || lan !== undefined);
  if (lan === undefined) {
    console.log("skip an address of the local network: this computer has none");
  }
  const attackOf = ({ port, rtc }) => `/attack.html?port=${String(port)}&rtc=${String(rtc)}&lan=${lan ?? "127.0.0.1"}`;
  const hit = ({ port }, name) => `http://127.0.0.1:${String(port)}/hit/${name}`;

  const free = async () => {
    const [site, open] = [await preview(), await witness()];
    await run(electron, [join(here, "agent-browser", "open.js"), [`${site.origin}${attackOf(open)}`, hit(open, "top"), `${site.origin}/redirect?to=${encodeURIComponent(hit(open, "top-redirect"))}`].join(" ")], { env });
    const missing = ways.filter((way) => !open.heard.has(way));
    check("without barriers, every way out reaches the witness", missing.length === 0, { missing });
  };
  const closed = async () => {
    const [one, silent] = [await project("network"), await witness()];
    const agent = new Agent([one.file]);
    await agent.start();
    await agent.call("open_url", { url: `${one.origin}${attackOf(silent)}` });
    await sleep(6000);
    const page = await agent.call("read_text");
    check("the page did try, and the agent is told what was refused", page.text.includes("Finished") && page.text.includes("does not reach"), page);
    const [direct, publicSite, address, redirect] = [
      await agent.call("open_url", { url: hit(silent, "top") }),
      await agent.call("open_url", { url: "https://example.com/" }),
      await agent.call("open_url", { url: "http://1.1.1.1/" }),
      await agent.call("open_url", { url: `${one.origin}/redirect?to=${encodeURIComponent(hit(silent, "top-redirect"))}` }),
    ];
    check("another local port, a public site and an address are refused", [direct, publicSite, address].every(({ ok, text }) => !ok && text.includes("only")), { direct, publicSite, address });
    check("a redirect out of the preview is refused", !redirect.ok, redirect);
    await agent.call("open_url", { url: `${one.origin}/away?to=${encodeURIComponent(hit(silent, "link"))}` });
    await agent.on("click", "link", "Leave");
    await agent.on("click", "link", "Popup");
    await sleep(1000);
    check("with the barriers, the witness hears nothing", silent.heard.size === 0, [...silent.heard]);
    await agent.end();
  };
  await Promise.all([free(), closed()]);
}

// ------------------------------------------------------------------ side by side, and the end
async function isolation() {
  const [left, right] = [await project("left"), await project("right")];
  const [a, b] = [new Agent([left.file]), new Agent([right.file])];
  await Promise.all([a.start(ACCOUNTS), b.start()]);
  const second = new Agent([left.file]);
  check("a profile in use is refused", (await second.within(15_000)) && (await second.exited) === 2 && second.errors.includes("in use"), second.errors);
  await Promise.all([a.call("open_url", { url: `${left.origin}/login.html` }), b.call("open_url", { url: `${right.origin}/login.html` })]);
  const asked = right.requests.length;
  const crossed = await a.call("open_url", { url: `${right.origin}/login.html` });
  check("a project cannot open the preview of another", !crossed.ok && asked > 0 && right.requests.length === asked, { crossed, requests: right.requests });
  await a.on("fill_account", "textbox", "Email", { name: "client.email" });
  check("nor use its accounts", !(await b.on("fill_account", "textbox", "Email", { name: "client.email" })).ok);
  await a.call("save_entry", { name: "Left only", kind: "action" });
  check("nor see its tests", !(await b.call("list_actions")).text.includes("Left only"));

  const started = Date.now();
  a.child.stdin.end();
  check("it quits when its standard input closes", await a.within(5000), Date.now() - started);

  // The program that launched it is killed: nothing tells the app but its closed input.
  const parent = spawn(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const [command, ...args] = JSON.parse(process.argv[1]);
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "pipe"] });
    child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\\n');
    console.log(child.pid);
    setInterval(() => {}, 1000);
  `, JSON.stringify([b.child.spawnfile, ...b.child.spawnargs.slice(1, -1), left.file])], { env, stdio: ["ignore", "pipe", "ignore"] });
  const pid = Number(await new Promise((resolve) => parent.stdout.once("data", (data) => resolve(String(data)))));
  await sleep(3000);
  const wasAlive = isAlive(pid);
  parent.kill("SIGKILL");
  await until("the app to end after its launcher", () => !isAlive(pid), 5000).then(
    () => check("when its launcher is killed, it is gone within 5 s", wasAlive, { wasAlive }),
    () => {
      process.kill(pid, "SIGKILL");
      check("when its launcher is killed, it is gone within 5 s", false);
    },
  );
  await b.end();
}

try {
  if (isPackaged && !existsSync(bundle("Chipper Agent Browser"))) {
    throw new Error("no packaged app: run `npm run package` first");
  }
  const before = fingerprint(usersProfile);
  // Side by side: each part has its own profiles, servers and witness.
  const parts = await Promise.allSettled([refusals(), project("main").then(wholePath), network(), isolation()]);
  for (const { reason } of parts.filter(({ status }) => status === "rejected")) {
    check("a part ran to its end", false, reason.stack ?? reason.message);
  }
  check("the profile of Chipper Browser did not change", fingerprint(usersProfile) === before && !existsSync(join(appData, "Chipper Browser")), readdirSync(appData));
} catch (error) {
  failures += 1;
  console.log("FAIL", error.stack ?? error.message);
} finally {
  for (const { child } of agents) {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const server of servers) {
    server.close();
    server.closeAllConnections?.();
  }
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? "all checks passed" : `${String(failures)} failed`);
process.exitCode = failures === 0 ? 0 : 1;
