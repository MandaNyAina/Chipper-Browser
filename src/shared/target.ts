/**
 * Describes an element so that a replay can find it again, and finds it. Pure.
 *
 * The page is hostile, and a wrong match could delete or buy the wrong thing: texts are compared
 * whole, never by a part of them, and an element that cannot be described without a secret, or
 * whole, is not described. Nothing here guesses: the caller refuses zero or several matches.
 */

import { type AxNode, nameOf, roleOf } from "./ax-snapshot";
import { escapeTemplate, MAX_WITHIN, type Target } from "./library";

/** Longest name, zone or row that is described. Never cut: two cut texts could be equal. */
const MAX_PART_CHARS = 1000;
/** A row with more nodes than this is not read: rows inside rows would cost their square. */
const MAX_ROW_NODES = 1000;

const ZONES: ReadonlySet<string> = new Set(["dialog", "alertdialog", "form", "region"]);
const ROWS: ReadonlySet<string> = new Set(["row", "listitem"]);
const TEXTS: ReadonlySet<string> = new Set(["StaticText", "image", "img"]);
/** What these hold was typed or chosen: it is no part of the text of a row. */
const FIELDS: ReadonlySet<string> = new Set(["textbox", "searchbox", "combobox", "listbox", "spinbutton", "Date", "DateTime", "InputTime"]);

/** A named zone and those around it. Shared between nodes, so a deep tree costs nothing more. */
interface Zone {
  readonly node: AxNode;
  readonly outer: Zone | null;
  readonly depth: number;
}

/** Where a node is in its frame. */
interface Place {
  readonly zone: Zone | null;
  readonly heading: AxNode | null;
  readonly row: AxNode | null;
  /** In a secret field, or one itself. */
  readonly secret: boolean;
}

interface Layout {
  readonly byId: ReadonlyMap<string, AxNode>;
  readonly places: ReadonlyMap<AxNode, Place>;
}

/** A text as a person reads it: lookalikes made with invisible characters are the same. */
export function shownText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
}

function labelOf(node: AxNode): string {
  return shownText(nameOf(node));
}

function childrenOf(byId: ReadonlyMap<string, AxNode>, node: AxNode): AxNode[] {
  return (node.childIds ?? []).flatMap((id) => byId.get(id) ?? []);
}

/** Walks the page in its order, once. A stack, not recursion: the page decides how deep it is. */
function layoutOf(nodes: readonly AxNode[]): Layout {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const places = new Map<AxNode, Place>();
  for (const root of nodes.filter((node) => node.parentId === undefined || !byId.has(node.parentId))) {
    // Of this frame only.
    let heading: AxNode | null = null;
    const stack: { readonly node: AxNode; readonly zone: Zone | null; readonly row: AxNode | null; readonly secret: boolean }[] = [
      { node: root, zone: null, row: null, secret: false },
    ];
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      const { node } = item;
      if (places.has(node)) {
        continue;
      }
      const secret = item.secret || node.secret === true;
      places.set(node, { zone: item.zone, heading, row: item.row, secret });
      const role = node.ignored === true ? "" : roleOf(node);
      const isNamed = role !== "" && labelOf(node) !== "";
      if (role === "heading" && isNamed) {
        heading = node;
      }
      const zone: Zone | null = ZONES.has(role) && isNamed ? { node, outer: item.zone, depth: (item.zone?.depth ?? 0) + 1 } : item.zone;
      const row = ROWS.has(role) ? node : item.row;
      for (const child of childrenOf(byId, node).reverse()) {
        stack.push({ node: child, zone, row, secret });
      }
    }
  }
  return { byId, places };
}

/** The zones around an element, outermost first, then the heading before it. `null`: too many. */
function around({ zone, heading }: Place): AxNode[] | null {
  if ((zone?.depth ?? 0) + (heading === null ? 0 : 1) > MAX_WITHIN) {
    return null;
  }
  const found = heading === null ? [] : [heading];
  for (let one = zone; one !== null; one = one.outer) {
    found.unshift(one.node);
  }
  return found;
}

/** The text of a row without what its fields hold. `null` when it holds a secret or is too long. */
function rowText(byId: ReadonlyMap<string, AxNode>, row: AxNode): string | null {
  const parts: string[] = [];
  const seen = new Set<AxNode>();
  const stack = [row];
  let size = 0;
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (seen.has(node)) {
      continue;
    }
    seen.add(node);
    const role = roleOf(node);
    if (node.secret === true || FIELDS.has(role)) {
      continue;
    }
    if (TEXTS.has(role)) {
      if (node.ignored !== true) {
        const text = labelOf(node);
        size += text.length + 1;
        if (node.redacted === true) {
          return null;
        }
        parts.push(text);
      }
    } else {
      // One by one: a row may have more children than a call can have arguments.
      for (const child of childrenOf(byId, node).reverse()) {
        stack.push(child);
      }
    }
    if (size > MAX_PART_CHARS || seen.size > MAX_ROW_NODES) {
      return null;
    }
  }
  return shownText(parts.join(" "));
}

function matching({ byId, places }: Layout, nodes: readonly AxNode[], target: Target): AxNode[] {
  const name = shownText(target.name);
  const within = target.within.map(shownText);
  const row = target.row === undefined ? null : shownText(target.row);
  return nodes.filter((node) => {
    const place = places.get(node);
    if (place === undefined || node.ignored === true || node.origin !== target.frame || roleOf(node) !== target.role || labelOf(node) !== name) {
      return false;
    }
    const zones = around(place);
    if (zones?.length !== within.length || !zones.every((zone, index) => labelOf(zone) === within[index])) {
      return false;
    }
    return row === null || (place.row !== null && rowText(byId, place.row) === row);
  });
}

/** Whether a text holds a card number: 13 to 19 digits with a valid check digit. */
function holdsCard(text: string): boolean {
  return (text.match(/\d(?:[ -]?\d){12,18}/gu) ?? []).some((run) => {
    const digits = Array.from(run.replace(/\D/gu, ""), Number).reverse();
    const sum = digits.reduce((total, digit, index) => {
      const doubled = index % 2 === 1 ? digit * 2 : digit;
      return total + (doubled > 9 ? doubled - 9 : doubled);
    }, 0);
    return sum % 10 === 0;
  });
}

/**
 * The description of `node`, with its row only when the rest fits several elements. `row` is
 * escaped, as a library file holds it. `null` when there is no name, or a secret would be told.
 * The description may still fit several elements: check it with {@link matches}.
 */
export function targetOf(nodes: readonly AxNode[], node: AxNode): Target | null {
  const layout = layoutOf(nodes);
  const place = layout.places.get(node);
  const zones = place === undefined ? null : around(place);
  if (place === undefined || zones === null || place.secret || node.ignored === true || [node, ...zones].some((one) => one.redacted === true)) {
    return null;
  }
  const { origin = "" } = node;
  const target: Target = { role: roleOf(node), name: labelOf(node), within: zones.map(labelOf), frame: origin };
  if (target.role === "" || target.name === "" || !/^https?:/u.test(origin)) {
    return null;
  }
  const isRepeated = matching(layout, nodes, target).length > 1;
  const row = isRepeated && place.row !== null ? rowText(layout.byId, place.row) : "";
  if (row === null || [target.name, ...target.within, row].some((part) => part.length > MAX_PART_CHARS || holdsCard(part))) {
    return null;
  }
  return row === "" ? target : { ...target, row: escapeTemplate(row) };
}

/** Every element that `target`, with its templates filled, describes. Only one may be acted on. */
export function matches(nodes: readonly AxNode[], target: Target): AxNode[] {
  return matching(layoutOf(nodes), nodes, target);
}
