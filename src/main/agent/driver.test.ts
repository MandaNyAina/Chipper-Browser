import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decide } from "../../shared/agent-policy";
import type { AxNode } from "../../shared/ax-snapshot";
import { CdpDriver, type DebuggerPort, mayHaveHappened, type DriverOptions } from "./driver";
import type { DomFacts } from "./page-library";

const BUTTON: DomFacts = { tag: "button", inputType: "button", href: null, inForm: false, searchField: false, secret: false, expandable: false };

interface FakeElement {
  role: string;
  name: string;
  value?: string;
  children?: number[];
  facts: DomFacts;
  box: [x: number, y: number, width: number, height: number];
}

interface FakeFrame {
  frameId: string;
  text: string;
  elements: Map<number, FakeElement>;
  /** What is on top at any point; `null` for the element itself. */
  hit: number | null;
}

interface Sent {
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly sessionId: string;
}

/** A page of plain data behind a DevTools port: one frame per session. */
class FakePort implements DebuggerPort {
  readonly sent: Sent[] = [];
  readonly sessions = new Map<string, FakeFrame>();
  /** Bumped by a navigation: the handles made before are dead. */
  generation = 0;
  active: number | null = null;
  /** What the guards answer, by operation order. */
  guard = "hit";
  prepared: object = { insert: "text" };
  failing = new Set<string>();
  /** Sessions that never answer. */
  silent = new Set<string>();
  /** Runs before a command is answered. */
  before: (sent: Sent) => void = () => undefined;
  private readonly listeners: ((method: string, params: unknown, sessionId: string) => void)[] = [];
  private listener(method: string, params: unknown, sessionId: string): void {
    for (const listener of this.listeners) {
      listener(method, params, sessionId);
    }
  }

  constructor() {
    this.sessions.set("", { frameId: "main", text: "", elements: new Map(), hit: null });
  }

  get main(): FakeFrame {
    return this.frame("");
  }

  frame(sessionId: string): FakeFrame {
    const frame = this.sessions.get(sessionId);
    if (frame === undefined) {
      throw new Error("no such session");
    }
    return frame;
  }

  addChild(sessionId: string, frame: FakeFrame): void {
    this.sessions.set(sessionId, frame);
    this.listener("Target.attachedToTarget", { sessionId, targetInfo: { type: "iframe" } }, "");
  }

  onEvent(listener: (method: string, params: unknown, sessionId: string) => void): void {
    this.listeners.push(listener);
  }

  emit(method: string, params: object, sessionId = ""): void {
    this.listener(method, params, sessionId);
  }

  inputs(): string[] {
    return this.sent.filter(({ method }) => method.startsWith("Input.")).map(({ method, params }) => `${method.slice(6)} ${typeof params.type === "string" ? params.type : ""}`.trim());
  }

  send(method: string, params: object = {}, sessionId = ""): Promise<unknown> {
    const sent = { method, params: params as Record<string, unknown>, sessionId };
    this.sent.push(sent);
    this.before(sent);
    if (this.silent.has(sessionId)) {
      return new Promise(() => undefined);
    }
    return this.failing.has(`${sessionId}:${method}`) ? Promise.reject(new Error("failed")) : Promise.resolve().then(() => this.answer(sent));
  }

  private node(sessionId: string, id: number): AxNode {
    const element = this.frame(sessionId).elements.get(id);
    if (element === undefined) {
      throw new Error("No node with given id found");
    }
    const { role, name, value, children = [] } = element;
    const parent = [...this.frame(sessionId).elements].find(([, one]) => one.children?.includes(id) === true)?.[0];
    return { nodeId: String(id), childIds: children.map(String), ...(parent === undefined ? {} : { parentId: String(parent) }), backendDOMNodeId: id, role: { value: role }, name: { value: name }, ...(value === undefined ? {} : { value: { value } }) };
  }

  /** The element id of a handle; throws when its document is gone. */
  private idOf(objectId: unknown): number {
    const [generation, id] = String(objectId).split(":");
    if (Number(generation) !== this.generation) {
      throw new Error("Cannot find context with specified id");
    }
    return Number(id);
  }

  private answer({ method, params, sessionId }: Sent): unknown {
    const frame = this.frame(sessionId);
    switch (method) {
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: frame.frameId } } };
      case "Page.createIsolatedWorld":
        return { executionContextId: 1 };
      case "Runtime.evaluate":
        return { result: { objectId: `${String(this.generation)}:0` } };
      case "Accessibility.getFullAXTree":
        return { nodes: [...frame.elements.keys()].map((id) => this.node(sessionId, id)) };
      case "Accessibility.getPartialAXTree":
        return { nodes: [this.node(sessionId, this.idOf(params.objectId))] };
      case "DOM.getDocument": {
        const children = [...frame.elements].filter(([, { role }]) => role === "textbox").map(([id]) => ({ backendNodeId: id, nodeName: "INPUT", attributes: ["type", "text"] }));
        return { root: { backendNodeId: 0, nodeName: "#document", children } };
      }
      case "DOM.resolveNode":
        this.node(sessionId, Number(params.backendNodeId));
        return { object: { objectId: `${String(this.generation)}:${String(params.backendNodeId)}` } };
      case "DOM.describeNode":
        return { node: { backendNodeId: this.idOf(params.objectId) } };
      case "DOM.getContentQuads": {
        const [x, y, w, h] = frame.elements.get(this.idOf(params.objectId))?.box ?? [0, 0, 0, 0];
        return { quads: [[x, y, x + w, y, x + w, y + h, x, y + h]] };
      }
      case "DOM.getNodeForLocation":
        return { backendNodeId: frame.hit ?? [...frame.elements].find(([, { box: [x, y, w, h] }]) => Number(params.x) >= x && Number(params.x) < x + w && Number(params.y) >= y && Number(params.y) < y + h)?.[0] ?? 0 };
      case "DOM.getFrameOwner":
        return { backendNodeId: 900 };
      case "DOM.getBoxModel":
        return { model: { content: [100, 200, 600, 200, 600, 600, 100, 600] } };
      case "Page.captureScreenshot":
        return { data: "cG5n" };
      case "Runtime.callFunctionOn":
        return this.call(params, frame);
      default:
        return {};
    }
  }

  private call(params: Record<string, unknown>, frame: FakeFrame): unknown {
    this.idOf(params.objectId);
    const operation = /\.(\w+)\(\.\.\.args\)\}$/u.exec(String(params.functionDeclaration))?.[1];
    const args = params.arguments as { objectId?: string; value?: unknown }[];
    const id = args[0]?.objectId === undefined ? 0 : this.idOf(args[0].objectId);
    const element = frame.elements.get(id);
    switch (operation) {
      case "facts":
        return { result: { value: element?.facts ?? null } };
      case "field":
        return { result: { value: element === undefined ? null : { secret: element.facts.secret || args[1]?.value === true, value: element.value ?? "" } } };
      case "viewport":
        return { result: { value: { width: 1000, height: 800, scrollX: 0, scrollY: 0, scale: 2 } } };
      case "text":
        return { result: { value: { text: frame.text, complete: true } } };
      case "active":
        return { result: this.active === null ? {} : { objectId: `${String(this.generation)}:${String(this.active)}` } };
      case "release":
        return { result: { value: frame === this.main ? this.guard : "none" } };
      case "prepare":
        return { result: { value: this.prepared } };
      case "stores":
        return { result: { value: { meta: [], local: [["token", "stored-value"]], session: [], isComplete: true } } };
      case "mask":
        return { result: { value: "color: red" } };
      case "address":
        return { result: { value: `https://${frame.frameId}.example/` } };
      case "place":
        return { result: { value: "1,2" } };
      case "isFrame":
      case "disabled":
      case "accepts":
        return { result: { value: false } };
      default:
        return { result: {} };
    }
  }
}

describe("CdpDriver", () => {
  let port: FakePort;
  let driver: CdpDriver;
  const loaded: string[] = [];
  let crashes = 0;
  let crashed: Promise<void>;

  function add(id: number, name: string, more: Partial<FakeElement> = {}, frame = port.main): FakeElement {
    const element: FakeElement = { role: "button", name, facts: BUTTON, box: [10, 20, 100, 40], ...more };
    frame.elements.set(id, element);
    return element;
  }

  function addSecret(id: number, name: string, value: string): void {
    add(id, name, { role: "textbox", value, facts: { ...BUTTON, tag: "input", inputType: "password", secret: true } });
  }

  /** Inspects, then clicks with the token, as the coordinator does. */
  async function click(ref: string): Promise<void> {
    await driver.click(ref, (await driver.inspect(ref))?.token ?? "");
  }

  /** The driver of Chipper Agent Browser. */
  function optioned(options: DriverOptions): CdpDriver {
    port = new FakePort();
    const navigation = { load: () => Promise.resolve(), url: () => "https://main.example/", title: () => "Title", crash: () => Promise.resolve() };
    return new CdpDriver(port, navigation, undefined, options);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    port = new FakePort();
    crashed = Promise.resolve();
    driver = new CdpDriver(port, {
      load: (url) => {
        loaded.push(url);
        if (url.includes("slow")) {
          return new Promise(() => undefined);
        }
        return url.includes("blocked") ? Promise.reject(new Error("ERR_BLOCKED_BY_CLIENT")) : Promise.resolve();
      },
      url: () => "https://main.example/",
      title: () => "Title",
      crash: () => {
        crashes++;
        return crashed;
      },
    }, { cookies: () => Promise.resolve([]), isAllowed: () => true, blocks: () => null, renewConnections: () => Promise.resolve() });
  });

  function request(id: string, postData: string): void {
    port.emit("Network.requestWillBeSent", { requestId: id, documentURL: "https://main.example/", type: "XHR", request: { url: "https://main.example/api", method: "POST", headers: {}, postData } });
  }

  it("gives the requests of the page without what it stores", async () => {
    request("1", "a stored-value b");
    expect(await driver.network.list()).toMatchObject([{ id: "r1", method: "POST", url: "https://main.example/api" }]);
    expect((await driver.network.detail("r1"))?.requestBody).toBe("a [secret: local token] b");
  });

  it("a body with what a secret field held is not shown, even once the field is gone", async () => {
    addSecret(5, "Password", "pass1");
    await driver.snapshot();
    port.main.elements.clear();
    request("1", '{"p":"pass1"}');
    expect(await driver.network.detail("r1")).toMatchObject({ requestBody: null, note: expect.stringContaining("secret field") as string });
  });

  it("records nothing during a hold", async () => {
    driver.hold(true);
    request("1", "x");
    driver.hold(false);
    expect(await driver.network.list()).toEqual([]);
    request("2", "x");
    expect(await driver.network.list()).toHaveLength(1);
  });

  it("looks at the secret fields when a hold ends, before it records again", async () => {
    driver.hold(true);
    addSecret(5, "Password", "pass1");
    driver.hold(false);
    driver.hold(false); // Told again at each change of the run.
    request("1", '{"p":"pass1"}');
    await driver.readText();
    port.main.elements.clear();
    request("2", '{"p":"pass1"}');
    const [only, ...others] = await driver.network.list();
    expect(others).toEqual([]);
    expect((await driver.network.detail(only?.id ?? ""))?.requestBody).toBeNull();
  });

  it("does not record after a hold until the fields could be looked at", async () => {
    port.failing.add(":DOM.getDocument");
    driver.hold(true);
    driver.hold(false);
    await expect(driver.readText()).rejects.toThrow();
    request("1", "x");
    port.failing.clear();
    expect(await driver.network.list()).toEqual([]);
    request("2", "x");
    expect(await driver.network.list()).toHaveLength(1);
  });

  it("a hold that begins again while the fields are looked at stays", async () => {
    driver.hold(true);
    driver.hold(false);
    driver.hold(true);
    await driver.readText();
    request("1", "x");
    expect(await driver.network.list()).toEqual([]);
  });

  it("a look at the fields begun before the last hold does not start the recording", async () => {
    let looks = 0;
    port.before = ({ method }) => {
      if (method !== "DOM.getDocument") {
        return;
      }
      looks += 1;
      if (looks === 1) {
        driver.hold(true); // The user types after this look, and gives the tab back before its end.
        driver.hold(false);
      } else {
        port.failing.add(":DOM.getDocument");
      }
    };
    driver.hold(true);
    driver.hold(false);
    await expect(driver.readText()).rejects.toThrow();
    request("1", "x");
    port.before = () => undefined;
    port.failing.clear();
    expect(await driver.network.list()).toEqual([]);
  });

  it("tells the address of every document a read came from, frames included", async () => {
    port.addChild("s1", { frameId: "account", text: "Sales", elements: new Map(), hit: null });
    for (const read of [() => driver.snapshot(), () => driver.readText(), () => driver.screenshot()]) {
      await read();
      expect(driver.sources()).toEqual(["https://main.example/", "https://account.example/"]);
    }
  });

  it("reads again when a frame of the page before is just going away", async () => {
    port.addChild("s1", { frameId: "old", text: "", elements: new Map(), hit: null });
    let trees = 0;
    port.before = ({ method, sessionId }) => {
      if (method === "Accessibility.getFullAXTree" && sessionId === "s1") {
        trees += 1;
        port.emit("Target.detachedFromTarget", { sessionId: "s1" });
        throw new Error("no such session");
      }
    };
    expect(await driver.snapshot()).not.toContain("could not be read");
    expect(trees).toBe(1);
  });

  it("click sends press and release at the centre of the box", async () => {
    add(5, "Publish");
    expect(await driver.snapshot()).toBe('[e1] button "Publish"');
    await click("e1");
    expect(port.inputs()).toEqual(["dispatchMouseEvent mouseMoved", "dispatchMouseEvent mousePressed", "dispatchMouseEvent mouseReleased"]);
    for (const { params } of port.sent.filter(({ method }) => method === "Input.dispatchMouseEvent")) {
      expect(params).toMatchObject({ x: 60, y: 40 });
    }
  });

  it("clicks in a frame of another site where the page shows it", async () => {
    await driver.snapshot();
    const frame: FakeFrame = { frameId: "shop", text: "", elements: new Map(), hit: null };
    add(5, "Pay", {}, frame);
    port.addChild("s1", frame);
    port.main.hit = 900;
    await driver.snapshot();
    await click("e1");
    const press = port.sent.find(({ params }) => params.type === "mousePressed");
    // The frame shows its 1000x800 viewport in a box of 500x400 at (100, 200).
    expect(press).toMatchObject({ sessionId: "", params: { x: 130, y: 220 } });

    port.sent.length = 0;
    port.main.hit = 7;
    await expect(click("e1")).rejects.toThrow("covers");
    expect(port.inputs()).toEqual([]);
  });

  it("a covered element is not clicked", async () => {
    add(5, "Show details");
    await driver.snapshot();
    add(6, "Buy");
    port.main.hit = 6;
    await expect(click("e1")).rejects.toThrow("covers");
    expect(port.inputs()).toEqual([]);
  });

  it("an overlay that comes with the pointer is not clicked", async () => {
    add(5, "Show details");
    await driver.snapshot();
    port.before = ({ params }) => {
      if (params.type === "mouseMoved") {
        port.main.hit = 6;
      }
    };
    await expect(click("e1")).rejects.toThrow();
    expect(port.inputs()).toEqual(["dispatchMouseEvent mouseMoved"]);
  });

  it("a press that the guard stopped is reported", async () => {
    add(5, "Show details");
    await driver.snapshot();
    port.guard = "stray";
    await expect(click("e1")).rejects.toThrow("nothing was clicked");
  });

  it("does not claim to know what a click did when no guard saw it", async () => {
    add(5, "Send");
    await driver.snapshot();
    for (const guard of ["none", "mixed"]) {
      port.guard = guard;
      await expect(click("e1")).rejects.toThrow("result is unknown");
    }
    port.guard = "hit";
    port.failing.add(":Input.dispatchMouseEvent");
    port.before = ({ params }) => {
      if (params.type === "mouseMoved") {
        port.failing.clear();
      } else if (params.type === "mousePressed") {
        port.failing.add(":Input.dispatchMouseEvent");
      }
    };
    port.failing.clear();
    await expect(click("e1")).rejects.toThrow("result is unknown");
  });

  it("an action needs the token of its element, once", async () => {
    add(5, "Details");
    add(6, "Delete", { box: [10, 200, 100, 40] });
    await driver.snapshot();
    const token = (await driver.inspect("e1"))?.token ?? "";
    await expect(driver.click("e2", token)).rejects.toThrow("inspect it first");
    await expect(driver.click("e1", "")).rejects.toThrow("inspect it first");
    await expect(driver.pressKey("Tab", token)).rejects.toThrow("inspect it first");
    expect(port.inputs()).toEqual([]);
    await driver.click("e1", token);
    await expect(driver.click("e1", token)).rejects.toThrow("inspect it first");
  });

  it("does nothing while a frame cannot be guarded", async () => {
    add(5, "Details");
    const frame: FakeFrame = { frameId: "ad", text: "", elements: new Map(), hit: null };
    await driver.snapshot();
    port.addChild("s1", frame);
    port.failing.add("s1:Page.getFrameTree");
    await expect(click("e1")).rejects.toThrow("nothing was done");
    port.failing.clear();
    port.before = ({ method }) => {
      if (method === "DOM.getContentQuads") {
        port.emit("Page.frameAttached", {});
      }
    };
    await expect(click("e1")).rejects.toThrow("nothing was done");
    expect(port.inputs().filter((input) => !input.endsWith("mouseMoved"))).toEqual([]);
  });

  it("a frame that never answers costs seconds, not the page", async () => {
    vi.useFakeTimers();
    add(5, "Details");
    const first = driver.snapshot();
    await vi.advanceTimersByTimeAsync(0);
    await first;
    port.silent.add("s1");
    port.addChild("s1", { frameId: "ad", text: "", elements: new Map(), hit: null });
    const read = driver.snapshot();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await read).toBe('(a part of the page could not be read)\n[e2] button "Details"');
  });

  it("a page that never answers ends the operation, and the next one still runs", async () => {
    vi.useFakeTimers();
    add(5, "Details");
    port.silent.add("");
    const stuck = expect(driver.snapshot()).rejects.toThrow("does not respond");
    await vi.advanceTimersByTimeAsync(21_000);
    await stuck;
    port.silent.clear();
    const next = driver.snapshot();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await next).toContain("Details");
  });

  it("closes a dialog without accepting it, and says so", async () => {
    add(5, "Delete");
    await driver.snapshot();
    port.before = ({ params }) => {
      if (params.type === "mousePressed") {
        port.emit("Page.javascriptDialogOpening", { type: "confirm" });
      }
    };
    await expect(click("e1")).rejects.toThrow("dialog");
    expect(port.sent.find(({ method }) => method === "Page.handleJavaScriptDialog")?.params).toEqual({ accept: false });
  });

  it("accepts dialogs when it is told to, but those that ask for a text, and goes on", async () => {
    const seen: unknown[] = [];
    driver = optioned({ onDialog: (dialog) => seen.push(dialog) });
    add(5, "Delete");
    await driver.snapshot();
    port.before = ({ params }) => {
      if (params.type === "mousePressed") {
        for (const type of ["confirm", "alert", "beforeunload", "prompt"]) {
          port.emit("Page.javascriptDialogOpening", { type, message: "Sure?", url: "https://main.example/" });
        }
      }
    };
    await click("e1");
    expect(port.sent.filter(({ method }) => method === "Page.handleJavaScriptDialog").map(({ params }) => params.accept)).toEqual([true, true, true, false]);
    expect(seen).toEqual(["confirm", "alert", "beforeunload", "prompt"].map((type) => ({ type, message: "Sure?" })));
  });

  it("fills a secret field with a test account only when told that it is one", async () => {
    addSecret(5, "Password", "");
    await driver.snapshot();
    const token = async (): Promise<string> => (await driver.inspect("e1"))?.token ?? "";
    expect(await driver.targetFor("e1")).toBeNull();
    expect(await driver.targetFor("e1", true)).toMatchObject({ role: "textbox", name: "Password" });
    await driver.type("e1", "text", await token(), true);
    const prepared = port.sent.filter(({ params }) => String(params.functionDeclaration).endsWith(".prepare(...args)}")).map(({ params }) => (params.arguments as unknown[]).slice(1));
    expect(prepared).toEqual([[{ value: "text" }, { value: true }]]);
  });

  it("a field filled with a test account is secret from then on", async () => {
    const field = add(5, "Email", { role: "textbox", value: "", facts: { ...BUTTON, tag: "input", inputType: "email" } });
    await driver.snapshot();
    await driver.type("e1", "client@example.test", (await driver.inspect("e1"))?.token ?? "", true);
    field.value = "client@example.test";
    port.main.text = "Signed in as client@example.test";
    expect(await driver.snapshot()).not.toContain("client@example.test");
    expect(await driver.readText()).not.toContain("client@example.test");
  });

  it("takes a wider picture when it is told to", async () => {
    driver = optioned({ screenshot: { width: 2560, chars: 1000 } });
    await driver.screenshot();
    expect(port.sent.find(({ method }) => method === "Page.captureScreenshot")?.params).toMatchObject({ clip: { width: 1000, scale: 1 } });
  });

  it("ends a page that opens dialogs in a loop, once, and counts again on the next page", async () => {
    await driver.snapshot();
    crashes = 0;
    const open = (count: number): void => {
      for (let i = 0; i < count; i++) {
        port.emit("Page.javascriptDialogOpening", { type: "alert" });
      }
    };
    open(20);
    expect(crashes).toBe(0);
    open(50);
    expect(crashes).toBe(1);
    expect(port.sent.filter(({ method }) => method === "Page.handleJavaScriptDialog")).toHaveLength(20);
    port.emit("Page.frameNavigated", { frame: { id: "main" } });
    open(20);
    expect(crashes).toBe(1);
  });

  it("does not wait for ever for a page that would not end", async () => {
    vi.useFakeTimers();
    add(5, "Details");
    const first = driver.snapshot();
    await vi.advanceTimersByTimeAsync(0);
    await first;
    crashed = new Promise(() => undefined);
    for (let i = 0; i < 30; i++) {
      port.emit("Page.javascriptDialogOpening", { type: "alert" });
    }
    let text = "";
    void driver.snapshot().then((read) => {
      text = read;
    });
    await vi.advanceTimersByTimeAsync(6000);
    expect(text).toContain("Details");
  });

  it("runs one operation at a time", async () => {
    add(5, "Details");
    await driver.snapshot();
    const [stale, text] = await Promise.all([driver.inspect("e1"), driver.snapshot(), driver.inspect("e1")]);
    expect(stale).not.toBeNull();
    expect(text).toBe('[e2] button "Details"');
  });

  it("a secret in a label is hidden, and the policy then asks", async () => {
    addSecret(5, "Password", "Buy");
    add(6, "Buy", { role: "tab" });
    await driver.snapshot();
    const inspected = await driver.inspect("e2");
    expect(inspected?.element.name).not.toContain("Buy");
    const facts = {
      kind: "click", pageUrl: "https://main.example/", targetUrl: null, element: inspected?.element ?? null, key: null, visitedOrigins: [],
      taintedOrigins: [], accounts: [], modelFlaggedSensitive: false, total: null, totalUnknown: true, request: null, input: null, place: "alone", allowLoopback: false,
    } as const;
    expect(decide(facts).verdict).toBe("ask");
  });

  it("does not read a page with too many fields", async () => {
    for (let id = 1; id <= 2001; id++) {
      add(id, "", { role: "textbox" });
    }
    await expect(driver.snapshot()).rejects.toThrow("too many fields");
    // Counted before any is read: a round trip for each would take seconds on a page that makes many.
    expect(port.sent.filter(({ method }) => method === "DOM.resolveNode")).toHaveLength(0);
  });

  it("an element that changed since it was inspected is not clicked", async () => {
    const element = add(5, "Show details");
    await driver.snapshot();
    const first = await driver.inspect("e1");
    const second = await driver.inspect("e1");
    element.name = "Buy now";
    // A new inspection does not renew what was approved before it.
    await driver.inspect("e1");
    await expect(driver.click("e1", first?.token ?? "")).rejects.toThrow("changed");
    element.name = "Show details";
    element.facts = { ...BUTTON, inForm: true };
    await expect(driver.click("e1", second?.token ?? "")).rejects.toThrow("changed");
    expect(port.inputs()).toEqual([]);
  });

  it("a ref from an older snapshot is stale", async () => {
    add(5, "Publish");
    await driver.snapshot();
    expect(await driver.snapshot()).toBe('[e2] button "Publish"');
    expect(await driver.inspect("e1")).toBeNull();
    await expect(click("e1")).rejects.toThrow("stale");
    expect(await driver.inspect("e2")).not.toBeNull();
    expect(port.inputs()).toEqual([]);
  });

  it("a ref whose node is gone is stale and click sends no input event", async () => {
    add(5, "Publish");
    await driver.snapshot();
    port.main.elements.clear();
    expect(await driver.inspect("e1")).toBeNull();
    await expect(click("e1")).rejects.toThrow("stale");
    expect(port.inputs()).toEqual([]);
  });

  it("a ref is stale after a navigation, even when the new page reuses the node number", async () => {
    add(5, "Publish");
    await driver.snapshot();
    port.generation++;
    add(5, "Delete everything");
    expect(await driver.inspect("e1")).toBeNull();
    await expect(click("e1")).rejects.toThrow("stale");
    expect(port.inputs()).toEqual([]);
  });

  it("a password value never appears", async () => {
    addSecret(5, "Password", "hunter22");
    add(6, "City", { role: "textbox", value: "Paris", facts: { ...BUTTON, tag: "input", inputType: "text" } });
    add(7, "Sign in with hunter22");
    port.main.text = "Your password is hunter22.";
    const text = await driver.snapshot();
    expect(text).toContain('value="Paris"');
    expect(text).not.toContain("hunter22");
    expect(await driver.readText()).toBe("Your password is •••.");
  });

  it("hides secret fields while the picture is taken, and only then", async () => {
    addSecret(5, "Password", "hunter22");
    expect(await driver.screenshot()).toBe("cG5n");
    const steps = port.sent.flatMap(({ method, params }) =>
      method === "Page.captureScreenshot" ? ["picture"] : (/\.((?:un)?mask)\(\.\.\.args/u.exec(String(params.functionDeclaration))?.[1] ?? []),
    );
    expect(steps).toEqual(["mask", "picture", "unmask"]);
    // 1000 CSS pixels are 2000 on this screen.
    expect(port.sent.find(({ method }) => method === "Page.captureScreenshot")?.params).toMatchObject({ clip: { width: 1000, scale: 0.64 } });

    port.failing.add(":Page.captureScreenshot");
    port.sent.length = 0;
    await expect(driver.screenshot()).rejects.toThrow();
    expect(port.sent.some(({ params }) => String(params.functionDeclaration).endsWith(".unmask(...args)}"))).toBe(true);
  });

  it("an element is unique only when no frame has its twin and all could be read", async () => {
    add(5, "Publish");
    await driver.snapshot();
    expect((await driver.inspect("e1"))?.element.unique).toBe(true);

    const frame: FakeFrame = { frameId: "ad", text: "Total 5", elements: new Map(), hit: null };
    port.main.text = "Total 9";
    port.addChild("s1", frame);
    expect(await driver.inspect("e1")).toMatchObject({ element: { unique: true }, pageText: "Total 9\nTotal 5", frameUrl: "https://main.example/" });
    add(8, "publish ", {}, frame);
    expect(await driver.inspect("e1")).toMatchObject({ element: { unique: false }, position: "1,2 (1 of 2)" });
    frame.elements.clear();
    port.failing.add("s1:Page.getFrameTree");
    expect(await driver.inspect("e1")).toMatchObject({ element: { unique: false }, pageText: null });
  });

  it("tells an element from its lookalikes, or that nothing does", async () => {
    add(5, "Publish");
    await driver.snapshot();
    expect((await driver.inspect("e1"))?.place).toBe("alone");
    port.main.text = "One";
    add(8, "Publish");
    const first = (await driver.inspect("e1"))?.place;
    expect(first).toMatchObject({ text: expect.stringContaining("1 of 2") as string });
    port.main.text = "Two";
    expect((await driver.inspect("e1"))?.place).not.toEqual(first);
    port.addChild("s1", { frameId: "ad", text: "", elements: new Map(), hit: null });
    port.failing.add("s1:Page.getFrameTree");
    expect((await driver.inspect("e1"))?.place).toBe("unknown");
  });

  it("types text without any key press", async () => {
    add(5, "Comment", { role: "textbox", facts: { ...BUTTON, tag: "textarea", inputType: null } });
    port.prepared = { insert: "a\nb" };
    await driver.snapshot();
    const token = async (): Promise<string> => (await driver.inspect("e1"))?.token ?? "";
    await driver.type("e1", "a\nb", await token());
    expect(port.inputs()).toEqual(["insertText"]);
    port.prepared = { error: "this field is secret" };
    await expect(driver.type("e1", "x", await token())).rejects.toThrow("secret");
    expect(port.inputs()).toEqual(["insertText"]);
  });

  it("presses a key only on the element that was inspected", async () => {
    add(5, "Search");
    add(6, "Pay");
    expect(await driver.inspectFocused()).toBeNull();
    await expect(driver.pressKey("Enter", null)).rejects.toThrow("not pressed");
    port.active = 5;
    await expect(driver.pressKey("Tab", null)).rejects.toThrow("moved");
    const search = await driver.inspectFocused();
    expect(search?.element.name).toBe("Search");
    port.active = 6;
    await expect(driver.pressKey("Enter", search?.token ?? "")).rejects.toThrow("moved");
    expect(port.inputs()).toEqual([]);

    await driver.pressKey("Enter", (await driver.inspectFocused())?.token ?? "");
    expect(port.inputs()).toEqual(["dispatchKeyEvent keyDown", "dispatchKeyEvent keyUp"]);
    await expect(driver.pressKey("F5", null)).rejects.toThrow("not allowed");
  });

  it("sends page and model text as arguments, never inside a function", async () => {
    add(5, "Color", { role: "combobox" });
    await driver.snapshot();
    await driver.select("e1", '");steal("', (await driver.inspect("e1"))?.token ?? "").catch(() => undefined);
    const calls = port.sent.filter(({ method }) => method === "Runtime.callFunctionOn");
    expect(calls.some(({ params }) => JSON.stringify(params.arguments).includes("steal"))).toBe(true);
    expect(calls.some(({ params }) => String(params.functionDeclaration).includes("steal"))).toBe(false);
  });

  it("opening a page forgets the refs and reports a blocked request", async () => {
    add(5, "Publish");
    await driver.snapshot();
    await expect(driver.open("https://blocked.example/")).rejects.toThrow("ERR_BLOCKED_BY_CLIENT");
    expect(loaded).toEqual(["https://blocked.example/"]);
    expect(await driver.inspect("e1")).toBeNull();
  });

  it("an element is found again under a new ref, and acted on like any other", async () => {
    add(5, "Publish");
    await driver.snapshot();
    const target = await driver.targetFor("e1");
    expect(target).toEqual({ role: "button", name: "Publish", within: [], frame: "https://main.example" });
    port.main.elements.clear();
    add(8, "Publish");
    const found = target === null ? "none" : await driver.find(target, 0);
    expect(found).toEqual({ ref: "e2" });
    expect(await driver.inspect("e1")).toBeNull();
    await click("e2");
    expect(port.inputs()).toContain("dispatchMouseEvent mousePressed");
  });

  it("describing an element leaves its token good", async () => {
    add(5, "Publish");
    await driver.snapshot();
    const token = (await driver.inspect("e1"))?.token ?? "";
    expect(await driver.targetFor("e1")).not.toBeNull();
    await driver.click("e1", token);
  });

  it("the focused element is described without a ref", async () => {
    add(5, "Publish");
    expect(await driver.targetFor(null)).toBeNull();
    port.active = 5;
    expect((await driver.targetFor(null))?.name).toBe("Publish");
  });

  it("twins, secrets and stale refs are not described", async () => {
    add(5, "Dup");
    add(6, "Dup");
    addSecret(7, "Password", "hunter2");
    add(8, "Say hunter2");
    await driver.snapshot();
    for (const ref of ["e1", "e3", "e4", "e99"]) {
      expect(await driver.targetFor(ref)).toBeNull();
    }
    const target = { role: "button", name: "Dup", within: [], frame: "https://main.example" };
    expect(await driver.find(target, 0)).toBe("many");
    expect(await driver.find({ ...target, name: "Other" }, 0)).toBe("none");
    expect(await driver.find({ ...target, frame: "https://other.example" }, 0)).toBe("none");
  });

  it("nothing is described or found alone in a page that is not read whole", async () => {
    add(5, "Pay");
    await driver.snapshot();
    port.addChild("s1", { frameId: "ad", text: "", elements: new Map(), hit: null });
    port.failing.add("s1:Accessibility.getFullAXTree");
    expect(await driver.targetFor("e1")).toBeNull();
    expect(await driver.find({ role: "button", name: "Pay", within: [], frame: "https://main.example" }, 0)).toBe("none");
  });

  it("a lookalike that loads right after the first one is seen", async () => {
    add(5, "Delete");
    let trees = 0;
    port.before = ({ method }) => {
      if (method === "Accessibility.getFullAXTree" && ++trees === 2) {
        add(6, "Delete");
      }
    };
    expect(await driver.find({ role: "button", name: "Delete", within: [], frame: "https://main.example" }, 0)).toBe("many");
  });

  it("a wait is never longer than 15 seconds, whatever is asked", async () => {
    vi.useFakeTimers();
    for (const asked of [1e9, Number.NaN]) {
      const start = Date.now();
      const waiting = driver.hasText("Never", asked);
      await vi.advanceTimersByTimeAsync(16_000);
      expect(await waiting).toBe(false);
      expect(Date.now() - start).toBeLessThanOrEqual(16_000);
    }
  });

  it("a text is found across line breaks, and its documents are noted", async () => {
    port.main.text = "Order\n  sent";
    port.addChild("s1", { frameId: "account", text: "", elements: new Map(), hit: null });
    expect(await driver.hasText("Order sent", 0)).toBe(true);
    expect(driver.sources()).toEqual(["https://main.example/", "https://account.example/"]);
    expect(await driver.hasText("Order lost", 0)).toBe(false);
    await expect(driver.hasText(" ", 0)).rejects.toThrow("no text");
  });

  it("a read-only ref is read, and never acted on", async () => {
    add(5, "Orders", { role: "table" });
    port.main.text = "Order 1";
    await driver.snapshot();
    const isRefused = async (ref: string): Promise<void> => {
      expect(await driver.readRegion(ref)).toBe("Order 1");
      // Before the user is asked about an action that would then be refused.
      await expect(driver.inspect(ref)).rejects.toThrow("only be read");
      await expect(driver.click(ref, "")).rejects.toThrow("only be read");
      await expect(driver.type(ref, "x", "")).rejects.toThrow("only be read");
      await expect(driver.select(ref, "x", "")).rejects.toThrow("only be read");
    };
    await isRefused("e1");
    expect(await driver.find({ role: "table", name: "Orders", within: [], frame: "https://main.example" }, 0)).toEqual({ ref: "e2" });
    await isRefused("e2");
    expect(port.inputs()).toEqual([]);
  });

  describe("an element found for a target", () => {
    const target = { role: "button", name: "Delete", within: [], frame: "https://main.example", row: "Order 1" };

    function addRow(name: string, id = 5): void {
      add(id + 100, "", { role: "row", children: [id + 101, id], box: [0, 0, 0, 0] });
      add(id + 101, name, { role: "StaticText", box: [0, 0, 0, 0] });
      add(id, "Delete");
    }

    async function found(): Promise<string> {
      const result = await driver.find(target, 0);
      return typeof result === "string" ? result : result.ref;
    }

    it("is clicked while it still is the only one", async () => {
      addRow("Order 1");
      await click(await found());
      expect(port.inputs()).toContain("dispatchMouseEvent mousePressed");
    });

    it("is not read when the page put another row in it meanwhile", async () => {
      addRow("Order 1");
      const ref = await found();
      expect(await driver.readRegion(ref)).toBe(port.main.text);
      addRow("Order 2");
      await expect(driver.readRegion(ref)).rejects.toThrow("changed");
    });

    it("is refused when its row changed before or after it was inspected", async () => {
      addRow("Order 1");
      const ref = await found();
      const token = (await driver.inspect(ref))?.token ?? "";
      addRow("Order 2");
      await expect(driver.inspect(ref)).rejects.toThrow("changed");
      await expect(driver.click(ref, token)).rejects.toThrow("changed");
      expect(port.inputs()).toEqual([]);
    });

    it("is refused when a second one came after it was inspected", async () => {
      addRow("Order 1");
      const ref = await found();
      const token = (await driver.inspect(ref))?.token ?? "";
      addRow("Order 1", 6);
      await expect(driver.select(ref, "x", token)).rejects.toThrow("changed");
    });

    it("is refused when its row changes as the pointer or the text comes", async () => {
      for (const act of [(ref: string, token: string) => driver.click(ref, token), (ref: string, token: string) => driver.type(ref, "x", token)]) {
        addRow("Order 1");
        port.sent.length = 0;
        const ref = await found();
        const token = (await driver.inspect(ref))?.token ?? "";
        port.before = ({ params }) => {
          if (String(params.functionDeclaration).endsWith(".guard(...args)}")) {
            addRow("Order 2");
          }
        };
        await expect(act(ref, token)).rejects.toThrow("changed");
        port.before = () => undefined;
        expect(port.inputs().filter((input) => !input.endsWith("mouseMoved"))).toEqual([]);
      }
    });

    it("the cells of its row are told", async () => {
      add(105, "", { role: "row", children: [106, 107] });
      add(106, "", { role: "cell", children: [108] });
      add(107, "", { role: "cell", children: [5] });
      add(108, "Order 1", { role: "StaticText" });
      add(5, "Delete");
      expect(await driver.rowCells(await found())).toEqual([{ column: "0", text: "Order 1", isUnique: true }]);
      expect(await driver.rowCells("e99")).toEqual([]);
      port.active = 5;
      expect(await driver.rowCells(null)).toEqual([{ column: "0", text: "Order 1", isUnique: true }]);
    });
  });

  it("a choice that fails in the page may have been made", async () => {
    add(5, "Size", { role: "combobox" });
    await driver.snapshot();
    const token = (await driver.inspect("e1"))?.token ?? "";
    port.before = ({ params }) => {
      if (String(params.functionDeclaration).endsWith(".choose(...args)}")) {
        port.generation += 1; // Choosing led to another page.
      }
    };
    const error = await driver.select("e1", "M", token).then(() => null, (failure: unknown) => failure);
    expect(mayHaveHappened(error)).toBe(true);
  });

  it("a page that is still loading after its time may open all the same", async () => {
    vi.useFakeTimers();
    const failure = driver.open("https://slow.example/").then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(mayHaveHappened(await failure)).toBe(true);
  });

  it("a wait for a text ends when it is aborted", async () => {
    const end = new AbortController();
    const reads = (): number => port.sent.filter(({ params }) => String(params.functionDeclaration).endsWith(".text(...args)}")).length;
    const waiting = driver.hasText("Never", 15_000, end.signal);
    await vi.waitFor(() => {
      expect(reads()).toBeGreaterThan(0);
    });
    end.abort();
    const since = Date.now();
    expect(await waiting).toBe(false);
    expect(Date.now() - since).toBeLessThan(1000);
  });

  it("a page that does not answer a wait or a read did nothing", async () => {
    vi.useFakeTimers();
    add(5, "Orders", { role: "table" });
    await driver.snapshot();
    port.silent.add("");
    for (const wait of [
      () => driver.hasPasswordField(),
      () => driver.targetFor("e1"),
      () => driver.readRegion("e1"),
      () => driver.hasText("Go", 0),
      () => driver.find({ role: "button", name: "Go", within: [], frame: "https://main.example" }, 0), // Forgets the refs.
    ]) {
      const failure = wait().then(() => null, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      const error = await failure;
      expect(error).toMatchObject({ message: "the page does not respond" });
      expect(mayHaveHappened(error)).toBe(false);
    }
  });

  it("a region is read without secrets, and its documents are noted", async () => {
    add(5, "Orders", { role: "tab" });
    addSecret(6, "Password", "hunter2");
    port.main.text = "Code hunter2";
    await driver.snapshot();
    expect(await driver.readRegion("e1")).toBe("Code •••");
    expect(driver.sources()).toEqual(["https://main.example/"]);
    await expect(driver.readRegion("e99")).rejects.toThrow("stale");
  });
});
