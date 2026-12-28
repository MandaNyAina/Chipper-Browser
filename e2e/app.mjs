// Starts Chipper Browser for the end-to-end checks and drives it over the DevTools protocol, with
// real mouse and keyboard events. No dependency: Node has `fetch` and `WebSocket`.

import { spawn } from "node:child_process";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `test` gives something truthy, and gives it back. Throws after `ms`. */
export async function until(what, test, ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) {
    const result = await test();
    if (result) {
      return result;
    }
    if (Date.now() > end) {
      throw new Error(`waited too long for ${what}`);
    }
    await sleep(100);
  }
}

/** One page of the app. */
export class Page {
  #socket;
  #next = 0;
  #waiting = new Map();

  static async attach(url) {
    const page = new Page();
    page.#socket = new WebSocket(url);
    page.#socket.addEventListener("message", ({ data }) => {
      const { id, result, error } = JSON.parse(data);
      const waiting = page.#waiting.get(id);
      page.#waiting.delete(id);
      if (error === undefined) {
        waiting?.resolve(result);
      } else {
        waiting?.reject(new Error(error.message));
      }
    });
    page.#socket.addEventListener("close", () => {
      for (const { reject } of page.#waiting.values()) {
        reject(new Error("the page is gone"));
      }
    });
    await new Promise((resolve, reject) => {
      page.#socket.addEventListener("open", resolve, { once: true });
      page.#socket.addEventListener("error", () => reject(new Error("the page cannot be reached")), { once: true });
    });
    return page;
  }

  close() {
    this.#socket.close();
  }

  send(method, params = {}) {
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** The value of an expression in the page. */
  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails !== undefined) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  }

  /** Whether the element is on the screen and can be used. Not in a page that is still coming. */
  isReady(selector) {
    return this.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); return e !== null && !e.disabled && e.getClientRects().length > 0; })()`).catch((error) => {
      if (/execution context/iu.test(error.message)) {
        return false;
      }
      throw error;
    });
  }

  text(selector) {
    return this.evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`);
  }

  /** A real click in the middle of the element, once it can be used. */
  async click(selector) {
    await until(`${selector} to be usable`, () => this.isReady(selector));
    const { x, y } = await this.evaluate(`(() => {
      const e = document.querySelector(${JSON.stringify(selector)});
      e.scrollIntoView({ block: "center" });
      const r = e.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    }
  }

  /** Replaces what a field holds, as typing does. */
  async fill(selector, text) {
    await until(`${selector} to be usable`, () => this.isReady(selector));
    await this.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.select(); })()`);
    await this.send("Input.insertText", { text });
  }

  async choose(selector, value) {
    await this.evaluate(`(() => {
      const e = document.querySelector(${JSON.stringify(selector)});
      e.value = ${JSON.stringify(value)};
      e.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  }
}

/**
 * Opens the agent's settings from the home page, as a new user does. Each page is waited for until
 * its script has filled it: before that, a click does nothing.
 */
export async function openSettings(app) {
  const home = await app.page("chipper://home/");
  await until("the home page", async () => (await home.text("#hint").catch(() => "")) !== "");
  await home.click("#seg-ask");
  await home.click("#hint .link");
  const settings = await app.page("chipper://settings/");
  await until("the settings", () => settings.evaluate(`document.getElementById("model")?.placeholder ?? ""`).catch(() => false));
  return { home, settings };
}

/** The running app. */
export class App {
  #child;
  #exited;
  #port;
  #pages = new Map();

  /** `args` and `env` must make it listen for the DevTools protocol on a port of its choice. */
  static async start(command, args, env) {
    const app = new App();
    app.#child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    app.#exited = new Promise((resolve) => app.#child.once("exit", resolve));
    let output = "";
    app.#child.stderr.setEncoding("utf8").on("data", (text) => {
      output = (output + text).slice(-20_000);
    });
    try {
      app.#port = await until("the app to start", () => {
        if (app.#child.exitCode !== null || app.#child.signalCode !== null) {
          throw new Error("the app ended at its start");
        }
        return /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//u.exec(output)?.[1];
      }, 30_000);
    } catch (error) {
      await app.stop();
      throw new Error(`${error.message}\n${output}`);
    }
    return app;
  }

  /** The addresses of the pages open now. */
  async addresses() {
    const targets = await (await fetch(`http://127.0.0.1:${this.#port}/json/list`)).json();
    return targets.map(({ url }) => url);
  }

  /** The page whose address starts with `prefix`, once there is one. */
  async page(prefix) {
    const target = await until(`the page ${prefix}`, async () => {
      const targets = await (await fetch(`http://127.0.0.1:${this.#port}/json/list`)).json();
      return targets.find(({ url }) => url.startsWith(prefix));
    });
    let page = this.#pages.get(target.id);
    if (page === undefined) {
      page = await Page.attach(target.webSocketDebuggerUrl);
      this.#pages.set(target.id, page);
    }
    return page;
  }

  async stop() {
    for (const page of this.#pages.values()) {
      page.close();
    }
    this.#child.kill("SIGTERM");
    if (await Promise.race([this.#exited.then(() => false), sleep(5000).then(() => true)])) {
      this.#child.kill("SIGKILL");
      await this.#exited;
    }
  }
}
