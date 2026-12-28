// Checks the agent in the packaged app (`npm run package` first, then `npm run e2e:packaged`): its
// process and the skills load from the archive, and no test variable has an effect there. One line
// per check, exit code 1 when one fails.
//
// The packaged app ignores CHIPPER_PROFILE_DIR, so it is given another home folder: macOS builds
// every path from CFFIXED_USER_HOME. That is checked first, and nothing starts if it does not hold:
// the user's own profile is never opened. The provider is a stand-in served on this computer.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createPortHolder } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import electron from "electron";
import { App, openSettings, sleep, until } from "./app.mjs";

const here = import.meta.dirname;
// Short: macOS limits the path of the MCP socket to 103 bytes, and its temporary folder is long.
const work = realpathSync(mkdtempSync("/tmp/chp-"));
const home = join(work, "home");
const bundle = join(here, "..", "out", `Chipper Browser-darwin-${process.arch}`, "Chipper Browser.app", "Contents", "MacOS", "Chipper Browser");
const ignoredProfile = join(work, "ignored-profile");
const script = join(work, "script.json");

let failures = 0;
function check(name, passed, detail) {
  failures += passed ? 0 : 1;
  console.log(passed ? "ok  " : "FAIL", name, passed ? "" : JSON.stringify(detail));
}

async function listen(handler) {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => handler(request, body, response));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: server.address().port };
}

async function freePort() {
  const holder = createPortHolder();
  await new Promise((resolve) => holder.listen(0, "127.0.0.1", resolve));
  const { port } = holder.address();
  await new Promise((resolve) => holder.close(resolve));
  return port;
}

/** Throws unless an app started with `env` keeps everything under the other home folder. */
function checkHome(env) {
  const probe = join(work, "probe");
  mkdirSync(probe);
  writeFileSync(join(probe, "package.json"), '{"main":"main.js"}');
  writeFileSync(join(probe, "main.js"), 'const { app } = require("electron"); console.log("appData=" + app.getPath("appData")); app.exit(0);');
  const appData = /^appData=(.*)$/mu.exec(execFileSync(electron, [probe], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }))?.[1];
  if (appData === undefined || !existsSync(join(appData, "..")) || !realpathSync(join(appData, "..")).startsWith(home)) {
    throw new Error("the home folder could not be replaced: the packaged app was not started");
  }
}

let app = null;
const servers = [];
try {
  if (!existsSync(bundle)) {
    throw new Error("no packaged app: run `npm run package` first");
  }
  mkdirSync(join(home, "Library", "Application Support"), { recursive: true });

  const icon = (app) => readFileSync(join(app, "Contents", "Resources", "electron.icns"));
  check("the app has its own icon, not Electron's", !icon(join(bundle, "..", "..", "..")).equals(icon(join(electron, "..", "..", ".."))), bundle);

  const pageRequests = [];
  const pages = await listen((request, _body, response) => {
    pageRequests.push(request.url);
    response.end("a page of this computer");
  });
  /** What Ollama would be sent, and the answers of the stand-in, in order. */
  const chats = [];
  const answers = [
    { tool_calls: [{ function: { name: "read_file", arguments: { file_path: "/browser/SKILL.md" } } }] },
    { tool_calls: [{ function: { name: "read_file", arguments: { file_path: "/xhr-request-scrap/SKILL.md" } } }] },
    { tool_calls: [{ function: { name: "open_url", arguments: { url: `http://localhost:${pages.port}/` } } }] },
    { content: "Answer of the stand-in provider." },
  ];
  const provider = await listen((request, body, response) => {
    if (request.url !== "/api/chat") {
      response.writeHead(404).end();
      return;
    }
    const message = { role: "assistant", content: "", ...(answers[chats.length] ?? { content: "nothing more" }) };
    chats.push(body);
    response.setHeader("content-type", "application/x-ndjson");
    response.end(`${JSON.stringify({ model: "m", created_at: new Date().toISOString(), message, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 })}\n`);
  });
  servers.push(pages.server, provider.server);

  // Were this script used, `Test` would say that the model called no tool, and the task would end on it.
  writeFileSync(script, JSON.stringify({ toolCalls: [], text: "Answer of the script." }));
  const ignoredPort = await freePort();
  const env = {
    ...process.env,
    HOME: home,
    CFFIXED_USER_HOME: home,
    CHIPPER_PROFILE_DIR: ignoredProfile,
    CHIPPER_DEBUG_PORT: String(ignoredPort),
    CHIPPER_FAKE_MODEL: script,
    CHIPPER_AGENT_ALLOW_LOOPBACK: "1",
  };
  checkHome(env);
  // Chromium's own switches: a port to drive the app through, and nothing asked of the keychain.
  app = await App.start(bundle, ["--remote-debugging-port=0", "--use-mock-keychain"], env);

  const { home: start, settings } = await openSettings(app);

  // The MCP server of the packaged app, reached as Claude Code would, fuses untouched.
  const socket = join(home, "Library", "Application Support", "Chipper", "mcp", "chipper.sock");
  check("MCP is off by default", !existsSync(socket), socket);
  await settings.click("#mcp-on");
  await until("the MCP socket", () => existsSync(socket));
  const client = new Client({ name: "chipper-e2e", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ command: "/usr/bin/nc", args: ["-U", socket], stderr: "ignore" }));
  const said = async (name, args) => (await client.callTool({ name, arguments: args })).content.map(({ text }) => text).join("\n");
  check("the packaged app serves its MCP tools", (await client.listTools()).tools.some(({ name }) => name === "export_test"));
  check("and reads a guide from the archive", (await said("guide", { topic: "requests" })).includes("Automating by requests"));
  const local = await said("open_url", { url: `http://localhost:${pages.port}/` });
  check("a page of this computer is refused over MCP too", local.includes("not allowed") && pageRequests.length === 0, local);
  await client.close();
  await settings.click("#mcp-on");
  await until("the MCP socket to go", () => !existsSync(socket));
  const status = () => settings.text("#provider-status");
  const useServer = async (address) => {
    await settings.choose("#provider", "ollama");
    await settings.fill("#baseUrl", address);
    await settings.click("#save");
    await until("the provider to be saved", async () => (await status()) === "Saved.");
  };
  await useServer("http://localhost:9");
  await settings.click("#test");
  await until("the end of the test", async () => !["Saved.", "Testing…", ""].includes(await status()), 60_000);
  check(
    "Test reports a connection error: process and skills load, the scripted model does not",
    (await status()) === "Cannot reach the Ollama server at http://localhost:9. Check that it is running.",
    await status(),
  );

  await useServer(`http://localhost:${provider.port}`);
  const ui = await app.page("chipper://ui/");
  await ui.click("#tabs .tab:first-child .tab-main");
  await until("the agent on the home page", async () => (await start.text("#hint")).includes("run the agent"));
  await start.fill("#q", "Open the local page");
  await start.click("#go");
  const panel = await app.page("chipper://agent/");
  await until("the end of the task", async () => (await panel.isReady("#send")) && (await panel.text("#log")).includes("Answer of"), 60_000);
  const log = await panel.text("#log");
  check("the answer is the provider's, not the script's", log.includes("Answer of the stand-in provider."), log);
  check("the agent is told about the skills", chats[0]?.includes("How to use this browser"), chats[0]?.slice(0, 500));
  check("the agent reads a skill from the archive", chats[1]?.includes("Observe, act, verify"), chats[1]?.slice(-800));
  check("and the one on requests", chats[2]?.includes("Automating by requests"), chats[2]?.slice(-800));
  await sleep(500);
  check("a page of this computer is refused", log.includes("Refused") && pageRequests.length === 0, { log, pageRequests });
  check("the refusal reaches the model", chats[3]?.includes("this address is not allowed"), chats[3]?.slice(-500));

  check("the profile variable has no effect", !existsSync(ignoredProfile) && existsSync(join(home, "Library", "Application Support", "Chipper", "agent", "settings.json")), readdirSync(work));
  check("the debug port variable has no effect", await fetch(`http://127.0.0.1:${ignoredPort}/json/version`).then(() => false, () => true));
} catch (error) {
  failures += 1;
  console.log("FAIL", error.message);
} finally {
  await app?.stop();
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
process.exitCode = failures === 0 ? 0 : 1;
