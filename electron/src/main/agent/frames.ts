/**
 * The frames of the agent's tab over the DevTools protocol, frames of other sites included (each
 * of those is a session of its own), and our isolated world in each of them.
 *
 * A DevTools node number is only unique in one renderer process: after a navigation the same
 * number can be another element. So a frame is known here by a handle on its document, which dies
 * with it, and no element is used without checking that it belongs to that document.
 */

import { operationSource, type PageOperations } from "./page-library";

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

/** Longest wait for one protocol answer: a page can block its own renderer for ever. */
const ANSWER_TIMEOUT_MS = 10_000;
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

export class FrameTracker {
  /** The sessions of the frames of other sites, with the session each one is embedded in. */
  private readonly children = new Map<string, string>();
  private readonly attaching = new Set<Promise<void>>();
  private readonly failed = new Set<string>();
  private started: Promise<void> | null = null;

  constructor(private readonly port: DebuggerPort) {
    port.onEvent((method, params, sessionId) => {
      this.onEvent(method, params, sessionId);
    });
  }

  /** Sends one command; refuses after {@link ANSWER_TIMEOUT_MS}. */
  async send<T = unknown>(method: string, params: object = {}, sessionId = ""): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new PageTimeoutError());
      }, ANSWER_TIMEOUT_MS);
    });
    try {
      const answer = sessionId === "" ? this.port.send(method, params) : this.port.send(method, params, sessionId);
      return (await Promise.race([answer, timeout])) as T;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Lists the frames as they are now. Fails when the page itself cannot be read. */
  async frames(): Promise<Frames> {
    this.started ??= this.attach("");
    try {
      await this.started;
    } catch (error) {
      this.started = null;
      throw error;
    }
    while (this.attaching.size > 0) {
      await Promise.all(this.attaching);
    }
    const list = await this.framesOf("");
    let complete = list.complete && this.failed.size === 0;
    const all = [...list.list];
    for (const sessionId of [...this.children.keys()]) {
      try {
        const found = await this.framesOf(sessionId);
        all.push(...found.list);
        complete &&= found.complete;
      } catch {
        // Gone meanwhile, or unreadable: either way the page was not read whole.
        complete = false;
      }
    }
    return { list: all, complete };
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

  private async attach(sessionId: string): Promise<void> {
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  }

  private onEvent(method: string, params: unknown, sessionId: string): void {
    if (method === "Target.attachedToTarget") {
      const { sessionId: child, targetInfo } = params as { sessionId: string; targetInfo: { type: string } };
      if (targetInfo.type !== "iframe") {
        return;
      }
      this.children.set(child, sessionId);
      const work = this.attach(child)
        .catch(() => {
          if (this.children.has(child)) {
            this.failed.add(child); // Its own frames of other sites stay unseen.
          }
        })
        .finally(() => this.attaching.delete(work));
      this.attaching.add(work);
    } else if (method === "Target.detachedFromTarget") {
      const { sessionId: child } = params as { sessionId: string };
      this.children.delete(child);
      this.failed.delete(child);
    }
  }
}
