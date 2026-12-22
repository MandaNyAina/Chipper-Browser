import { beforeEach, describe, expect, it } from "vitest";
import type { AxNode } from "../../shared/ax-snapshot";
import { CdpDriver, type DebuggerPort } from "./driver";
import type { DomFacts } from "./page-library";

const BUTTON: DomFacts = { tag: "button", inputType: "button", href: null, inForm: false, searchField: false, secret: false, expandable: false };

interface FakeElement {
  role: string;
  name: string;
  value?: string;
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
  /** Runs before a command is answered. */
  before: (sent: Sent) => void = () => undefined;
  private listener: (method: string, params: unknown, sessionId: string) => void = () => undefined;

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
    this.listener = listener;
  }

  inputs(): string[] {
    return this.sent.filter(({ method }) => method.startsWith("Input.")).map(({ method, params }) => `${method.slice(6)} ${typeof params.type === "string" ? params.type : ""}`.trim());
  }

  send(method: string, params: object = {}, sessionId = ""): Promise<unknown> {
    const sent = { method, params: params as Record<string, unknown>, sessionId };
    this.sent.push(sent);
    this.before(sent);
    return this.failing.has(`${sessionId}:${method}`) ? Promise.reject(new Error("failed")) : Promise.resolve().then(() => this.answer(sent));
  }

  private node(sessionId: string, id: number): AxNode {
    const element = this.frame(sessionId).elements.get(id);
    if (element === undefined) {
      throw new Error("No node with given id found");
    }
    const { role, name, value } = element;
    return { nodeId: String(id), backendDOMNodeId: id, role: { value: role }, name: { value: name }, ...(value === undefined ? {} : { value: { value } }) };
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
    const operation = /\)\(\)\.(\w+)\(\.\.\.args\)\}$/u.exec(String(params.functionDeclaration))?.[1];
    const args = params.arguments as { objectId?: string; value?: unknown }[];
    const id = args[0]?.objectId === undefined ? 0 : this.idOf(args[0].objectId);
    const element = frame.elements.get(id);
    switch (operation) {
      case "facts":
        return { result: { value: element?.facts ?? null } };
      case "field":
        return { result: { value: element === undefined ? null : { secret: element.facts.secret, value: element.value ?? "" } } };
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
      case "mask":
        return { result: { value: "color: red" } };
      case "address":
        return { result: { value: `https://${frame.frameId}.example/` } };
      case "place":
        return { result: { value: "1,2" } };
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

  function add(id: number, name: string, more: Partial<FakeElement> = {}, frame = port.main): FakeElement {
    const element: FakeElement = { role: "button", name, facts: BUTTON, box: [10, 20, 100, 40], ...more };
    frame.elements.set(id, element);
    return element;
  }

  function addSecret(id: number, name: string, value: string): void {
    add(id, name, { role: "textbox", value, facts: { ...BUTTON, tag: "input", inputType: "password", secret: true } });
  }

  beforeEach(() => {
    port = new FakePort();
    driver = new CdpDriver(port, {
      load: (url) => {
        loaded.push(url);
        return url.includes("blocked") ? Promise.reject(new Error("ERR_BLOCKED_BY_CLIENT")) : Promise.resolve();
      },
      url: () => "https://main.example/",
      title: () => "Title",
    });
  });

  it("click sends press and release at the centre of the box", async () => {
    add(5, "Publish");
    expect(await driver.snapshot()).toBe('[e1] button "Publish"');
    await driver.click("e1");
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
    await driver.click("e1");
    const press = port.sent.find(({ params }) => params.type === "mousePressed");
    // The frame shows its 1000x800 viewport in a box of 500x400 at (100, 200).
    expect(press).toMatchObject({ sessionId: "", params: { x: 130, y: 220 } });

    port.sent.length = 0;
    port.main.hit = 7;
    await expect(driver.click("e1")).rejects.toThrow("covers");
    expect(port.inputs()).toEqual([]);
  });

  it("a covered element is not clicked", async () => {
    add(5, "Show details");
    await driver.snapshot();
    add(6, "Buy");
    port.main.hit = 6;
    await expect(driver.click("e1")).rejects.toThrow("covers");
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
    await expect(driver.click("e1")).rejects.toThrow();
    expect(port.inputs()).toEqual(["dispatchMouseEvent mouseMoved"]);
  });

  it("a press that the guard stopped is reported", async () => {
    add(5, "Show details");
    await driver.snapshot();
    port.guard = "stray";
    await expect(driver.click("e1")).rejects.toThrow("nothing was clicked");
  });

  it("an element that changed since it was inspected is not clicked", async () => {
    const element = add(5, "Show details");
    await driver.snapshot();
    await driver.inspect("e1");
    element.name = "Buy now";
    await expect(driver.click("e1")).rejects.toThrow("changed");
    element.name = "Show details";
    element.facts = { ...BUTTON, inForm: true };
    await expect(driver.click("e1")).rejects.toThrow("changed");
    expect(port.inputs()).toEqual([]);
  });

  it("a ref from an older snapshot is stale", async () => {
    add(5, "Publish");
    await driver.snapshot();
    expect(await driver.snapshot()).toBe('[e2] button "Publish"');
    expect(await driver.inspect("e1")).toBeNull();
    await expect(driver.click("e1")).rejects.toThrow("stale");
    expect(await driver.inspect("e2")).not.toBeNull();
    expect(port.inputs()).toEqual([]);
  });

  it("a ref whose node is gone is stale and click sends no input event", async () => {
    add(5, "Publish");
    await driver.snapshot();
    port.main.elements.clear();
    expect(await driver.inspect("e1")).toBeNull();
    await expect(driver.click("e1")).rejects.toThrow("stale");
    expect(port.inputs()).toEqual([]);
  });

  it("a ref is stale after a navigation, even when the new page reuses the node number", async () => {
    add(5, "Publish");
    await driver.snapshot();
    port.generation++;
    add(5, "Delete everything");
    expect(await driver.inspect("e1")).toBeNull();
    await expect(driver.click("e1")).rejects.toThrow("stale");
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
    expect(await driver.inspect("e1")).toMatchObject({ element: { unique: false }, pageText: "" });
  });

  it("types text without any key press", async () => {
    add(5, "Comment", { role: "textbox", facts: { ...BUTTON, tag: "textarea", inputType: null } });
    port.prepared = { insert: "a\nb" };
    await driver.snapshot();
    await driver.type("e1", "a\nb");
    expect(port.inputs()).toEqual(["insertText"]);
    port.prepared = { error: "this field is secret" };
    await expect(driver.type("e1", "x")).rejects.toThrow("secret");
    expect(port.inputs()).toEqual(["insertText"]);
  });

  it("presses a key only on the element that was inspected", async () => {
    add(5, "Search");
    add(6, "Pay");
    expect(await driver.inspectFocused()).toBeNull();
    port.active = 5;
    await expect(driver.pressKey("Enter")).rejects.toThrow("moved");
    expect((await driver.inspectFocused())?.element.name).toBe("Search");
    port.active = 6;
    await expect(driver.pressKey("Enter")).rejects.toThrow("moved");
    expect(port.inputs()).toEqual([]);

    await driver.inspectFocused();
    await driver.pressKey("Enter");
    expect(port.inputs()).toEqual(["dispatchKeyEvent keyDown", "dispatchKeyEvent keyUp"]);
    await expect(driver.pressKey("F5")).rejects.toThrow("not allowed");
  });

  it("sends page and model text as arguments, never inside a function", async () => {
    add(5, "Color", { role: "combobox" });
    await driver.snapshot();
    await driver.select("e1", '");steal("').catch(() => undefined);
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
});
