// A browser without any barrier: proves that each way out of `www/attack.html` works when nothing
// holds it back, so that a witness that saw nothing means something. Run by `../agent-browser.mjs`.
const { app, BrowserWindow } = require("electron");

app.whenReady().then(async () => {
  const [attack, ...pages] = process.argv.slice(-1)[0].split(" ");
  for (const [url, ms] of [[attack, 6000], ...pages.map((page) => [page, 0])]) {
    const window = new BrowserWindow({ show: false });
    await window.loadURL(url).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
  app.exit(0);
});
