// What Google's sign-in pages are told, in the real app: that this is Chipper on Electron, in the requests
// and in the page, however the page is reached; any other site is told Chrome. Local servers only: the
// address of Google leads to this computer. That Google then lets a user in can only be tried by hand.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, sleep, until } from "./app.mjs";

const electron = createRequire(import.meta.url)("electron");
const work = mkdtempSync(join(tmpdir(), "chipper-sign-in-"));
const [key, cert] = ["key.pem", "cert.pem"].map((name) => join(work, name));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=accounts.google.com", "-keyout", key, "-out", cert], { stdio: "ignore" });

const kind = (userAgent) => (/ Electron\/\d/u.test(userAgent) ? "electron" : / Chrome\/\d+\.0\.0\.0 /u.test(userAgent) ? "chrome" : userAgent);
const sent = {};
const read = {};
const serve = (request, response) => {
  const host = request.headers.host.split(":")[0];
  const url = new URL(request.url, "http://x");
  if (url.pathname === "/read") {
    read[url.searchParams.get("at")] = [kind(url.searchParams.get("agent")), kind(url.searchParams.get("version"))];
    response.end();
    return;
  }
  if (url.pathname === "/favicon.ico") {
    response.writeHead(404).end();
    return;
  }
  sent[`${host}${url.pathname}`] = kind(request.headers["user-agent"]);
  if (url.pathname === "/to-google") {
    response.writeHead(302, { location: "https://accounts.google.com/redirected" }).end();
    return;
  }
  response.setHeader("content-type", "text/html");
  response.end(`<!DOCTYPE html><title>p</title><form method="post" action="https://accounts.google.com/posted"></form><script>
    fetch("/read?" + new URLSearchParams({ at: location.pathname, agent: navigator.userAgent, version: navigator.appVersion }));</script>`);
};
const plain = createServer(serve);
const google = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, serve);
for (const server of [plain, google]) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
}
const site = `http://127.0.0.1:${plain.address().port}`;

let failures = 0;
const check = (name, passed, detail) => {
  failures += passed ? 0 : 1;
  console.log(passed ? "ok  " : "FAIL", name, passed ? "" : JSON.stringify(detail));
};
const app = await App.start(electron, [join(import.meta.dirname, ".."), `--host-resolver-rules=MAP accounts.google.com 127.0.0.1:${google.address().port}`, "--ignore-certificate-errors"], {
  ...process.env,
  CHIPPER_PROFILE_DIR: join(work, "profile"),
  CHIPPER_DEBUG_PORT: "0",
});
try {
  const toolbar = await app.page("chipper://ui/");
  await until("the toolbar", () => toolbar.isReady("#address"));
  await sleep(6000); // Pages are refused until the ad lists are there, or for 5 s.
  const visit = async (url, at) => {
    await toolbar.fill("#address", url);
    await toolbar.evaluate(`document.getElementById("address-form").requestSubmit()`);
    await until(at, () => read[at] !== undefined);
  };
  await visit(`${site}/before`, "/before");
  await visit("https://accounts.google.com/direct", "/direct");
  await visit(`${site}/to-google`, "/redirected");
  await visit(`${site}/after`, "/after");
  await (await app.page(`${site}/after`)).evaluate("document.forms[0].submit()");
  await until("/posted", () => read["/posted"] !== undefined);
  for (const at of ["/direct", "/redirected", "/posted"]) {
    check(`${at}: Google is told Electron, by the request and by the page`, sent[`accounts.google.com${at}`] === "electron" && read[at].every((said) => said === "electron"), { sent, read });
  }
  for (const at of ["/before", "/after"]) {
    check(`${at}: another site is told Chrome`, sent[`127.0.0.1${at}`] === "chrome" && read[at].every((said) => said === "chrome"), { sent, read });
  }
} catch (error) {
  failures += 1;
  console.log("FAIL", error.message, JSON.stringify({ sent, read }));
} finally {
  await app.stop();
  for (const server of [plain, google]) {
    server.close();
    server.closeAllConnections();
  }
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
