/**
 * The page as the agent reads it: one line per element it can act on, from the accessibility tree.
 *
 * Names and values are written by the page. They are quoted on one line, so a label cannot forge
 * a second element or a ref. Pure.
 */

import { clipText } from "./text";

/** Longest page text given to the model in one call, in characters. */
export const MAX_PAGE_TEXT_CHARS = 30_000;
const MAX_LABEL_CHARS = 200;
const TRUNCATED = "(the rest of the page is left out)";

interface AxValue {
  readonly value?: unknown;
}

/** The part of a DevTools `AXNode` used here, with where the node lives. */
export interface AxNode {
  /** Unique in the list: the driver prefixes it with the frame. */
  readonly nodeId: string;
  readonly ignored?: boolean;
  readonly role?: AxValue;
  readonly name?: AxValue;
  readonly value?: AxValue;
  readonly properties?: readonly { readonly name: string; readonly value: AxValue }[];
  readonly parentId?: string;
  readonly childIds?: readonly string[];
  readonly backendDOMNodeId?: number;
  readonly frameId?: string;
  /** The DevTools session of the node's frame; empty for the page's own. */
  readonly sessionId?: string;
  /** Checked not to be a password or card field: only then is its value shown. */
  readonly readable?: boolean;
  /** A password or card field: nothing inside it is shown. */
  readonly secret?: boolean;
  /** The origin of the document of its frame. Only set to describe or find an element. */
  readonly origin?: string;
  /** What a secret field holds was taken out of its name. */
  readonly redacted?: boolean;
}

/** What a ref stands for. */
export interface AxRef {
  readonly backendNodeId: number;
  readonly frameId: string;
  readonly sessionId: string;
  /** Can be read, not acted on. */
  readonly readOnly?: true;
}

const INTERACTIVE: ReadonlySet<string> = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider",
  "spinbutton", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem",
  // Chromium's own names, for what ARIA has no role for.
  "DisclosureTriangle", "DisclosureTriangleGrouped", "Date", "DateTime", "InputTime", "ColorWell",
]);
/** Parts of the page that get a read-only ref. */
const READABLE: ReadonlySet<string> = new Set(["table", "grid", "treegrid", "article"]);
/** These only when named: without a name most are menus and wrappers. */
const READABLE_NAMED: ReadonlySet<string> = new Set(["region", "form", "list", "LayoutTable"]);
/** Shown without a ref, so the model knows where it is. */
const CONTEXT: ReadonlySet<string> = new Set(["heading", "dialog", "alertdialog", "alert", "status"]);
/** Focusable, but never a control: the page itself and its frames. */
const CONTAINERS: ReadonlySet<string> = new Set(["RootWebArea", "WebArea", "Iframe", "IframePresentational"]);
/** Fields Chromium builds out of smaller ones ("Day", "Month"...): they are filled whole. */
const WHOLE: ReadonlySet<string> = new Set(["Date", "DateTime", "InputTime"]);
const STATES = ["checked", "selected", "expanded", "disabled"] as const;

function textOf(value: AxValue | undefined): string {
  const raw = value?.value;
  return typeof raw === "string" || typeof raw === "number" ? String(raw) : "";
}

/** The role of a node, or an empty string. */
export function roleOf(node: AxNode): string {
  return textOf(node.role);
}

/** The accessible name of a node, or an empty string. */
export function nameOf(node: AxNode): string {
  return textOf(node.name);
}

/** The value of one property of a node (`focused`, `disabled`...). */
export function propertyOf(node: AxNode, name: string): unknown {
  return node.properties?.find((property) => property.name === name)?.value.value;
}

function quoted(text: string): string {
  return JSON.stringify(clipText(text.replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim(), MAX_LABEL_CHARS));
}

function isReadable(node: AxNode): boolean {
  const role = roleOf(node);
  return READABLE.has(role) || (READABLE_NAMED.has(role) && nameOf(node).trim() !== "");
}

/** Whether a node can be clicked, filled or chosen; others can at most be read. */
export function isInteractive(node: AxNode): boolean {
  const role = roleOf(node);
  return INTERACTIVE.has(role) || (propertyOf(node, "focusable") === true && !CONTAINERS.has(role) && nameOf(node).trim() !== "");
}

function lineOf(node: AxNode): string {
  const parts = [roleOf(node), quoted(nameOf(node))];
  const value = textOf(node.value);
  if (node.secret === true) {
    parts.push("(secret field: only the user may fill it)");
  } else if (node.readable === true && value !== "") {
    parts.push(`value=${quoted(value)}`);
  }
  for (const state of STATES) {
    const set = propertyOf(node, state);
    if (set === true || set === "true" || set === "mixed") {
      parts.push(state);
    } else if (state === "expanded" && set === false) {
      parts.push("collapsed");
    }
  }
  return parts.join(" ");
}

/**
 * Writes the page as text and numbers what can be acted on or read, from `firstRef` on. Only an element
 * that is in the text gets a ref.
 */
export function buildSnapshot(nodes: readonly AxNode[], firstRef = 1): { text: string; refs: ReadonlyMap<string, AxRef> } {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const refs = new Map<string, AxRef>();
  const lines: string[] = [];
  const seen = new Set<string>();
  // A stack, not recursion: the page decides how deep its tree is.
  const stack = nodes.filter((node) => node.parentId === undefined || !byId.has(node.parentId)).reverse();
  let size = 0;
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (seen.has(node.nodeId)) {
      continue;
    }
    seen.add(node.nodeId);
    const backendNodeId = node.backendDOMNodeId;
    const actionable = backendNodeId !== undefined && isInteractive(node);
    const hasRef = backendNodeId !== undefined && (actionable || isReadable(node));
    if (node.ignored !== true && (hasRef || (CONTEXT.has(roleOf(node)) && nameOf(node).trim() !== ""))) {
      const ref = `e${String(firstRef + refs.size)}`;
      const line = hasRef ? `[${ref}] ${lineOf(node)}${actionable ? "" : " (read only)"}` : lineOf(node);
      if (size + line.length + 1 + TRUNCATED.length > MAX_PAGE_TEXT_CHARS) {
        lines.push(TRUNCATED);
        break;
      }
      size += line.length + 1;
      lines.push(line);
      if (hasRef) {
        refs.set(ref, { backendNodeId, frameId: node.frameId ?? "", sessionId: node.sessionId ?? "", ...(actionable ? {} : { readOnly: true }) });
      }
    }
    if (node.secret !== true && !WHOLE.has(roleOf(node))) {
      for (const id of [...(node.childIds ?? [])].reverse()) {
        const child = byId.get(id);
        if (child !== undefined) {
          stack.push(child);
        }
      }
    }
  }
  return { text: lines.join("\n"), refs };
}
