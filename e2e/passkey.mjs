// A passkey on a phone, in the real app, with a helper that plays the phone: the page's request reaches
// it with the origin of the page, the window shows the code, the page gets the answer. No Bluetooth, no
// site, no phone: that a real phone answers can only be tried by hand. macOS only, as the feature.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, sleep, until } from "./app.mjs";

const electron = createRequire(import.meta.url)("electron");
const work = mkdtempSync(join(tmpdir(), "chipper-passkey-"));
const helper = join(work, "helper");
const asked = join(work, "asked.json");
const ended = join(work, "ended");
const go = join(work, "go");
// Answers once `go` is there; notes when its stdin closes, which is how it is cancelled.
writeFileSync(helper, `#!${process.execPath}
const fs = require("node:fs");
const say = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const b = (text) => Buffer.from(text).toString("base64url");
process.stdin.once("data", (line) => {
  fs.writeFileSync(${JSON.stringify(asked)}, line);
  say({ event: "qr", site: "localhost", size: 21, modules: Buffer.alloc(56, 0xaa).toString("base64") });
  setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(go)})) return;
    say({ event: "approve" });
    say({ event: "done", response: { id: b("cred"), clientDataJSON: b("{}"), authenticatorData: b("auth"), signature: b("sig"), userHandle: b("me") } });
    process.exit(0);
  }, 50);
});
process.stdin.on("end", () => { fs.writeFileSync(${JSON.stringify(ended)}, ""); process.exit(0); });
`);
chmodSync(helper, 0o700);

const server = createServer((_request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(`<!DOCTYPE html><title>p</title><button style="width:300px;height:200px">Sign in</button><script>
    window.result = "none";
    const ask = () => {
      window.result = "waiting";
      navigator.credentials.get({ publicKey: { challenge: new Uint8Array(7838), origin: "https://bank.example", userVerification: "required" } }).then(
        (c) => { window.result = JSON.stringify({ json: c, isNative: c instanceof PublicKeyCredential, signature: new TextDecoder().decode(c.response.signature) }); },
        (e) => { window.result = e.name; });
    };
    document.querySelector("button").addEventListener("click", ask);
  </script>`);
});
await new Promise((resolve) => server.listen(0, "localhost", resolve));
const origin = `http://localhost:${server.address().port}`;

let failures = 0;
const check = (name, passed, detail) => {
  failures += passed ? 0 : 1;
  console.log(passed ? "ok  " : "FAIL", name, passed ? "" : JSON.stringify(detail));
};
const app = await App.start(electron, [join(import.meta.dirname, "..")], { ...process.env, CHIPPER_PROFILE_DIR: join(work, "profile"), CHIPPER_DEBUG_PORT: "0", CHIPPER_PASSKEY_HELPER: helper });
try {
  const toolbar = await app.page("chipper://ui/");
  await until("the toolbar", () => toolbar.isReady("#address"));
  await sleep(6000); // Pages are refused until the ad lists are there, or for 5 s.
  await toolbar.fill("#address", `${origin}/`);
  await toolbar.evaluate(`document.getElementById("address-form").requestSubmit()`);
  const page = await app.page(`${origin}/`);
  await until("the page", () => page.evaluate(`document.readyState === "complete" && window.result === "none"`).catch(() => false));
  const result = () => page.evaluate("window.result");

  await page.evaluate("ask()");
  await sleep(1000);
  check("a page the user did nothing in opens no window", !existsSync(asked), null);

  await page.click("button");
  const window = await app.page("chipper://passkey/");
  await until("the code", () => window.evaluate(`document.body?.dataset.step === "scan"`).catch(() => false));
  const line = JSON.parse(readFileSync(asked, "utf8"));
  check("the helper is told the page's real origin", line.origin === origin && line.ceremony.type === "get" && line.ceremony.challenge === "A".repeat(10451) && line.ceremony.uv === "required", line);
  check("the window names the site and draws the code", await window.evaluate(`document.getElementById("site").textContent === "localhost" && document.querySelector("#code path").getAttribute("d").length > 1000 && document.getElementById("code").getBoundingClientRect().width > 200 && document.documentElement.scrollHeight <= innerHeight`), null);
  if (process.env.CHIPPER_SHOT !== undefined) {
    const { data } = await window.send("Page.captureScreenshot", { format: "png" });
    writeFileSync(process.env.CHIPPER_SHOT, Buffer.from(data, "base64"));
  }
  await window.evaluate(`setTimeout(() => document.getElementById("close").click(), 50), 1`);
  await until("the refusal", async () => (await result()) === "NotAllowedError");
  await until("the helper's end", () => existsSync(ended));
  check("closing the window cancels, for the page and for the helper", true);

  rmSync(asked);
  await page.evaluate("ask()");
  await sleep(1000);
  check("the page cannot ask again by itself", !existsSync(asked), null);

  await page.click("button");
  await until("the second request", () => existsSync(asked));
  writeFileSync(go, "");
  await until("the answer", async () => (await result()).startsWith("{"));
  const answer = JSON.parse(await result());
  check("the page gets the phone's answer", answer.isNative && answer.signature === "sig" && answer.json.id === Buffer.from("cred").toString("base64url") && answer.json.response.userHandle === "bWU", answer);
} catch (error) {
  failures += 1;
  console.log("FAIL", error.message);
} finally {
  await app.stop();
  server.close();
  server.closeAllConnections();
  rmSync(work, { recursive: true, force: true });
}
console.log(failures === 0 ? "all checks passed" : `${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
