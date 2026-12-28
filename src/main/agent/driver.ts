/**
 * Drives the agent's tab over the DevTools protocol: what is on the page, and clicks and keys that
 * are real input, not scripts.
 *
 * The page is hostile. What this file says about an element decides whether the user is asked
 * before the agent acts on it (`shared/agent-policy`), so it is read from the DOM in a world the
 * page cannot reach (`page-library`), again right before acting, and an action that would land on
 * anything else is stopped. Refs only name elements of the latest snapshot.
 */

import { randomUUID } from "node:crypto";
import type { ElementFacts, ElementPlace } from "../../shared/agent-types";
import { type AxNode, type AxRef, buildSnapshot, isInteractive, MAX_PAGE_TEXT_CHARS, nameOf, propertyOf, roleOf } from "../../shared/ax-snapshot";
import { fill, type Target } from "../../shared/library";
import { dialogText, matches, placeFor, type RowCell, rowCells, shownText, targetOf } from "../../shared/target";
import { clipText, plainWords } from "../../shared/text";
import { Refusal, UncertainError } from "./errors";
import { type DebuggerPort, type Frame, FrameTracker, type Handle, PageTimeoutError, type PageDialog } from "./frames";
import type { DomFacts, GuardResult } from "./page-library";
import { type CookieSeen, type PageNetwork, type PageSecrets, type PageStores, RecordedNetwork } from "./page-network";
import { RequestRecorder } from "./request-recorder";
import { RequestSender, type SenderPage } from "./request-sender";

export { Refusal, UncertainError } from "./errors";
export type { DebuggerPort } from "./frames";

/** An element, for the policy and for the user. */
export interface Inspected {
  readonly element: ElementFacts;
  /** Where it is in its document, and which of its lookalikes it is: `120,340 (1 of 2)`. */
  readonly position: string;
  /** What tells it from its lookalikes, those of a later visit included: its row in a list. */
  readonly place: ElementPlace;
  /**
   * The text of the whole page, frames included, to read a total from. `null` when it could not be
   * read whole, or would hold a secret: a total may be in what is missing, which is not the same as
   * a page that shows none (`ActionFacts.totalUnknown`).
   */
  readonly pageText: string | null;
  /**
   * The address of the document the element is in. In a frame of another site, what is typed or
   * clicked goes there, not to the site of the tab.
   */
  readonly frameUrl: string;
  /**
   * Stands for this element as it was described here. An action needs it, once: it is refused when
   * the element is not the same any more, even if it was inspected again since.
   */
  readonly token: string;
}

export interface BrowserDriver {
  /** What the pages of the tab sent. */
  readonly network: PageNetwork;
  currentUrl(): string;
  title(): string;
  /** Fails when the request is blocked: with a {@link Refusal} when the page before is still there for sure. */
  open(url: string): Promise<void>;
  snapshot(): Promise<string>;
  readText(): Promise<string>;
  /**
   * The addresses of the documents the latest snapshot, text or picture came from, frames included:
   * a frame may show the user's account inside another site's page. Set even when the read failed.
   */
  sources(): readonly string[];
  /** `null`: the ref is stale. Refused for a read-only ref, or when what `find` was given does not fit any more. */
  inspect(ref: string): Promise<Inspected | null>;
  /** The element that gets the keys, or `null` when none has the focus. */
  inspectFocused(): Promise<Inspected | null>;
  click(ref: string, token: string): Promise<void>;
  /** `isAccount`: a value of a test account, which may go in a secret field. */
  type(ref: string, text: string, token: string, isAccount?: boolean): Promise<void>;
  select(ref: string, value: string, token: string): Promise<void>;
  /** `token` is that of `inspectFocused`, or `null` if it found nothing: Enter is then refused. */
  pressKey(key: string, token: string | null): Promise<void>;
  scroll(direction: "up" | "down"): Promise<void>;
  goBack(): Promise<void>;
  /** A PNG in base64, at most {@link MAX_SCREENSHOT_WIDTH} pixels wide. */
  screenshot(): Promise<string>;
  /**
   * Describes the element of a ref, or the focused one for `null`, so that `find` can find it in a
   * later visit. `null`: it has no name, is secret, is gone, or the description does not fit it
   * alone in a page that was read whole. The refs and tokens stay good.
   */
  targetFor(ref: string | null, isAccount?: boolean): Promise<Target | null>;
  /**
   * Waits for the only element that `target` (its templates filled) describes. The ref replaces
   * those of the latest snapshot, and is refused once `target` does not fit its element alone. `"none"` also when one was found but a part of the page could not
   * be read, where another may be.
   */
  find(target: Target, timeoutMs: number): Promise<{ readonly ref: string } | "none" | "many">;
  /**
   * The cells of the row of an element, the focused one for `null`, each with the name of its column, for the user to choose
   * what names the row. Empty: it is in no table row, or the row cannot be told.
   */
  rowCells(ref: string | null): Promise<readonly RowCell[]>;
  /**
   * The visible text of one element, without its secrets. Counts as a read for `sources`. Refused
   * when what `find` was given does not fit it any more.
   */
  readRegion(ref: string): Promise<string>;
  /** Waits for a text to be shown, whatever its spaces and line breaks. Counts as a read. `signal` ends the wait. */
  hasText(text: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean>;
  /** Whether a password field is shown: the site may be asking the user to sign in. */
  hasPasswordField(): Promise<boolean>;
}

export interface Navigation {
  load(url: string): Promise<void>;
  url(): string;
  title(): string;
  /**
   * Ends the process of the page with `webContents.forcefullyCrashRenderer()`, and settles once
   * `render-process-gone` was received.
   */
  crash(): Promise<void>;
}

/** What the driver must be told to give the requests of the tab. */
export interface Browsing {
  /** All cookies of the browser. */
  cookies(): Promise<readonly CookieSeen[]>;
  /** Whether the agent may see what is at this address. */
  isAllowed(url: string): boolean;
  /** What would block a request that a page sends: the user's list, or the ad engine. */
  blocks(url: string, pageUrl: string): "blocklist" | "ads" | null;
  /** Makes the next request leave on a new connection (`connections`). */
  renewConnections(): Promise<void>;
}

/** Without cookies to hide, no request is given. */
const NO_BROWSING: Browsing = {
  cookies: () => Promise.reject(new Error("the requests of this tab cannot be read")),
  isAllowed: () => false,
  blocks: () => "blocklist",
  renewConnections: () => Promise.reject(new Error("the connections of this tab are not known")),
};

/**
 * What the agent's view needs on top of the usual `webPreferences`. Without it Electron shows each
 * dialog itself, and a page that opens them in a loop freezes the whole browser. A `confirm()`
 * is then answered "no".
 */
export const AGENT_VIEW_PREFERENCES = { disableDialogs: true } as const;

/** What Chipper Agent Browser does otherwise. Without any, the driver is that of the everyday browser. */
export interface DriverOptions {
  /** Told of each dialog of the page, which is then accepted unless it asks for a text. */
  readonly onDialog?: (dialog: PageDialog) => void;
  /** Most pixels across a picture, and most characters it takes in base64. */
  readonly screenshot?: { readonly width: number; readonly chars: number };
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
/** How far from the edge of a box a click is tried when its middle is taken, as a part of its size. */
const EDGE = 0.1;
const READ_ATTEMPTS = 3;
const READ_RETRY_MS = 300;
/** Longest wait for an element or a text. */
const MAX_WAIT_MS = 15_000;
/** Given to the last read of a wait, so that a slow page is read at least whole. */
const MIN_READ_MS = 5000;

/** More text fields than this are not checked for secrets: the page is not read at all. */
const MAX_FIELDS = 2000;
const MAX_TOKENS = 100;
/** Values of secret fields that are remembered. */
const MAX_TYPED = 500;
/** Read of the meta tags and of each storage, by document and in all. */
const MAX_STORE_CHARS = 1_000_000;
const MAX_STORES_CHARS = 4_000_000;
const OPEN_TIMEOUT_MS = 30_000;
/** Longest one step of a request may keep the page busy. */
const SEND_STEP_MS = 5000;
const STABLE_ATTEMPTS = 3;
/** A guard stops by itself after this. The input must be sent well before. */
const GUARD_MS = 10_000;
const ACT_WITHIN_MS = 5000;

const HIDDEN = "•••";
/**
 * In the name of an element, with an invisible character: the policy asks about a name it cannot
 * read. Otherwise a page could blank "Buy" out of a label by putting that word in a password field.
 */
const HIDDEN_NAME = "•••\u2060";
const PARTIAL = "(a part of the page could not be read)";

const STALE = "this ref is stale: take a new snapshot";
const CHANGED = "the element changed since it was checked: take a new snapshot";
const COVERED = "another element covers this one: nothing was clicked";
const UNCHECKED = "this element was not checked: inspect it first";
const READ_ONLY = "this part of the page can only be read: act on an element inside it";
const UNSTABLE = "the page keeps changing, or a part of it does not respond: nothing was done";
const UNKNOWN = "the result is unknown: take a new snapshot to see it, and do not repeat the action";
const DIALOG = "the page opened a dialog, which was closed without accepting it: take a new snapshot to see the result";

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
  readonly shadowRootType?: string;
}

/** An element found again, in the frame it was seen in. */
interface Located {
  readonly frame: Frame;
  readonly handle: Handle;
  readonly backendNodeId: number;
  /** What it was found by: it must still fit this element alone when it is acted on. */
  readonly target?: Target;
}

/** What `inspect` told, and of which element. */
interface Checked {
  /** `null` for the focused element. */
  readonly ref: string | null;
  readonly at: Located;
  readonly facts: string;
}

interface Scan {
  readonly fields: ReadonlyMap<string, Field>;
  /** The page has shadow roots whose text cannot be read. */
  readonly hidesText: boolean;
}

type Outcome = "hit" | "stray" | "gone" | "unknown";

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

/** Whether an action that failed with `error` may have been done all the same: never repeat it. */
export function mayHaveHappened(error: unknown): boolean {
  return error instanceof UncertainError || error instanceof PageTimeoutError;
}

export class CdpDriver implements BrowserDriver {
  readonly network: PageNetwork;
  private readonly recorded: RecordedNetwork;
  private readonly recorder: RequestRecorder;
  /** What the secret fields held each time they were looked at, for as long as the tab: a request may hold it later. */
  private readonly typed = new Set<string>();
  /** The user has the tab. */
  private isHeld = false;
  /** How many times the user took it: a look at the fields begun before the last one is too old. */
  private holds = 0;
  private readonly tracker: FrameTracker;
  /** The frames of the latest snapshot: a ref is only looked up in the documents it was made from. */
  private frames: readonly Frame[] = [];
  private refs: ReadonlyMap<string, AxRef> = new Map();
  /** What `find` was given, by the ref it gave. */
  private readonly targets = new Map<string, Target>();
  /** Never reused, so an old ref cannot name an element of a new snapshot. */
  private nextRef = 1;
  private readonly tokens = new Map<string, Checked>();
  /** Fields once seen as secret, by node: they stay so in another frame, or shown as text. */
  private readonly secrets = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private readFrom = new Set<string>();

  constructor(
    port: DebuggerPort,
    private readonly navigation: Navigation,
    browsing: Browsing = NO_BROWSING,
    private readonly options: DriverOptions = {},
  ) {
    this.tracker = new FrameTracker(port, () => navigation.crash(), options.onDialog);
    // Beside the operations: a body must be asked for at once.
    this.recorder = new RequestRecorder((method, params) => port.send(method, params), () => navigation.url());
    // Beside the operations too: what is paused must be answered at once.
    const sender = new RequestSender({
      protocol: { send: (method, params) => port.send(method, params) },
      page: this.senderPage(),
      recorder: this.recorder,
      isAllowed: (url) => browsing.isAllowed(url),
      blocks: (url, pageUrl) => browsing.blocks(url, pageUrl),
      pageUrl: () => navigation.url(),
      renewConnections: () => browsing.renewConnections(),
    });
    port.onEvent((method, params, sessionId) => {
      this.recorder.onEvent(method, params, sessionId);
      sender.onEvent(method, params, sessionId);
    });
    const deps = {
      cookies: () => browsing.cookies(),
      isAllowed: (url: string) => browsing.isAllowed(url),
      pageUrl: () => navigation.url(),
      secrets: () => this.pageSecrets(),
    };
    this.recorded = new RecordedNetwork(this.recorder, deps, sender);
    this.network = this.recorded;
  }

  /**
   * While the user has the tab, nothing is recorded, nor after until the secret fields were looked
   * at: the page may send what the user just typed there.
   */
  hold(on: boolean): void {
    if (on === this.isHeld) {
      return;
    }
    this.isHeld = on;
    if (on) {
      this.holds += 1;
      this.recorder.hold(true);
    } else {
      // When it fails, the next look at the fields does it.
      this.looking(() => this.settled(async () => this.scan((await this.tracker.frames()).list))).catch(() => undefined);
    }
  }

  /** The tab is given up: what was recorded and learned of its pages, typed texts included, is dropped. */
  discard(): void {
    this.forget();
    this.typed.clear();
    this.secrets.clear();
    this.recorder.takeSecrets();
    this.recorded.forget();
  }

  currentUrl(): string {
    return this.navigation.url();
  }

  title(): string {
    return this.navigation.title();
  }

  open(url: string): Promise<void> {
    return this.exclusive(async () => {
      this.forget();
      this.secrets.clear();
      this.tracker.start();
      const loading = this.navigation.load(url);
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new UncertainError("the page is still loading: take a snapshot to see what is there"));
        }, OPEN_TIMEOUT_MS);
      });
      try {
        await Promise.race([loading, timeout]);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  snapshot(): Promise<string> {
    return this.exclusive(() => this.reading(() => this.takeWholeSnapshot()));
  }

  sources(): readonly string[] {
    return [...this.readFrom];
  }

  readText(): Promise<string> {
    return this.exclusive(() => this.reading(() => this.settled(() => this.takeText())));
  }

  inspect(ref: string): Promise<Inspected | null> {
    return this.exclusive(async () => {
      this.ensureActionable(ref);
      const at = await this.locate(ref);
      if (at === null) {
        return null;
      }
      await this.ensureAlone(at);
      return this.describe(at, ref);
    });
  }

  inspectFocused(): Promise<Inspected | null> {
    return this.exclusive(async () => {
      const at = await this.findFocused();
      if (at === null) {
        return null;
      }
      const inspected = await this.describe(at, null);
      if (inspected === null) {
        throw new Error("the focus moved: try again");
      }
      return inspected;
    });
  }

  click(ref: string, token: string): Promise<void> {
    return this.exclusive(async () => {
      const { at, facts } = await this.require(ref, token);
      if (await this.tracker.call(at.frame, "disabled", at.handle)) {
        throw new Error("the element is disabled");
      }
      if (await this.tracker.call(at.frame, "isFrame", at.handle)) {
        throw new Error("this is a frame: act on an element inside it");
      }
      await this.tracker.send("DOM.scrollIntoViewIfNeeded", { objectId: at.handle.objectId }, at.frame.sessionId);
      await this.tracker.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...(await this.clickPoint(at)) });
      const outcome = await this.guarded(at, POINTER_EVENTS, async (sending) => {
        // The page saw the pointer come: everything is checked again.
        await this.ensureUnchanged(at, facts);
        const press = { ...(await this.clickPoint(at)), button: "left", clickCount: 1 };
        sending();
        await this.tracker.send("Input.dispatchMouseEvent", { type: "mousePressed", buttons: 1, ...press });
        await this.tracker.send("Input.dispatchMouseEvent", { type: "mouseReleased", buttons: 0, ...press });
      });
      this.report(outcome, COVERED);
    });
  }

  type(ref: string, text: string, token: string, isAccount = false): Promise<void> {
    return this.exclusive(async () => {
      const { at, facts } = await this.require(ref, token);
      const state = { byValue: false };
      const outcome = await this.guarded(at, TEXT_EVENTS, async (sending) => {
        await this.ensureUnchanged(at, facts);
        if (isAccount) {
          // From now on neither read nor shown in a picture, also in a field that shows what it holds.
          this.secrets.add(keyOf(at.frame.sessionId, at.backendNodeId));
        }
        sending();
        const prepared = await this.tracker.call(at.frame, "prepare", at.handle, text, ...(isAccount ? [true] : []));
        if ("error" in prepared) {
          throw new Refusal(prepared.error);
        }
        if ("insert" in prepared) {
          // Text, never keys: a line break in it cannot send a form.
          await this.tracker.send("Input.insertText", { text: prepared.insert });
        } else {
          state.byValue = true; // No input event to wait for.
        }
      });
      this.report(state.byValue && outcome === "unknown" ? "hit" : outcome, "the focus moved to another element: nothing was typed");
    });
  }

  select(ref: string, value: string, token: string): Promise<void> {
    return this.exclusive(async () => {
      const { at } = await this.require(ref, token);
      let failure: string | null;
      try {
        failure = await this.tracker.call(at.frame, "choose", at.handle, value);
      } catch {
        // The choice itself may have led to another page, or made the page's own script fail.
        throw new UncertainError(UNKNOWN);
      }
      if (failure !== null) {
        throw new Error(failure);
      }
      this.report("hit", "");
    });
  }

  pressKey(key: string, token: string | null): Promise<void> {
    return this.exclusive(async () => {
      const known = KEYS.get(key);
      if (known === undefined) {
        throw new Error("this key is not allowed");
      }
      if (token === null && key === "Enter") {
        throw new Error("no element has the focus: Enter was not pressed");
      }
      const checked = token === null ? null : this.take(token, null);
      const { code, command } = known;
      const event = { key, code: key, windowsVirtualKeyCode: code };
      const outcome = await this.guarded(checked?.at ?? null, KEY_EVENTS, async (sending) => {
        const now = await this.findFocused();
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
        sending();
        await this.tracker.send(
          "Input.dispatchKeyEvent",
          key === "Enter"
            ? { type: "keyDown", ...event, text: "\r", unmodifiedText: "\r" }
            : { type: "rawKeyDown", ...event, commands: command === undefined ? [] : [command] },
        );
        await this.tracker.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
      });
      this.report(outcome, "the focus moved: nothing was pressed");
    });
  }

  scroll(direction: "up" | "down"): Promise<void> {
    return this.exclusive(() => this.scrollMiddle(direction === "down"));
  }

  goBack(): Promise<void> {
    return this.exclusive(() => this.openPrevious());
  }

  screenshot(): Promise<string> {
    return this.exclusive(() => this.reading(() => this.takeWholePicture()));
  }

  targetFor(ref: string | null, isAccount = false): Promise<Target | null> {
    return this.looking(async () => {
      const at = ref === null ? await this.findFocused() : await this.locate(ref);
      return at === null ? null : this.settled(() => this.targetAt(at, isAccount));
    });
  }

  async find(target: Target, timeoutMs: number): Promise<{ readonly ref: string } | "none" | "many"> {
    let before: string | null = null;
    return this.waitFor<{ readonly ref: string } | "none" | "many">(timeoutMs, async () => {
      this.forget();
      await this.tracker.release();
      const { list, nodes, complete } = await this.describable();
      const [node, ...others] = matches(nodes, target);
      const backendNodeId = node?.backendDOMNodeId;
      if (others.length > 0 || node === undefined || backendNodeId === undefined || !complete) {
        before = null;
        return { done: false, value: others.length > 0 ? "many" : "none" };
      }
      const { frameId = "", sessionId = "" } = node;
      const key = `${frameId}/${keyOf(sessionId, backendNodeId)}`;
      if (key !== before) {
        // Seen alone once: its lookalikes may still be loading.
        before = key;
        return { done: false, value: "none" };
      }
      const ref = `e${String(this.nextRef++)}`;
      this.frames = list;
      this.refs = new Map([[ref, { backendNodeId, frameId, sessionId, ...(isInteractive(node) ? {} : { readOnly: true }) }]]);
      this.targets.set(ref, target);
      return { done: true, value: { ref } };
    });
  }

  rowCells(ref: string | null): Promise<readonly RowCell[]> {
    return this.looking(async () => {
      const at = ref === null ? await this.findFocused() : await this.locate(ref);
      return at === null
        ? []
        : this.settled(async () => {
            const { nodes, complete } = await this.describable();
            const node = nodeOf(nodes, at);
            const isThere = (await this.domFacts(at)) !== null;
            return complete && isThere && node !== undefined ? rowCells(nodes, node) : [];
          });
    });
  }

  readRegion(ref: string): Promise<string> {
    return this.looking(() =>
      this.reading(async () => {
        const at = await this.locate(ref);
        if (at === null) {
          throw new Error(STALE);
        }
        const { list } = await this.tracker.frames();
        await this.noteSources(list);
        const scan = await this.scan(list);
        const read = await this.tracker.call(at.frame, "text", MAX_TOTAL_TEXT_CHARS, false, at.handle);
        // The page may have put another row in the same element since it was found.
        await this.ensureAlone(at);
        return shortened(redactor(scan.fields.values(), HIDDEN)(read.text), read.complete && !scan.hidesText);
      }),
    );
  }

  async hasText(text: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const wanted = shownText(text);
    if (wanted === "") {
      throw new Error("there is no text to look for");
    }
    // Of every read of the wait: each one is a part of the answer.
    const from = new Set<string>();
    return this.waitFor(
      timeoutMs,
      async () => {
        const { text: shown } = await this.reading(() => this.visibleText(), from);
        const isShown = shownText(shown).includes(wanted);
        return { done: isShown, value: isShown };
      },
      signal,
    );
  }

  hasPasswordField(): Promise<boolean> {
    return this.looking(() =>
      this.settled(async () => {
        const { fields } = await this.scan((await this.tracker.frames()).list);
        for (const { frame, handle, secret } of fields.values()) {
          if (secret && (await this.tracker.call(frame, "asksPassword", handle))) {
            return true;
          }
        }
        return false;
      }),
    );
  }

  /**
   * Reads until it is done or the time is over, at least twice, and gives the last answer. Each
   * read is an operation of its own: another one may come between two of them.
   */
  private async waitFor<T>(timeoutMs: number, read: () => Promise<{ readonly done: boolean; readonly value: T }>, signal?: AbortSignal): Promise<T> {
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), MAX_WAIT_MS);
    for (let attempt = 1; ; attempt++) {
      // Written so that a time that is no number is over.
      const isLast = (): boolean => signal?.aborted === true || (attempt > 1 && !(Date.now() + READ_RETRY_MS <= deadline));
      try {
        const { done, value } = await this.looking(read, Math.max(deadline - Date.now(), MIN_READ_MS));
        if (done || isLast()) {
          return value;
        }
      } catch (error) {
        // Otherwise the page was being replaced.
        if (error instanceof Refusal || isLast()) {
          throw error;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
    }
  }

  /** What the page stores, its frames of the same session included, and what its secret fields hold. */
  private pageSecrets(): Promise<PageSecrets> {
    return this.looking(() =>
      this.settled(async () => {
        const { list } = await this.tracker.frames();
        await this.scan(list);
        const root = this.rootOf(list);
        const stores: PageStores[] = [];
        let left = MAX_STORES_CHARS;
        for (const frame of [root, ...list.filter((one) => one.sessionId === "" && one !== root)]) {
          const store = await this.tracker.call(frame, "stores", Math.min(left, MAX_STORE_CHARS));
          left = Math.max(0, left - [...store.meta, ...store.local, ...store.session].flat().reduce((sum, { length }) => sum + length, 0));
          stores.push(store);
        }
        return { stores, typed: [...this.typed] };
      }),
    );
  }

  /** What the sender does in the page. Each step is an operation of its own, and a short one but for the first look. */
  private senderPage(): SenderPage {
    const call = <T>(work: () => Promise<T>): Promise<T> => this.looking(work, SEND_STEP_MS);
    return {
      current: () =>
        this.looking(() =>
          this.settled(async () => {
            const { list, complete } = await this.tracker.frames();
            const document = this.rootOf(list);
            const pageText = await this.totalText(list, complete, await this.scan(list));
            return { document, url: await this.tracker.call(document, "address"), pageText };
          }),
        ),
      isCurrent: (document) =>
        call(async () => {
          // Both: a page kept for "Back" still answers, and a new process may number its worlds alike.
          const now = this.rootOf((await this.tracker.frames()).list);
          return now.frameId === document.frameId && now.contextId === document.contextId && (await this.isAlive(document));
        }),
      reference: (document, ref, name) => call(() => this.tracker.call(document, "reference", ref, name)),
      begin: (document, id, request) => call(() => this.tracker.call(document, "beginRequest", id, request)),
      state: (document, id, from) =>
        call(async () => ((await this.isAlive(document)) ? this.tracker.call(document, "requestState", id, from) : null)),
      text: (document, id) => call(() => this.tracker.call(document, "requestText", id)),
      abort: (document, id) => call(() => this.tracker.call(document, "abortRequest", id)),
      forget: (document, id) => call(() => this.tracker.call(document, "forgetRequest", id)),
    };
  }

  /** Whether a document still answers. Fails when that cannot be told. */
  private async isAlive(document: Frame): Promise<boolean> {
    try {
      await this.tracker.call(document, "address");
      return true;
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        throw error;
      }
      return false;
    }
  }

  /** The text of the whole page to read a total from. `null` when a part is missing, or would hold a secret. */
  private async totalText(frames: readonly Frame[], complete: boolean, scan: Scan): Promise<string | null> {
    const read = await this.textOf(frames, true);
    const isWhole = complete && read.complete && !scan.hidesText && redactor(scan.fields.values(), HIDDEN)(read.text) === read.text;
    return isWhole ? read.text : null;
  }

  private async targetAt(at: Located, isAccount: boolean): Promise<Target | null> {
    return (await this.placedAt(at, true, isAccount)).target;
  }

  /** The description of an element, when it fits it alone, and the text of the dialog it is in. */
  private async placedAt(at: Located, isRecorded = false, isAccount = false): Promise<{ readonly target: Target | null; readonly dialog?: string | null }> {
    const { nodes, complete } = await this.describable();
    // After the tree: this also tells that the element is still in the same document.
    const dom = await this.domFacts(at);
    const node = nodeOf(nodes, at);
    const target = !complete || dom === null || (dom.secret && !isAccount) || node === undefined ? null : targetOf(nodes, node, { isRecorded, isAccount });
    const text = node === undefined ? undefined : dialogText(nodes, node);
    const dialog = text === undefined ? {} : { dialog: text };
    if (target === null) {
      return { target, ...dialog };
    }
    // Checked as a replay will read it from the file.
    const step = fill({ do: "read", target, as: "check" }, {});
    const found = step.do === "read" && step.target !== null ? matches(nodes, step.target) : [];
    return { target: found.length === 1 && found[0] === node ? target : null, ...dialog };
  }

  /** An operation that only looks at the page: when it does not answer, nothing was done to it. */
  private async looking<T>(operation: () => Promise<T>, limitMs?: number): Promise<T> {
    try {
      return await this.exclusive(operation, limitMs);
    } catch (error) {
      throw error instanceof PageTimeoutError ? new Refusal(error.message) : error;
    }
  }

  /** Runs a read, and notes in `from` the documents that are there before and after it. */
  private async reading<T>(read: () => Promise<T>, from = new Set<string>()): Promise<T> {
    this.readFrom = from.add(this.navigation.url());
    const result = await read();
    this.readFrom.add(this.navigation.url());
    await this.settled(async () => this.noteSources((await this.tracker.frames()).list));
    return result;
  }

  /** Fails when a document cannot be told: what it shows could be the user's account. */
  private async noteSources(frames: readonly Frame[]): Promise<void> {
    for (const frame of frames) {
      this.readFrom.add(await this.tracker.call(frame, "address"));
    }
  }

  /** One operation at a time, each with its own time limit. */
  private exclusive<T>(operation: () => Promise<T>, limitMs?: number): Promise<T> {
    const next = this.queue.then(async () => {
      await this.tracker.ended;
      this.tracker.begin(limitMs);
      return operation();
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Reads again when the page was being replaced, as it is right after a click. */
  private async settled<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        if (error instanceof PageTimeoutError || error instanceof Refusal || attempt === READ_ATTEMPTS) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
      }
    }
  }

  /** Reads a second time what was not whole: a frame of the page before may just have been going away. */
  private async takeWholeSnapshot(): Promise<string> {
    const first = await this.settled(() => this.takeSnapshot());
    if (first.isWhole || this.tracker.hasHung) {
      return first.isWhole ? first.text : `${PARTIAL}\n${first.text}`;
    }
    await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
    const { text, isWhole } = await this.settled(() => this.takeSnapshot());
    return isWhole ? text : `${PARTIAL}\n${text}`;
  }

  private async takeSnapshot(): Promise<{ readonly text: string; readonly isWhole: boolean }> {
    this.forget();
    await this.tracker.release();
    const { list, complete } = await this.tracker.frames();
    await this.noteSources(list);
    const trees = await this.redactedTrees(list);
    const { text, refs } = buildSnapshot(trees.nodes, this.nextRef);
    this.nextRef += refs.size;
    this.frames = list;
    this.refs = refs;
    return { text, isWhole: complete && trees.complete };
  }

  /** The accessibility trees, without what the secret fields hold. */
  private async redactedTrees(frames: readonly Frame[]): Promise<{ readonly nodes: readonly AxNode[]; readonly complete: boolean }> {
    const trees = await this.trees(frames);
    // After the tree: a field that became secret meanwhile is seen as such.
    const { fields } = await this.scan(frames);
    const redact = redactor(fields.values(), HIDDEN);
    const nodes = trees.nodes.map((node): AxNode => {
      const field = fields.get(keyOf(node.sessionId ?? "", node.backendDOMNodeId ?? -1));
      const name = redact(nameOf(node));
      return {
        ...node,
        name: { value: name },
        ...(node.value === undefined ? {} : { value: { value: redact(String(node.value.value)) } }),
        readable: field?.secret === false,
        secret: field?.secret === true,
        redacted: name !== nameOf(node),
      };
    });
    return { nodes, complete: trees.complete };
  }

  /** The page as `shared/target` needs it: each node with the origin of its document. */
  private async describable(): Promise<{ readonly list: readonly Frame[]; readonly nodes: readonly AxNode[]; readonly complete: boolean }> {
    const { list, complete } = await this.tracker.frames();
    const trees = await this.redactedTrees(list);
    const origins = new Map<string, string>();
    for (const frame of list) {
      // After the trees, and through the handle of the document: it fails if another one came.
      origins.set(`${frame.sessionId}/${frame.frameId}`, new URL(await this.tracker.call(frame, "address")).origin);
    }
    const nodes = trees.nodes.map((node) => ({ ...node, origin: origins.get(`${node.sessionId ?? ""}/${node.frameId ?? ""}`) ?? "" }));
    return { list, nodes, complete: complete && trees.complete };
  }

  private async takeText(): Promise<string> {
    const { text, isWhole } = await this.visibleText();
    return shortened(text, isWhole);
  }

  private async visibleText(): Promise<{ readonly text: string; readonly isWhole: boolean }> {
    const { list, complete } = await this.tracker.frames();
    await this.noteSources(list);
    const scan = await this.scan(list);
    const redact = redactor(scan.fields.values(), HIDDEN);
    // Read past the limit, so that a secret cut by it is still recognised.
    const read = await this.textOf(list, false);
    return { text: redact(read.text), isWhole: complete && read.complete && !scan.hidesText };
  }

  private async scrollMiddle(down: boolean): Promise<void> {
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
      if (await this.tracker.call(frame, "scroll", middle, down)) {
        return;
      }
    }
  }

  private async openPrevious(): Promise<void> {
    const { currentIndex, entries } = await this.tracker.send<History>("Page.getNavigationHistory");
    const previous = entries[currentIndex - 1];
    if (previous === undefined || !/^https?:/iu.test(previous.url)) {
      throw new Refusal("there is no page to go back to");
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

  private async takeWholePicture(): Promise<string> {
    for (let attempt = 1; attempt <= STABLE_ATTEMPTS; attempt++) {
      const picture = await this.takePicture();
      if (picture !== null) {
        return picture;
      }
    }
    throw new Error("the page keeps changing, or a part of it could not be checked for secret fields: no picture was taken");
  }

  /** A picture without the secret fields, or `null` when the page changed while it was taken. */
  private async takePicture(): Promise<string | null> {
    const { version } = this.tracker;
    const { list, complete } = await this.tracker.frames();
    if (!complete) {
      return null;
    }
    await this.noteSources(list);
    const view = await this.tracker.call(this.rootOf(list), "viewport");
    const masked = new Map<string, { readonly field: Field; readonly before: string }>();
    try {
      for (const [key, field] of (await this.scan(list)).fields) {
        if (field.secret) {
          const before = await this.tracker.call(field.frame, "mask", field.handle);
          if (before === null) {
            throw new Error("a secret field could not be hidden");
          }
          masked.set(key, { field, before });
        }
      }
      // The picture has `scale` pixels per CSS pixel on this screen.
      let scale = Math.min(1, (this.options.screenshot?.width ?? MAX_SCREENSHOT_WIDTH) / (view.width * view.scale));
      let picture: string;
      do {
        const clip = { x: view.scrollX, y: view.scrollY, width: view.width, height: view.height, scale };
        ({ data: picture } = await this.tracker.send<{ data: string }>("Page.captureScreenshot", { format: "png", clip }));
        scale /= 2;
      } while (picture.length > (this.options.screenshot?.chars ?? MAX_SCREENSHOT_CHARS));
      const after = (await this.scan(list)).fields;
      const isWhole = this.tracker.version === version && [...after].every(([key, field]) => !field.secret || masked.has(key));
      return isWhole ? picture : null;
    } finally {
      this.tracker.allowCleanup();
      await Promise.allSettled([...masked.values()].map(({ field, before }) => this.tracker.call(field.frame, "unmask", field.handle, before)));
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
    this.targets.clear();
    this.tokens.clear();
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
    const known = this.refs.get(ref);
    const frame = this.frames.find((one) => one.frameId === known?.frameId && one.sessionId === known.sessionId);
    if (known === undefined || frame === undefined) {
      return null;
    }
    const handle = await this.tracker.resolve(frame, known.backendNodeId);
    if (handle === null) {
      return null;
    }
    const target = this.targets.get(ref);
    const at = { frame, handle, backendNodeId: known.backendNodeId, ...(target === undefined ? {} : { target }) };
    return (await this.domFacts(at)) === null ? null : at;
  }

  /** What a token stands for. It serves once. */
  private take(token: string, ref: string | null): Checked {
    const checked = this.tokens.get(token);
    if (checked?.ref !== ref) {
      throw new Error(UNCHECKED);
    }
    this.tokens.delete(token);
    return checked;
  }

  /** The element of a ref, as it was when `token` was given. */
  private async require(ref: string, token: string): Promise<{ readonly at: Located; readonly facts: string }> {
    this.ensureActionable(ref);
    const at = await this.locate(ref);
    if (at === null) {
      throw new Error(STALE);
    }
    const { facts } = this.take(token, ref);
    await this.ensureUnchanged(at, facts);
    return { at, facts };
  }

  private ensureActionable(ref: string): void {
    if (this.refs.get(ref)?.readOnly === true) {
      throw new Error(READ_ONLY);
    }
  }

  /**
   * An element found for a target is told from its lookalikes by what is around it, such as its
   * row, and the page can change that without touching the element.
   */
  private async ensureAlone(at: Located): Promise<void> {
    if (at.target === undefined) {
      return;
    }
    const { nodes, complete } = await this.describable();
    const found = matches(nodes, at.target);
    if (!complete || found.length !== 1 || found[0] !== nodeOf(nodes, at)) {
      throw new Error(CHANGED);
    }
  }

  private async ensureUnchanged(at: Located, checked: string): Promise<void> {
    await this.ensureAlone(at);
    const facts = await this.factsOf(at);
    if (facts === null) {
      throw new Error(STALE);
    }
    if (checked !== facts) {
      throw new Error(CHANGED);
    }
  }

  /** Turns what the guards saw into an answer. Only a stopped event is sure to have done nothing. */
  private report(outcome: Outcome, stopped: string): void {
    if (outcome === "stray") {
      throw new Error(stopped);
    }
    if (outcome === "unknown") {
      throw new UncertainError(UNKNOWN);
    }
    if (this.tracker.dialogs > 0) {
      throw new UncertainError(DIALOG);
    }
  }

  private async domFacts(at: Located): Promise<DomFacts | null> {
    try {
      const facts = await this.tracker.call(at.frame, "facts", at.handle);
      if (facts === null) {
        return null;
      }
      const key = keyOf(at.frame.sessionId, at.backendNodeId);
      if (facts.secret) {
        this.secrets.add(key);
      }
      return { ...facts, secret: this.secrets.has(key) };
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        throw error;
      }
      return null; // Its document is gone, or it cannot be read.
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
    return factsText(dom, node, await this.tracker.call(at.frame, "address"));
  }

  private async describe(at: Located, ref: string | null): Promise<Inspected | null> {
    const { list, complete } = await this.tracker.frames();
    const trees = await this.trees(list);
    const scan = await this.scan(list);
    const dom = await this.domFacts(at);
    if (dom === null) {
      return null;
    }
    const { target, dialog } = await this.placedAt(at);
    const node = trees.nodes.find((one) => one.sessionId === at.frame.sessionId && one.backendDOMNodeId === at.backendNodeId && one.ignored !== true);
    const role = node === undefined ? "" : roleOf(node);
    const name = node === undefined ? "" : nameOf(node);
    const label = sameLabel(name);
    const twins = trees.nodes.filter((one) => one.ignored !== true && roleOf(one) === role && sameLabel(nameOf(one)) === label);
    const pageText = await this.totalText(list, complete, scan);
    const place = await this.tracker.call(at.frame, "place", at.handle);
    const index = node === undefined ? 0 : twins.indexOf(node) + 1;
    const frameUrl = await this.tracker.call(at.frame, "address");
    const token = randomUUID();
    this.tokens.set(token, { ref, at, facts: factsText(dom, node, frameUrl) });
    const [oldest] = this.tokens.keys();
    if (this.tokens.size > MAX_TOKENS && oldest !== undefined) {
      this.tokens.delete(oldest);
    }
    const unique = complete && trees.complete && node !== undefined && twins.length === 1;
    return {
      element: { role, name: redactor(scan.fields.values(), HIDDEN_NAME)(name), ...dom, unique },
      place: placeFor(target, unique, node === undefined ? null : pageText, [index, twins.length], dialog),
      position: `${place} (${String(index)} of ${String(twins.length)})`,
      pageText,
      frameUrl,
      token,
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

  private async textOf(frames: readonly Frame[], withFields: boolean): Promise<{ readonly text: string; readonly complete: boolean }> {
    const texts: string[] = [];
    let complete = true;
    let left = MAX_TOTAL_TEXT_CHARS;
    for (const frame of frames) {
      try {
        const read = await this.tracker.call(frame, "text", left, withFields, null);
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
   * The fields that hold typed text, in every frame and shadow root, closed ones included. A field
   * that cannot be read is secret. Fails when there are too many, or one in a frame that is not in
   * `frames`: nothing of the page is then shown.
   */
  private async scan(frames: readonly Frame[]): Promise<Scan> {
    const fields = new Map<string, Field>();
    let hidesText = false;
    const holds = this.isHeld ? null : this.holds;
    // All are counted before any is read: reading each takes round trips to the page.
    const found: { readonly sessionId: string; readonly frameId: string; readonly backendNodeId: number }[] = [];
    for (const root of frames.filter((frame) => frame.isSessionRoot)) {
      const { sessionId } = root;
      const document = await this.tracker.send<{ root: DomNode }>("DOM.getDocument", { depth: -1, pierce: true }, sessionId);
      const stack: { readonly node: DomNode; readonly frameId: string }[] = [{ node: document.root, frameId: root.frameId }];
      for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
        const { node, frameId } = item;
        hidesText ||= node.shadowRootType === "closed";
        for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
          stack.push({ node: child, frameId });
        }
        if (node.contentDocument !== undefined) {
          stack.push({ node: node.contentDocument, frameId: node.frameId ?? "" });
        }
        if (!holdsText(node)) {
          continue;
        }
        if (found.length >= MAX_FIELDS) {
          throw new Refusal("the page has too many fields to be read safely");
        }
        found.push({ sessionId, frameId, backendNodeId: node.backendNodeId });
      }
    }
    for (const { sessionId, frameId, backendNodeId } of found) {
      const frame = frames.find((one) => one.sessionId === sessionId && one.frameId === frameId);
      if (frame === undefined) {
        throw new Error("the page is changing: try again");
      }
      const field = await this.fieldAt(frame, backendNodeId);
      if (field !== null) {
        fields.set(keyOf(sessionId, backendNodeId), field);
      }
    }
    if (!this.isHeld && holds === this.holds) {
      this.recorder.hold(false); // All that the user typed is known now.
    }
    return { fields, hidesText };
  }

  /** `null` when the field was removed meanwhile: it is on no page any more. */
  private async fieldAt(frame: Frame, backendNodeId: number): Promise<Field | null> {
    const handle = await this.tracker.resolve(frame, backendNodeId);
    if (handle === null) {
      return null;
    }
    const key = keyOf(frame.sessionId, backendNodeId);
    let state: { readonly secret: boolean; readonly value: string } | null;
    try {
      state = await this.tracker.call(frame, "field", handle, this.secrets.has(key));
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        throw error;
      }
      state = { secret: true, value: "" };
    }
    if (state === null) {
      return null;
    }
    if (state.secret) {
      this.secrets.add(key);
      this.rememberTyped(state.value);
    }
    return { frame, handle, backendNodeId, ...state };
  }

  private rememberTyped(value: string): void {
    if (value.length < MIN_REDACTED_CHARS) {
      return;
    }
    this.typed.delete(value); // Last seen, last forgotten.
    this.typed.add(value);
    const [oldest] = this.typed;
    if (this.typed.size > MAX_TYPED && oldest !== undefined) {
      this.typed.delete(oldest);
    }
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

  /** Where to try a click, best first: the centre of each visible box of an element, then near its edges. */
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
        const middle = { x: (left + right) / 2, y: (top + bottom) / 2 };
        centres.push(middle);
        // Then beside what may be drawn in the middle, such as an icon made with <use>.
        const [dx, dy] = [(right - left) * EDGE, (bottom - top) * EDGE];
        centres.push({ ...middle, x: left + dx }, { ...middle, x: right - dx }, { ...middle, y: top + dy }, { ...middle, y: bottom - dy });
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
   * Runs `act` while every frame stops events that are not for `at`, and tells what came. `act`
   * calls `sending` right before its first input: until then a failure means nothing was done.
   * Refuses when a frame cannot be guarded, or comes while the guards are set.
   */
  private async guarded(at: Located | null, types: readonly string[], act: (sending: () => void) => Promise<void>): Promise<Outcome> {
    const { armed, target, version } = await this.arm(at, types);
    const since = Date.now();
    const state = { sent: false };
    try {
      await act(() => {
        if (this.tracker.version !== version || Date.now() - since > ACT_WITHIN_MS) {
          throw new Error(UNSTABLE);
        }
        state.sent = true;
      });
    } catch (error) {
      await this.disarm(armed);
      throw state.sent && !(error instanceof Refusal) ? new UncertainError(UNKNOWN) : error;
    }
    const seen = await this.disarm(armed);
    const results = [...seen.values()];
    if (results.includes("timeout") || results.includes("mixed")) {
      return "unknown";
    }
    const isHit = results.includes("hit");
    if (results.includes("stray")) {
      return isHit ? "unknown" : "stray";
    }
    if (isHit) {
      return "hit";
    }
    // The page went away, as it does when a link is followed.
    return seen.get(target) === "gone" ? "gone" : "unknown";
  }

  private async arm(
    at: Located | null,
    types: readonly string[],
  ): Promise<{ readonly armed: readonly Frame[]; readonly target: Frame; readonly version: number }> {
    for (let attempt = 1; attempt <= STABLE_ATTEMPTS; attempt++) {
      const { version } = this.tracker;
      const { list, complete } = await this.tracker.frames();
      const root = this.rootOf(list);
      const target = at?.frame ?? root;
      // The target's document through the handle its element belongs to.
      const frames = [target, ...list.filter((frame) => frame.frameId !== target.frameId)];
      const results = complete
        ? await Promise.allSettled(
            frames.map((frame) =>
              this.tracker.call(frame, "guard", frame === target ? (at?.handle ?? null) : null, types, at === null && frame === root, GUARD_MS),
            ),
          )
        : [];
      if (complete && results.every(({ status }) => status === "fulfilled") && this.tracker.version === version) {
        return { armed: frames, target, version };
      }
      await this.disarm(frames);
    }
    throw new Error(UNSTABLE);
  }

  private async disarm(frames: readonly Frame[]): Promise<ReadonlyMap<Frame, GuardResult | "gone" | "timeout">> {
    this.tracker.allowCleanup();
    const results = await Promise.all(
      frames.map((frame) => this.tracker.call(frame, "release").catch((error: unknown) => (error instanceof PageTimeoutError ? "timeout" : "gone"))),
    );
    return new Map(frames.map((frame, index) => [frame, results[index] ?? "gone"]));
  }
}

function nodeOf(nodes: readonly AxNode[], { frame, backendNodeId }: Located): AxNode | undefined {
  return nodes.find((node) => node.sessionId === frame.sessionId && node.frameId === frame.frameId && node.backendDOMNodeId === backendNodeId);
}

function factsText(dom: DomFacts, node: AxNode | undefined, frameUrl: string): string {
  const shown = node !== undefined && node.ignored !== true;
  return JSON.stringify([shown ? roleOf(node) : "", shown ? nameOf(node) : "", dom, frameUrl]);
}

/** A text for the model, at its limit, which says when a part of the page is missing. */
function shortened(text: string, isWhole: boolean): string {
  return isWhole ? clipText(text, MAX_PAGE_TEXT_CHARS) : `${PARTIAL}\n${clipText(text, MAX_PAGE_TEXT_CHARS - PARTIAL.length - 1)}`;
}

/** Removes what the secret fields hold from any text: a page may repeat it in a label. */
function redactor(fields: Iterable<Field>, mark: string): (text: string) => string {
  const secrets = [...new Set([...fields].filter((field) => field.secret).map((field) => field.value))]
    .filter((value) => value.length >= MIN_REDACTED_CHARS)
    .sort((a, b) => b.length - a.length);
  return (text) => secrets.reduce((result, secret) => result.replaceAll(secret, mark), text);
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
