/**
 * Tells the input the agent sends from the user's, in the agent's tab. Electron reports both with
 * the same events; the agent's come while its DevTools command is still running.
 *
 * Each event tells an input at most once, so one more press than the agent sent is the user's,
 * whichever came first. Positions are not compared: in a frame of another site they count from
 * that frame. Pure.
 */

/** The events that report one input, each at most once. */
export type InputSource = "input-event" | "before-mouse-event" | "before-input-event";

/** What the events say of an input. Only those of the keyboard have a key. */
export interface SeenInput {
  readonly type: string;
  readonly key?: string;
}

interface Expected {
  readonly params: SeenInput;
  readonly reported: Set<InputSource>;
}

const PRESSES: ReadonlySet<unknown> = new Set(["mouseDown", "keyDown", "rawKeyDown"]);
/** Held while leaving for another window, or at the start of a shortcut: nothing is done yet. */
const MODIFIERS: ReadonlySet<unknown> = new Set(["Meta", "Shift", "Control", "Alt", "CapsLock"]);

/** Whether an input is somebody doing something, not a pointer passing by. */
export function isPress(input: SeenInput): boolean {
  return PRESSES.has(input.type) && !MODIFIERS.has(input.key);
}

function isSame({ params }: Expected, input: SeenInput): boolean {
  return params.type === "mousePressed"
    ? input.type === "mouseDown"
    : input.type !== "mouseDown" && params.key === input.key;
}

export class OwnInputs {
  private readonly running = new Set<Expected>();

  /** @param pressed called for each press the agent sends: it is the gesture that opens a popup */
  constructor(private readonly pressed: () => void) {}

  /** Runs one DevTools command, and knows its input while it runs. */
  async during<T>(method: string, params: object, send: () => Promise<T>): Promise<T> {
    const input = params as SeenInput;
    const isMouse = method === "Input.dispatchMouseEvent" && input.type === "mousePressed";
    const isKey = method === "Input.dispatchKeyEvent" && (input.type === "keyDown" || input.type === "rawKeyDown");
    if (!isMouse && !isKey) {
      return send();
    }
    const expected: Expected = { params: input, reported: new Set() };
    this.running.add(expected);
    this.pressed();
    try {
      return await send();
    } finally {
      this.running.delete(expected);
    }
  }

  /** Whether an input just like this one is being sent. */
  isSending(input: SeenInput): boolean {
    return [...this.running].some((expected) => isSame(expected, input));
  }

  /** Whether the agent sent this input. A second one just like it is the user's. */
  claims(source: InputSource, input: SeenInput): boolean {
    for (const expected of this.running) {
      if (!expected.reported.has(source) && isSame(expected, input)) {
        expected.reported.add(source);
        return true;
      }
    }
    return false;
  }
}
