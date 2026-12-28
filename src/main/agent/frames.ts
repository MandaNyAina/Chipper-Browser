/**
 * The frames of the agent's tab over the DevTools protocol, frames of other sites included (each
 * of those is a session of its own), and our isolated world in each of them.
 *
 * A DevTools node number is only unique in one renderer process: after a navigation the same
 * number can be another element. So a frame is known here by a handle on its document, which dies
 * with it, and no element is used without checking that it belongs to that document.
 */

import { operationSource, type PageOperations, SHADOW_HOOK_SOURCE, STARTUP_SOURCE } from "./page-library";

/** The DevTools protocol of one tab, as Electron's `webContents.debugger` gives it. */
export interface DebuggerPort {
  send(method: string, params?: object, sessionId?: string): Promise<unknown>;
  onEvent(listener: (method: string, params: unknown, sessionId: string) => void): void;
}

/** One document of the page. */
export interface Frame {
  readonly frameId: string;
  /** Empty for the session of the page itself. */
  readonly sessionId: string;
  /** The first frame of its session: coordinates are relative to its viewport. */
  readonly isSessionRoot: boolean;
  readonly contextId: number;
  /** Handle on the document, in our isolated world. */
  readonly document: string;
}

/** Every frame that could be reached. */
export interface Frames {
  readonly list: readonly Frame[];
  /** False when a frame could not be read: nothing may then be said of the whole page. */
  readonly complete: boolean;
}

/** A handle on an element of a frame, in our isolated world. */
export interface Handle {
  readonly objectId: string;
}

interface FrameTree {
  readonly frame: { readonly id: string };
  readonly childFrames?: readonly FrameTree[];
}

type Operation = keyof PageOperations;
type Argument = Handle | string | number | boolean | null | readonly string[];

/** Longest one operation may take, whatever the page does. */
const OPERATION_MS = 20_000;
/** Longest wait for a frame of another site: an advert that hangs must not stop the rest. */
const FRAME_ANSWER_MS = 3000;
/** Left to clean the page up when an operation ran out of time. */
const CLEANUP_MS = 2000;
/** Longest wait for the process of a page to end. */
const CRASH_MS = 5000;
/** More frames than this, and the page is not read whole. */
const MAX_FRAMES = 200;
/** A page that opens more dialogs than this holds the browser, not the user's attention. */
const MAX_DIALOGS = 20;
const MAX_ATTACH_ROUNDS = 5;
const GROUP = "chipper-agent";

/** The page did not answer in time. Not a sign that an element is gone. */
export class PageTimeoutError extends Error {
  constructor() {
    super("the page does not respond");
  }
}

function isHandle(argument: Argument): argument is Handle {
  return typeof argument === "object" && argument !== null && "objectId" in argument;
}

/** A dialog that a page opened, as DevTools tells it. */
export interface PageDialog {
  readonly type: "alert" | "confirm" | "prompt" | "beforeunload";
  readonly message: string;
}

export class FrameTracker {
  /** The sessions of the frames of other sites, with the session each one is embedded in. */
  private readonly children = new Map<string, string>();
  private readonly attaching = new Set<Promise<void>>();
  /** Sessions that could not be set up: their own frames may be unseen. */
  private readonly failed = new Set<string>();
  /** Sessions that let a command time out during this operation. */
  private readonly hung = new Set<string>();
  private started: Promise<void> | null = null;
  /** Ends the waits for the page, when its process is gone. */
  private readonly waits = new Set<() => void>();
  private deadline = 0;
  private crashed: Promise<void> = Promise.resolve();
  private changes = 0;
  private closedDialogs = 0;
  /** Dialogs since the page of the tab changed. */
  private pageDialogs = 0;

  constructor(
    private readonly port: DebuggerPort,
    /** Ends the process of the page. */
    private readonly crash: () => Promise<void>,
    /** Told of each dialog, which is then accepted unless it asks for a text. Absent: all are refused. */
    private readonly onDialog?: (dialog: PageDialog) => void,
  ) {
    port.onEvent((method, params, sessionId) => {
      this.onEvent(method, params, sessionId);
    });
  }

  /** Settles when a page that had to be ended is gone, or after a while: one loaded before would go with it. */
  get ended(): Promise<void> {
    return this.crashed;
  }

  /** Starts the clock of an operation. */
  begin(limitMs = OPERATION_MS): void {
    this.deadline = Date.now() + Math.min(limitMs, OPERATION_MS);
    this.hung.clear();
    this.closedDialogs = 0;
  }

  /** Leaves time to undo what an operation did to the page. */
  allowCleanup(): void {
    this.deadline = Math.max(this.deadline, Date.now() + CLEANUP_MS);
  }

  /** Grows whenever a document or a frame comes. */
  get version(): number {
    return this.changes;
  }

  /** A frame did not answer during this operation: reading again would not help. */
  get hasHung(): boolean {
    return this.hung.size > 0;
  }

  /** The JavaScript dialogs closed since the operation began. */
  get dialogs(): number {
    return this.closedDialogs;
  }

  /** Sends one command, and refuses when the time of the operation, or of the frame, is over. */
  async send<T = unknown>(method: string, params: object = {}, sessionId = ""): Promise<T> {
    if (this.hung.has(sessionId)) {
      throw new PageTimeoutError();
    }
    try {
      return (await this.inTime(() => this.post(method, params, sessionId), sessionId)) as T;
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        // The command's name only: it tells what a heavy page is stuck on, and nothing of the page.
        process.stderr.write(`[chipper] agent: no answer to ${method} (${sessionId === "" ? "page" : "frame"})\n`);
      }
      throw error;
    }
  }

  private async inTime<T>(work: () => Promise<T>, sessionId = ""): Promise<T> {
    const left = this.deadline - Date.now();
    if (left <= 0) {
      throw new PageTimeoutError();
    }
    let timer: NodeJS.Timeout | undefined;
    let giveUp = (): void => undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      giveUp = () => {
        this.hung.add(sessionId);
        reject(new PageTimeoutError());
      };
      this.waits.add(giveUp);
      timer = setTimeout(
        giveUp,
        sessionId === "" ? left : Math.min(left, FRAME_ANSWER_MS),
      );
    });
    try {
      return await Promise.race([work(), timeout]);
    } finally {
      clearTimeout(timer);
      this.waits.delete(giveUp);
    }
  }

  /** Prepares the tab. Does not wait: before its first page a tab does not answer. */
  start(): void {
    if (this.started === null) {
      const started = this.setUp("");
      this.started = started;
      started.catch(() => {
        this.abandon(started); // Tried again, and reported, by `frames`.
      });
    }
  }

  /** Bounded: every later operation waits for this. */
  private async waitForEnd(ending: Promise<void>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CRASH_MS);
    });
    // A failure is not told here: the next operation finds out what the page is worth.
    await Promise.race([ending.catch(() => undefined), timeout]);
    clearTimeout(timer);
  }

  private stopWaiting(): void {
    this.hung.add("");
    for (const giveUp of [...this.waits]) {
      giveUp();
    }
  }

  private abandon(started: Promise<void> | null): void {
    if (this.started === started) {
      this.started = null;
    }
  }

  /** Lists the frames as they are now. Fails when the page itself cannot be read. */
  async frames(): Promise<Frames> {
    this.start();
    const { started } = this;
    try {
      await this.inTime(() => started ?? Promise.resolve());
    } catch (error) {
      this.abandon(started);
      throw error;
    }
    for (const sessionId of this.failed) {
      this.track(sessionId);
    }
    for (let round = 0; this.attaching.size > 0 && round < MAX_ATTACH_ROUNDS; round++) {
      await this.inTime(() => Promise.all(this.attaching));
    }
    const sessions = [...this.children.keys()];
    const main = await this.framesOf("");
    // Together: each frame that hangs costs its whole wait.
    const others = await Promise.all(
      sessions.slice(0, MAX_FRAMES).map((id) => this.framesOf(id).catch((): Frames => ({ list: [], complete: false }))),
    );
    const list = [main, ...others].flatMap((found) => found.list);
    const complete =
      [main, ...others].every((found) => found.complete) && this.failed.size === 0 && this.attaching.size === 0 && sessions.length <= MAX_FRAMES;
    return { list: list.slice(0, MAX_FRAMES), complete: complete && list.length <= MAX_FRAMES };
  }

  parentSession(sessionId: string): string {
    return this.children.get(sessionId) ?? "";
  }

  /** Lets go of every handle given out so far. */
  async release(): Promise<void> {
    await Promise.allSettled(["", ...this.children.keys()].map((id) => this.send("Runtime.releaseObjectGroup", { objectGroup: GROUP }, id)));
  }

  /** A handle on a node, or `null` when it is not there any more. */
  async resolve(frame: Frame, backendNodeId: number): Promise<Handle | null> {
    try {
      const { object } = await this.send<{ object: { objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId, executionContextId: frame.contextId, objectGroup: GROUP },
        frame.sessionId,
      );
      return object.objectId === undefined ? null : { objectId: object.objectId };
    } catch (error) {
      if (error instanceof PageTimeoutError) {
        throw error;
      }
      return null;
    }
  }

  /** Runs one of our operations in a frame and gives back its result. */
  async call<K extends Operation>(frame: Frame, operation: K, ...args: Argument[]): Promise<ReturnType<PageOperations[K]>> {
    const { value } = await this.run(frame, operation, args, true);
    return value as ReturnType<PageOperations[K]>;
  }

  /** Runs an operation that gives back an element. */
  async find(frame: Frame, operation: "active" | "label" | "middle", ...args: Argument[]): Promise<Handle | null> {
    const { objectId } = await this.run(frame, operation, args, false);
    return objectId === undefined ? null : { objectId };
  }

  /** The DevTools numbers of an element, and of the frame it holds when it is an `<iframe>`. */
  async describe(frame: Frame, handle: Handle): Promise<{ readonly backendNodeId: number; readonly frameId?: string }> {
    const { node } = await this.send<{ node: { backendNodeId: number; frameId?: string } }>("DOM.describeNode", { objectId: handle.objectId }, frame.sessionId);
    return node;
  }

  private async run(
    frame: Frame,
    operation: Operation,
    args: readonly Argument[],
    returnByValue: boolean,
  ): Promise<{ readonly value?: unknown; readonly objectId?: string }> {
    const answer = await this.send<{ result: { value?: unknown; objectId?: string }; exceptionDetails?: unknown }>(
      "Runtime.callFunctionOn",
      {
        objectId: frame.document,
        functionDeclaration: operationSource(operation),
        arguments: args.map((argument) => (isHandle(argument) ? { objectId: argument.objectId } : { value: argument })),
        returnByValue,
        objectGroup: GROUP,
        silent: true,
      },
      frame.sessionId,
    );
    if (answer.exceptionDetails !== undefined) {
      // The details may quote the page: they are not repeated.
      throw new Error("the page could not be examined");
    }
    return answer.result;
  }

  private async framesOf(sessionId: string): Promise<Frames> {
    const { frameTree } = await this.send<{ frameTree: FrameTree }>("Page.getFrameTree", {}, sessionId);
    const list: Frame[] = [];
    let complete = true;
    const queue = [frameTree];
    for (let tree = queue.shift(); tree !== undefined; tree = queue.shift()) {
      const isSessionRoot = tree === frameTree;
      queue.push(...(tree.childFrames ?? []));
      if (list.length >= MAX_FRAMES) {
        return { list, complete: false };
      }
      try {
        list.push(await this.enter(tree.frame.id, sessionId, isSessionRoot));
      } catch (error) {
        if (isSessionRoot) {
          throw error;
        }
        complete = false;
      }
    }
    return { list, complete };
  }

  private async enter(frameId: string, sessionId: string, isSessionRoot: boolean): Promise<Frame> {
    const { executionContextId } = await this.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId, worldName: GROUP },
      sessionId,
    );
    const { result } = await this.send<{ result: { objectId?: string } }>(
      "Runtime.evaluate",
      { expression: "document", contextId: executionContextId, objectGroup: GROUP, silent: true },
      sessionId,
    );
    if (result.objectId === undefined) {
      throw new Error("the page could not be examined");
    }
    return { frameId, sessionId, isSessionRoot, contextId: executionContextId, document: result.objectId };
  }

  private post(method: string, params: object, sessionId: string): Promise<unknown> {
    return sessionId === "" ? this.port.send(method, params) : this.port.send(method, params, sessionId);
  }

  /**
   * Asks for the frames of other sites, for the dialogs, and for our library at the start of every
   * document. A new frame waits for this before its first script runs.
   */
  private async setUp(sessionId: string): Promise<void> {
    const wait = sessionId === "" ? OPERATION_MS : FRAME_ANSWER_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new PageTimeoutError());
      }, wait);
    });
    const commands = [
      this.post("Page.enable", {}, sessionId),
      this.post("Page.addScriptToEvaluateOnNewDocument", { source: STARTUP_SOURCE, worldName: GROUP, runImmediately: true }, sessionId),
      this.post("Page.addScriptToEvaluateOnNewDocument", { source: SHADOW_HOOK_SOURCE }, sessionId),
      this.post(
        "Target.setAutoAttach",
        // No type filter: a worker it leaves out would still wait, for ever.
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
        sessionId,
      ),
    ];
    try {
      await Promise.race([Promise.all(commands), timeout]);
    } finally {
      clearTimeout(timer);
      if (sessionId !== "") {
        // Even after a failure, or the frame never loads. Only now: sent along with the others it
        // comes before the frame starts to wait, and is lost.
        void this.post("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => undefined);
      }
    }
  }

  private track(child: string): void {
    const work: Promise<void> = this.setUp(child)
      .then(
        () => {
          this.failed.delete(child);
        },
        () => {
          if (this.children.has(child)) {
            this.failed.add(child);
          }
        },
      )
      .finally(() => this.attaching.delete(work));
    this.attaching.add(work);
  }

  private accepts({ type, message }: PageDialog): boolean {
    this.onDialog?.({ type, message });
    return this.onDialog !== undefined && type !== "prompt";
  }

  private onEvent(method: string, params: unknown, sessionId: string): void {
    switch (method) {
      case "Page.frameNavigated":
        this.changes++;
        if (sessionId === "" && (params as { frame: { parentId?: string } }).frame.parentId === undefined) {
          this.pageDialogs = 0;
        }
        break;
      case "Page.frameAttached":
        this.changes++;
        break;
      case "Inspector.targetCrashed":
        if (sessionId === "") {
          this.stopWaiting();
        }
        break;
      case "Page.javascriptDialogOpening":
        // A dialog stops the page, and "yes" is the user's to say.
        this.closedDialogs += this.onDialog === undefined ? 1 : 0;
        this.pageDialogs++;
        if (this.pageDialogs > MAX_DIALOGS) {
          if (this.pageDialogs === MAX_DIALOGS + 1) {
            this.crashed = this.waitForEnd(this.crash());
            this.stopWaiting();
          }
          break;
        }
        void this.post("Page.handleJavaScriptDialog", { accept: this.accepts(params as PageDialog) }, sessionId).catch(() => undefined);
        break;
      case "Target.attachedToTarget": {
        const { sessionId: child, targetInfo } = params as { sessionId: string; targetInfo: { type: string } };
        this.changes++;
        if (targetInfo.type === "iframe") {
          this.children.set(child, sessionId);
          this.track(child);
        } else {
          // Not ours to examine, but it waits for a debugger all the same.
          void this.post("Runtime.runIfWaitingForDebugger", {}, child).catch(() => undefined);
        }
        break;
      }
      case "Target.detachedFromTarget": {
        const { sessionId: child } = params as { sessionId: string };
        this.children.delete(child);
        this.failed.delete(child);
        break;
      }
    }
  }
}
