/**
 * Drives the agent's tab over the DevTools protocol: what is on the page, and clicks and keys that
 * are real input, not scripts.
 *
 * The page is hostile. What this file says about an element decides whether the user is asked
 * before the agent acts on it (`shared/agent-policy`), so it is read from the DOM in a world the
 * page cannot reach (`page-library`), again right before acting, and an action that would land on
 * anything else is stopped. Refs only name elements of the latest snapshot.
 */

import type { ElementFacts } from "../../shared/agent-types";
import { type AxNode, type AxRef, buildSnapshot, MAX_PAGE_TEXT_CHARS, nameOf, propertyOf, roleOf } from "../../shared/ax-snapshot";
import { clipText, plainWords } from "../../shared/text";
import { type DebuggerPort, type Frame, FrameTracker, type Handle, PageTimeoutError } from "./frames";
import type { DomFacts } from "./page-library";

export type { DebuggerPort } from "./frames";

/** An element, for the policy and for the user. */
export interface Inspected {
  readonly element: ElementFacts;
  /** Where it is in its document, and which of its lookalikes it is: `120,340 (1 of 2)`. */
  readonly position: string;
  /**
   * The text of the whole page, frames included, to read a total from. Empty when it could not
   * be read whole: a second total may be in what is missing.
   */
  readonly pageText: string;
  /**
   * The address of the document the element is in. In a frame of another site, what is typed or
   * clicked goes there, not to the site of the tab.
   */
  readonly frameUrl: string;
}

export interface BrowserDriver {
  currentUrl(): string;
  title(): string;
  /** Fails when the request is blocked. */
  open(url: string): Promise<void>;
  snapshot(): Promise<string>;
  readText(): Promise<string>;
  /** `null`: the ref is stale. */
  inspect(ref: string): Promise<Inspected | null>;
  /** The element that gets the keys, or `null` when none has the focus. */
  inspectFocused(): Promise<Inspected | null>;
  click(ref: string): Promise<void>;
  type(ref: string, text: string): Promise<void>;
  select(ref: string, value: string): Promise<void>;
  pressKey(key: string): Promise<void>;
  scroll(direction: "up" | "down"): Promise<void>;
  goBack(): Promise<void>;
  /** A PNG in base64, at most {@link MAX_SCREENSHOT_WIDTH} pixels wide. */
  screenshot(): Promise<string>;
}

export interface Navigation {
  load(url: string): Promise<void>;
  url(): string;
  title(): string;
}

export const MAX_SCREENSHOT_WIDTH = 1280;
/** A message to the agent holds 4 MiB, picture included. */
const MAX_SCREENSHOT_CHARS = 3_500_000;
/** Most text read to find a total. Over it, no total is given. */
const MAX_TOTAL_TEXT_CHARS = 1_000_000;
/** Shorter secrets would blank half the page. */
const MIN_REDACTED_CHARS = 3;
const BACK_TIMEOUT_MS = 10_000;
const BACK_POLL_MS = 100;
const MAX_BOXES = 5;
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 300;

const STALE = "this ref is stale: take a new snapshot";
const CHANGED = "the element changed since it was checked: take a new snapshot";
const COVERED = "another element covers this one: nothing was clicked";

const POINTER_EVENTS = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick"];
const TEXT_EVENTS = ["beforeinput"];
/** Not `keyup`: after Tab it belongs to the next element. */
const KEY_EVENTS = ["keydown", "keypress"];

/** Key codes, and what macOS makes of the keys that move: Chromium leaves that to the system. */
const KEYS: ReadonlyMap<string, { readonly code: number; readonly command?: string }> = new Map([
  ["Enter", { code: 13 }],
  ["Tab", { code: 9 }],
  ["Escape", { code: 27 }],
  ["ArrowUp", { code: 38, command: "moveUp" }],
  ["ArrowDown", { code: 40, command: "moveDown" }],
  ["ArrowLeft", { code: 37, command: "moveLeft" }],
  ["ArrowRight", { code: 39, command: "moveRight" }],
  ["PageUp", { code: 33 }],
  ["PageDown", { code: 34 }],
]);

/** Inputs that never hold text a person typed. */
const VALUELESS: ReadonlySet<string> = new Set(["button", "submit", "reset", "image", "checkbox", "radio", "hidden", "file", "range", "color"]);

interface History {
  readonly currentIndex: number;
  readonly entries: readonly { readonly id: number; readonly url: string }[];
}

interface Point {
  readonly x: number;
  readonly y: number;
}

interface DomNode {
  readonly backendNodeId: number;
  readonly nodeName: string;
  readonly frameId?: string;
  readonly attributes?: readonly string[];
  readonly children?: readonly DomNode[];
  readonly shadowRoots?: readonly DomNode[];
  readonly contentDocument?: DomNode;
}

/** An element found again, in the frame it was seen in. */
interface Located {
  readonly frame: Frame;
  readonly handle: Handle;
  readonly backendNodeId: number;
}

interface Field extends Located {
  readonly secret: boolean;
  readonly value: string;
}

function keyOf(sessionId: string, backendNodeId: number): string {
  return `${sessionId}/${String(backendNodeId)}`;
}

/** Labels that a person reads as the same one count as the same. */
function sameLabel(name: string): string {
  return plainWords(name).join(" ") || name.trim();
}

export class CdpDriver implements BrowserDriver {
  private readonly tracker: FrameTracker;
  /** The frames of the latest snapshot: a ref is only looked up in the documents it was made from. */
  private frames: readonly Frame[] = [];
  private refs: ReadonlyMap<string, AxRef> = new Map();
  /** Never reused, so an old ref cannot name an element of a new snapshot. */
  private nextRef = 1;
  /** What was last said of each ref; an action on something else is refused. */
  private readonly checked = new Map<string, string>();
  /** The element `inspectFocused` described; `null` for none, `undefined` before any call. */
  private focused: { readonly at: Located; readonly facts: string } | null | undefined;

  constructor(
    port: DebuggerPort,
    private readonly navigation: Navigation,
  ) {
    this.tracker = new FrameTracker(port);
  }

  currentUrl(): string {
    return this.navigation.url();
  }

  title(): string {
    return this.navigation.title();
  }

  async open(url: string): Promise<void> {
    this.forget();
    await this.navigation.load(url);
  }

  async snapshot(): Promise<string> {
    return this.settled(() => this.takeSnapshot());
  }

  private async takeSnapshot(): Promise<string> {
    this.forget();
    await this.tracker.release();
    const { list } = await this.tracker.frames();
    const nodes = (await this.trees(list)).nodes;
    // After the tree: a field that became secret meanwhile is seen as such.
    const fields = await this.fields(list);
    const redact = redactor([...fields.values()]);
    const readable = nodes.map((node): AxNode => {
      const field = fields.get(keyOf(node.sessionId ?? "", node.backendDOMNodeId ?? -1));
      return {
        ...node,
        name: { value: redact(nameOf(node)) },
        ...(node.value === undefined ? {} : { value: { value: redact(String(node.value.value)) } }),
        readable: field?.secret === false,
        secret: field?.secret === true,
      };
    });
    const { text, refs } = buildSnapshot(readable, this.nextRef);
    this.nextRef += refs.size;
    this.frames = list;
    this.refs = refs;
    return text;
  }

  async readText(): Promise<string> {
    return this.settled(async () => {
      const { list } = await this.tracker.frames();
      const redact = redactor([...(await this.fields(list)).values()]);
      // Read past the limit, so that a secret cut by it is still recognised.
      const { text } = await this.textOf(list, MAX_TOTAL_TEXT_CHARS);
      return clipText(redact(text), MAX_PAGE_TEXT_CHARS);
    });
  }

  /** Reads again when the page was being replaced, as it is right after a click. */
  private async settled<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        if (error instanceof PageTimeoutError || attempt === READ_ATTEMPTS) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
      }
    }
  }

  async inspect(ref: string): Promise<Inspected | null> {
    const at = await this.locate(ref);
    if (at === null) {
      return null;
    }
    const inspected = await this.describe(at);
    if (inspected === null) {
      return null;
    }
    this.checked.set(ref, inspected.facts);
    return inspected.result;
  }

  async inspectFocused(): Promise<Inspected | null> {
    this.focused = undefined;
    const at = await this.findFocused();
    if (at === null) {
      this.focused = null;
      return null;
    }
    const inspected = await this.describe(at);
    if (inspected === null) {
      throw new Error("the focus moved: try again");
    }
    this.focused = { at, facts: inspected.facts };
    return inspected.result;
  }

  async click(ref: string): Promise<void> {
    const at = await this.require(ref);
    if (await this.tracker.call(at.frame, "disabled", at.handle)) {
      throw new Error("the element is disabled");
    }
    await this.tracker.send("DOM.scrollIntoViewIfNeeded", { objectId: at.handle.objectId }, at.frame.sessionId);
    await this.tracker.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...(await this.clickPoint(at)) });
    // The page saw the pointer come: everything is checked again.
    await this.ensureUnchanged(ref, at);
    const point = await this.clickPoint(at);
    const seen = await this.guarded(at, POINTER_EVENTS, async () => {
      const press = { ...point, button: "left", clickCount: 1 };
      await this.tracker.send("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...press });
      await this.tracker.send("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...press });
    });
    if (seen === "stray") {
      throw new Error(COVERED);
    }
    if (seen === "none") {
      throw new Error("the click did not reach the element: nothing was clicked");
    }
  }

  async type(ref: string, text: string): Promise<void> {
    const at = await this.require(ref);
    const sent = { text: false };
    const seen = await this.guarded(at, TEXT_EVENTS, async () => {
      const prepared = await this.tracker.call(at.frame, "prepare", at.handle, text);
      if ("error" in prepared) {
        throw new Error(prepared.error);
      }
      if ("insert" in prepared) {
        // Text, never keys: a line break in it cannot send a form.
        await this.tracker.send("Input.insertText", { text: prepared.insert });
        sent.text = true;
      }
    });
    if (seen === "stray") {
      throw new Error("the focus moved to another element: nothing was typed");
    }
    if (sent.text && seen === "none") {
      throw new Error("the text did not reach the field");
    }
  }

  async select(ref: string, value: string): Promise<void> {
    const at = await this.require(ref);
    const failure = await this.tracker.call(at.frame, "choose", at.handle, value);
    if (failure !== null) {
      throw new Error(failure);
    }
  }

  async pressKey(key: string): Promise<void> {
    const known = KEYS.get(key);
    if (known === undefined) {
      throw new Error("this key is not allowed");
    }
    const checked = this.focused;
    this.focused = undefined;
    const now = await this.findFocused();
    if (checked !== undefined) {
      const same =
        checked === null || now === null
          ? checked === now
          : now.backendNodeId === checked.at.backendNodeId &&
            now.frame.frameId === checked.at.frame.frameId &&
            // The handle dies with its document: this also tells a new page from the old one.
            (await this.factsOf(checked.at)) === checked.facts;
      if (!same) {
        throw new Error("the focus moved since it was checked: nothing was pressed");
      }
    }
    const { code, command } = known;
    const event = { key, code: key, windowsVirtualKeyCode: code };
    const seen = await this.guarded(now, KEY_EVENTS, async () => {
      await this.tracker.send(
        "Input.dispatchKeyEvent",
        key === "Enter" ? { type: "keyDown", ...event, text: "\r", unmodifiedText: "\r" } : { type: "rawKeyDown", ...event, commands: command === undefined ? [] : [command] },
      );
      await this.tracker.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
    });
    if (seen === "stray") {
      throw new Error("the focus moved: nothing was pressed");
    }
  }

  async scroll(direction: "up" | "down"): Promise<void> {
    const { list } = await this.tracker.frames();
    // What is in the middle of the page, down to the innermost frame there.
    const path: { readonly frame: Frame; readonly middle: Handle | null }[] = [];
    for (let frame: Frame | undefined = this.rootOf(list); frame !== undefined && path.length < list.length; ) {
      const middle = await this.tracker.find(frame, "middle");
      path.push({ frame, middle });
      const inner: string | undefined = middle === null ? undefined : (await this.tracker.describe(frame, middle)).frameId;
      frame = inner === frame.frameId ? undefined : list.find((one) => one.frameId === inner);
    }
    // Not a wheel event: its scrolling is animated, and nothing moves while the tab is hidden.
    for (const { frame, middle } of path.reverse()) {
      if (await this.tracker.call(frame, "scroll", middle, direction === "down")) {
        return;
      }
    }
  }

  async goBack(): Promise<void> {
    const { currentIndex, entries } = await this.tracker.send<History>("Page.getNavigationHistory");
    const previous = entries[currentIndex - 1];
    if (previous === undefined || !/^https?:/iu.test(previous.url)) {
      throw new Error("there is no page to go back to");
    }
    this.forget();
    const before = await this.shownDocument();
    await this.tracker.send("Page.navigateToHistoryEntry", { entryId: previous.id });
    const deadline = Date.now() + BACK_TIMEOUT_MS;
    // The history already shows the entry while it loads, so the document itself is watched.
    for (;;) {
      const now = await this.shownDocument();
      if (now.url === previous.url && (now.loaderId !== before.loaderId || before.url !== previous.url)) {
        return;
      }
      if (Date.now() > deadline) {
        throw new Error("the previous page did not open");
      }
      await new Promise((resolve) => setTimeout(resolve, BACK_POLL_MS));
    }
  }

  async screenshot(): Promise<string> {
    const { list, complete } = await this.tracker.frames();
    if (!complete) {
      throw new Error("a part of the page could not be checked for secret fields: try again");
    }
    const root = this.rootOf(list);
    const view = await this.tracker.call(root, "viewport");
    const masked: { readonly field: Field; readonly before: string }[] = [];
    try {
      for (const field of (await this.fields(list, true)).values()) {
        if (field.secret) {
          const before = await this.tracker.call(field.frame, "mask", field.handle);
          if (before === null) {
            throw new Error("a secret field could not be hidden");
          }
          masked.push({ field, before });
        }
      }
      // The picture has `scale` pixels per CSS pixel on this screen.
      let scale = Math.min(1, MAX_SCREENSHOT_WIDTH / (view.width * view.scale));
      for (;;) {
        const clip = { x: view.scrollX, y: view.scrollY, width: view.width, height: view.height, scale };
        const { data } = await this.tracker.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip });
        if (data.length <= MAX_SCREENSHOT_CHARS) {
          return data;
        }
        scale /= 2;
      }
    } finally {
      await Promise.allSettled(masked.map(({ field, before }) => this.tracker.call(field.frame, "unmask", field.handle, before)));
    }
  }

  private async shownDocument(): Promise<{ readonly url: string; readonly loaderId: string }> {
    interface Shown {
      readonly url: string;
      readonly urlFragment?: string;
      readonly unreachableUrl?: string;
      readonly loaderId: string;
    }
    const { frameTree } = await this.tracker.send<{ frameTree: { frame: Shown } }>("Page.getFrameTree");
    const { url, urlFragment = "", unreachableUrl, loaderId } = frameTree.frame;
    return { url: unreachableUrl ?? url + urlFragment, loaderId };
  }

  private forget(): void {
    this.refs = new Map();
    this.frames = [];
    this.checked.clear();
    this.focused = undefined;
  }

  private rootOf(frames: readonly Frame[]): Frame {
    const root = frames.find((frame) => frame.sessionId === "" && frame.isSessionRoot);
    if (root === undefined) {
      throw new Error("the page could not be examined");
    }
    return root;
  }

  /** The element of a ref, or `null` when it, its page or its snapshot is gone. */
  private async locate(ref: string): Promise<Located | null> {
    const target = this.refs.get(ref);
    const frame = this.frames.find((one) => one.frameId === target?.frameId && one.sessionId === target.sessionId);
    if (target === undefined || frame === undefined) {
      return null;
    }
    const handle = await this.tracker.resolve(frame, target.backendNodeId);
    if (handle === null) {
      return null;
    }
    const at = { frame, handle, backendNodeId: target.backendNodeId };
    return (await this.domFacts(at)) === null ? null : at;
  }

  /** The element of a ref, unchanged since `inspect` described it. */
  private async require(ref: string): Promise<Located> {
    const at = await this.locate(ref);
    if (at === null) {
      throw new Error(STALE);
    }
    await this.ensureUnchanged(ref, at);
    return at;
  }

  private async ensureUnchanged(ref: string, at: Located): Promise<void> {
    const facts = await this.factsOf(at);
    if (facts === null) {
      throw new Error(STALE);
    }
    const checked = this.checked.get(ref);
    if (checked !== undefined && checked !== facts) {
      throw new Error(CHANGED);
    }
  }

  private async domFacts(at: Located): Promise<DomFacts | null> {
    try {
      return await this.tracker.call(at.frame, "facts", at.handle);
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        throw error;
      }
      return null; // The document of the handle is gone.
    }
  }

  /** Everything the policy may decide on, but what depends on the rest of the page. */
  private async factsOf(at: Located): Promise<string | null> {
    const dom = await this.domFacts(at);
    if (dom === null) {
      return null;
    }
    const { nodes } = await this.tracker.send<{ nodes: readonly AxNode[] }>(
      "Accessibility.getPartialAXTree",
      { objectId: at.handle.objectId, fetchRelatives: false },
      at.frame.sessionId,
    );
    const node = nodes.find((one) => one.backendDOMNodeId === at.backendNodeId);
    return factsText(dom, node);
  }

  private async describe(at: Located): Promise<{ readonly result: Inspected; readonly facts: string } | null> {
    const { list, complete } = await this.tracker.frames();
    const trees = await this.trees(list);
    const dom = await this.domFacts(at);
    if (dom === null) {
      return null;
    }
    const node = trees.nodes.find((one) => one.sessionId === at.frame.sessionId && one.backendDOMNodeId === at.backendNodeId && one.ignored !== true);
    const role = node === undefined ? "" : roleOf(node);
    const name = node === undefined ? "" : nameOf(node);
    const label = sameLabel(name);
    const twins = trees.nodes.filter((one) => one.ignored !== true && roleOf(one) === role && sameLabel(nameOf(one)) === label);
    const whole = complete && trees.complete;
    const text = await this.textOf(list, MAX_TOTAL_TEXT_CHARS);
    const place = await this.tracker.call(at.frame, "place", at.handle);
    const index = node === undefined ? 0 : twins.indexOf(node) + 1;
    return {
      facts: factsText(dom, node),
      result: {
        element: { role, name, ...dom, unique: whole && node !== undefined && twins.length === 1 },
        position: `${place} (${String(index)} of ${String(twins.length)})`,
        pageText: complete && text.complete ? text.text : "",
        frameUrl: await this.tracker.call(at.frame, "address"),
      },
    };
  }

  /** The accessibility trees of all frames, each node with the frame it is in. */
  private async trees(frames: readonly Frame[]): Promise<{ readonly nodes: readonly AxNode[]; readonly complete: boolean }> {
    const all: AxNode[] = [];
    let complete = true;
    for (const frame of frames) {
      const { frameId, sessionId } = frame;
      try {
        const { nodes } = await this.tracker.send<{ nodes: readonly AxNode[] }>("Accessibility.getFullAXTree", { frameId }, sessionId);
        const id = (nodeId: string): string => `${sessionId}/${frameId}/${nodeId}`;
        for (const { parentId, ...node } of nodes) {
          all.push({
            ...node,
            nodeId: id(node.nodeId),
            ...(parentId === undefined ? {} : { parentId: id(parentId) }),
            childIds: (node.childIds ?? []).map(id),
            frameId,
            sessionId,
          });
        }
      } catch (error) {
        if (frame.isSessionRoot && sessionId === "") {
          throw error;
        }
        complete = false;
      }
    }
    return { nodes: all, complete };
  }

  private async textOf(frames: readonly Frame[], limit: number): Promise<{ readonly text: string; readonly complete: boolean }> {
    const texts: string[] = [];
    let complete = true;
    let left = limit;
    for (const frame of frames) {
      try {
        const read = await this.tracker.call(frame, "text", left);
        complete &&= read.complete;
        left -= read.text.length;
        if (read.text !== "") {
          texts.push(read.text);
        }
      } catch (error) {
        if (frame.isSessionRoot && frame.sessionId === "") {
          throw error;
        }
        complete = false;
      }
    }
    return { text: texts.join("\n"), complete };
  }

  /**
   * The fields that hold typed text, in every frame and shadow root, closed ones included. With
   * `strict`, fails when one is in a frame that appeared meanwhile.
   */
  private async fields(frames: readonly Frame[], strict = false): Promise<ReadonlyMap<string, Field>> {
    const found = new Map<string, Field>();
    for (const root of frames.filter((frame) => frame.isSessionRoot)) {
      const { sessionId } = root;
      const document = await this.tracker.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, sessionId);
      const stack: { readonly node: DomNode; readonly frameId: string }[] = [{ node: document.root, frameId: root.frameId }];
      for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
        const { node, frameId } = item;
        for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
          stack.push({ node: child, frameId });
        }
        if (node.contentDocument !== undefined) {
          stack.push({ node: node.contentDocument, frameId: node.frameId ?? "" });
        }
        if (!holdsText(node)) {
          continue;
        }
        const frame = frames.find((one) => one.sessionId === sessionId && one.frameId === frameId);
        if (frame === undefined && strict) {
          throw new Error("the page is changing: try again");
        }
        const handle = frame === undefined ? null : await this.tracker.resolve(frame, node.backendNodeId);
        if (frame === undefined || handle === null) {
          continue; // Removed meanwhile; its value is not shown, as it was not checked.
        }
        const state = await this.tracker.call(frame, "field", handle);
        if (state !== null) {
          found.set(keyOf(sessionId, node.backendNodeId), { frame, handle, backendNodeId: node.backendNodeId, ...state });
        }
      }
    }
    return found;
  }

  private async findFocused(): Promise<Located | null> {
    const { list } = await this.tracker.frames();
    let frame = this.rootOf(list);
    // Down from frame to frame; the list bounds it.
    for (let depth = 0; depth <= list.length; depth++) {
      const handle = await this.tracker.find(frame, "active");
      if (handle === null) {
        // In a frame nothing has the focus in, keys go to that frame, not to the page.
        if (depth > 0) {
          throw new Error("the focus is in a frame, on no element");
        }
        return null;
      }
      const { backendNodeId, frameId } = await this.tracker.describe(frame, handle);
      const inner = list.find((one) => one.frameId === frameId);
      if (inner === undefined || frameId === frame.frameId) {
        if (frameId !== undefined && frameId !== frame.frameId) {
          throw new Error("the focus is in a frame that cannot be examined");
        }
        return this.throughClosedRoot({ frame, handle, backendNodeId });
      }
      frame = inner;
    }
    throw new Error("the focused element cannot be found");
  }

  /** The page only tells the host of a closed shadow root; the accessibility tree tells the element. */
  private async throughClosedRoot(at: Located): Promise<Located> {
    const { nodes } = await this.trees([at.frame]).catch(() => ({ nodes: [] as readonly AxNode[] }));
    for (const node of nodes) {
      if (propertyOf(node, "focused") === true && node.backendDOMNodeId !== undefined && node.backendDOMNodeId !== at.backendNodeId) {
        const handle = await this.tracker.resolve(at.frame, node.backendDOMNodeId);
        if (handle !== null && (await this.tracker.call(at.frame, "hides", at.handle, handle).catch(() => false))) {
          return { frame: at.frame, handle, backendNodeId: node.backendDOMNodeId };
        }
      }
    }
    return at;
  }

  /**
   * Where to click, in the page's coordinates: the centre of the element, or of its label when a
   * drawn checkbox hides the real one. Fails when anything else is there.
   */
  private async clickPoint(at: Located): Promise<Point> {
    const { frame } = at;
    const label = await this.tracker.find(frame, "label", at.handle);
    for (const handle of label === null ? [at.handle] : [at.handle, label]) {
      for (const local of await this.centresOf(frame, handle)) {
        const point = (await this.isHit(at, local)) ? await this.toPage(frame, local) : null;
        if (point !== null) {
          return point;
        }
      }
    }
    throw new Error(COVERED);
  }

  /** The centre of the visible part of each box of an element, in its session's viewport. */
  private async centresOf(frame: Frame, handle: Handle): Promise<readonly Point[]> {
    let quads: readonly (readonly number[])[];
    try {
      ({ quads } = await this.tracker.send<{ quads: number[][] }>("DOM.getContentQuads", { objectId: handle.objectId }, frame.sessionId));
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        throw error;
      }
      return []; // Not displayed.
    }
    const view = await this.viewportOf(frame.sessionId);
    const centres: Point[] = [];
    // A link on several lines, or a label around its field, has several boxes.
    for (const quad of quads.slice(0, MAX_BOXES)) {
      const xs = quad.filter((_value, index) => index % 2 === 0);
      const ys = quad.filter((_value, index) => index % 2 === 1);
      const left = Math.max(0, Math.min(...xs));
      const right = Math.min(view.width, Math.max(...xs));
      const top = Math.max(0, Math.min(...ys));
      const bottom = Math.min(view.height, Math.max(...ys));
      if (right - left >= 1 && bottom - top >= 1) {
        centres.push({ x: (left + right) / 2, y: (top + bottom) / 2 });
      }
    }
    return centres;
  }

  private async viewportOf(sessionId: string): Promise<{ readonly width: number; readonly height: number; readonly scrollX: number; readonly scrollY: number }> {
    return this.tracker.call(await this.sessionRoot(sessionId), "viewport");
  }

  private async sessionRoot(sessionId: string): Promise<Frame> {
    const known = this.frames.find((one) => one.sessionId === sessionId && one.isSessionRoot);
    const root = known ?? (await this.tracker.frames()).list.find((one) => one.sessionId === sessionId && one.isSessionRoot);
    if (root === undefined) {
      throw new Error(STALE);
    }
    return root;
  }

  /** The node the browser finds at a point of a session's viewport. */
  private async nodeAt(sessionId: string, point: Point): Promise<number | null> {
    const view = await this.viewportOf(sessionId);
    try {
      // This command counts from the top of the document, in whole pixels.
      const { backendNodeId } = await this.tracker.send<{ backendNodeId: number }>(
        "DOM.getNodeForLocation",
        { x: Math.floor(point.x + view.scrollX), y: Math.floor(point.y + view.scrollY) },
        sessionId,
      );
      return backendNodeId;
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        throw error;
      }
      return null;
    }
  }

  private async isHit(at: Located, point: Point): Promise<boolean> {
    const found = await this.nodeAt(at.frame.sessionId, point);
    if (found === null) {
      return false;
    }
    if (found === at.backendNodeId) {
      return true;
    }
    const hit = await this.tracker.resolve(at.frame, found);
    try {
      return hit !== null && (await this.tracker.call(at.frame, "accepts", at.handle, hit));
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        throw error;
      }
      return false; // A node of another frame.
    }
  }

  /**
   * From the viewport of a frame of another site to the page's, checking at each step that the
   * frame is what is there: the embedding page may cover it.
   */
  private async toPage(frame: Frame, local: Point): Promise<Point | null> {
    let point = local;
    let { sessionId } = frame;
    while (sessionId !== "") {
      const inner = await this.sessionRoot(sessionId);
      const view = await this.viewportOf(sessionId);
      const parent = this.tracker.parentSession(sessionId);
      const { backendNodeId } = await this.tracker.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: inner.frameId }, parent);
      const { model } = await this.tracker.send<{ model: { content: readonly number[] } }>("DOM.getBoxModel", { backendNodeId }, parent);
      const [x0 = 0, y0 = 0, x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = model.content;
      if (Math.abs(x0 + x2 - x1 - x3) > 1 || Math.abs(y0 + y2 - y1 - y3) > 1) {
        return null; // Seen in perspective: the point cannot be told for sure.
      }
      const u = point.x / view.width;
      const v = point.y / view.height;
      point = { x: x0 + u * (x1 - x0) + v * (x3 - x0), y: y0 + u * (y1 - y0) + v * (y3 - y0) };
      if ((await this.nodeAt(parent, point)) !== backendNodeId) {
        return null;
      }
      sessionId = parent;
    }
    return point;
  }

  /**
   * Runs `act` while every frame stops events that are not for `at`, and tells what came. "none"
   * is also what a page that went away leaves, so it is only told when the page is still there.
   */
  private async guarded(at: Located | null, types: readonly string[], act: () => Promise<void>): Promise<"hit" | "stray" | "none" | "gone"> {
    const { list } = await this.tracker.frames();
    const root = this.rootOf(list);
    const target = at?.frame ?? root;
    // The same document, through the handle that is known to be alive.
    const guarded = [target, ...list.filter((frame) => frame.frameId !== target.frameId)];
    const armed: Frame[] = [];
    try {
      for (const frame of guarded) {
        try {
          await this.tracker.call(frame, "guard", frame === target ? (at?.handle ?? null) : null, types, at === null && frame === root);
          armed.push(frame);
        } catch (error) {
          if (frame === target || error instanceof PageTimeoutError) {
            throw error;
          }
          // A frame that just went away cannot receive anything.
        }
      }
      await act();
    } catch (error) {
      await this.disarm(armed);
      throw error;
    }
    const seen = await this.disarm(armed);
    if (seen.includes("stray")) {
      return "stray";
    }
    if (seen.includes("hit")) {
      return "hit";
    }
    return seen[0] === undefined ? "gone" : "none";
  }

  /** What each guard saw; `undefined` when its document is gone. */
  private async disarm(frames: readonly Frame[]): Promise<readonly ("hit" | "stray" | "none" | undefined)[]> {
    return Promise.all(frames.map((frame) => this.tracker.call(frame, "release").catch(() => undefined)));
  }
}

function factsText(dom: DomFacts, node: AxNode | undefined): string {
  const shown = node !== undefined && node.ignored !== true;
  return JSON.stringify([shown ? roleOf(node) : "", shown ? nameOf(node) : "", dom]);
}

/** Removes what the secret fields hold from any text: a page may repeat it in a label. */
function redactor(fields: readonly Field[]): (text: string) => string {
  const secrets = [...new Set(fields.filter((field) => field.secret).map((field) => field.value))]
    .filter((value) => value.length >= MIN_REDACTED_CHARS)
    .sort((a, b) => b.length - a.length);
  return (text) => secrets.reduce((result, secret) => result.replaceAll(secret, "•••"), text);
}

function holdsText(node: DomNode): boolean {
  const tag = node.nodeName.toUpperCase(); // Lower case in an XHTML page.
  if (tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  const attributes = node.attributes ?? [];
  const type = attributes.findIndex((name, index) => index % 2 === 0 && name === "type");
  return tag === "INPUT" && !VALUELESS.has((type === -1 ? "" : (attributes[type + 1] ?? "")).toLowerCase());
}
