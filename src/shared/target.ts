/**
 * Describes an element so that a replay can find it again, and finds it. Pure.
 *
 * The page is hostile, and a wrong match could delete or buy the wrong thing: texts are compared
 * whole, never by a part of them, and an element that cannot be described without a secret, or
 * whole, is not described. Nothing here guesses: the caller refuses zero or several matches.
 */

import { type AxNode, nameOf, roleOf } from "./ax-snapshot";
import { escapeTemplate, MAX_WITHIN, type Target } from "./library";
import { plainWords } from "./text";

/** Longest name, zone or row that is described. Never cut: two cut texts could be equal. */
const MAX_PART_CHARS = 1000;
/** A row with more nodes than this is not read: rows inside rows would cost their square. */
const MAX_ROW_NODES = 1000;
/** With fewer rows, nothing tells the name of a row from its status. */
const MIN_ROWS = 3;
/** With more, the whole text is used rather than reading them all. */
const MAX_ROWS = 1000;

const ZONES: ReadonlySet<string> = new Set(["dialog", "alertdialog", "form", "region"]);
/** Chromium takes a table without headers for layout: its rows are rows all the same. */
const ROWS: ReadonlySet<string> = new Set(["row", "listitem", "LayoutTableRow"]);
const TEXTS: ReadonlySet<string> = new Set(["StaticText", "image", "img"]);
/** What these hold was typed or chosen: it is no part of the text of a row. */
const FIELDS: ReadonlySet<string> = new Set(["textbox", "searchbox", "combobox", "listbox", "spinbutton", "Date", "DateTime", "InputTime"]);
const CELLS: ReadonlySet<string> = new Set(["cell", "gridcell", "columnheader", "rowheader", "LayoutTableCell"]);
const BLOCKS: ReadonlySet<string> = new Set(["paragraph", "heading", "generic"]);
/** What they say is what they do, not which row this is. A link is not one: it often holds the name. */
const CONTROLS: ReadonlySet<string> = new Set(["button", "checkbox", "radio", "switch", "tab", "menuitem"]);
/** Units, dates and currencies, in English and French, as `plainWords` gives them. */
const PASSING_WORDS: ReadonlySet<string> = new Set(
  (
    "s sec second seconds seconde secondes m min mins minute minutes h hr hrs hour hours heure heures d day days j jour jours w week weeks semaine semaines " +
    "mo month months mois y yr year years an ans annee annees ago il y a in last just now today yesterday tomorrow aujourd hui hier demain at on the le am pm " +
    "jan january janv janvier feb february fev fevr fevrier mar march mars apr april avr avril may mai jun june juin jul july juil juillet aug august aout " +
    "sep sept september septembre oct october octobre nov november novembre dec december decembre " +
    "mon monday tue tuesday wed wednesday thu thursday fri friday sat saturday sun sunday lundi mardi mercredi jeudi vendredi samedi dimanche " +
    "eur euro euros usd us dollars gbp chf cad aud jpy ar ariary mga t z utc gmt st nd rd th er"
  ).split(" "),
);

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

interface Block {
  readonly outer: Block | null;
  readonly parts: string[];
  /** Has text of its own, not only in the blocks inside it. */
  hasText: boolean;
  readonly isCell: boolean;
}

interface RowTexts {
  readonly whole: string;
  /** The text of each cell, or of each block of text when there are no cells. */
  readonly cells: readonly string[];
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

/** The texts of a row without what its fields hold. `null` when it holds a secret or is too long. */
function readRow(byId: ReadonlyMap<string, AxNode>, row: AxNode): RowTexts | null {
  const whole: string[] = [];
  const blocks: Block[] = [];
  const lines: { readonly block: Block; readonly text: string }[] = [];
  const seen = new Set<AxNode>();
  const stack: { readonly node: AxNode; readonly block: Block | null }[] = [{ node: row, block: { outer: null, parts: [], hasText: false, isCell: false } }];
  let size = 0;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { node } = item;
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
        if (node.redacted === true) {
          return null;
        }
        const text = labelOf(node);
        size += text.length + 1;
        whole.push(text);
        if (item.block !== null && role === "StaticText" && text !== "") {
          item.block.hasText = true;
          lines.push({ block: item.block, text });
        }
      }
    } else {
      let { block } = item;
      if (node !== row && (CONTROLS.has(role) || ROWS.has(role))) {
        block = null; // In the text of the row only.
      } else if (block !== null && !block.isCell && node.ignored !== true && (CELLS.has(role) || BLOCKS.has(role))) {
        block = { outer: block, parts: [], hasText: false, isCell: CELLS.has(role) };
        blocks.push(block);
      }
      // One by one: a row may have more children than a call can have arguments.
      for (const child of childrenOf(byId, node).reverse()) {
        stack.push({ node: child, block });
      }
    }
    if (size > MAX_PART_CHARS || seen.size > MAX_ROW_NODES) {
      return null;
    }
  }
  for (const { block, text } of lines) {
    // "John <span>Smith</span>" is one text: a part of a line never stands for the row.
    let line = block;
    for (let outer = block.outer; outer !== null; outer = outer.outer) {
      line = outer.hasText ? outer : line;
    }
    line.parts.push(text);
  }
  const cells = blocks.some((block) => block.isCell) ? blocks.filter((block) => block.isCell) : blocks;
  return { whole: shownText(whole.join(" ")), cells: cells.map((block) => shownText(block.parts.join(" "))) };
}

/** Whether a text can be in another row tomorrow: an amount, a date, a duration, a small number. */
function isPassing(text: string): boolean {
  if (/^#?\d{4,}$/u.test(text) && !/^(?:19|20)\d\d$/u.test(text)) {
    return false; // The number of an order.
  }
  return plainWords(text).every((word) => /^\p{N}+$/u.test(word) || PASSING_WORDS.has(word));
}

/**
 * What stands for the row of an element: its shortest cell, when it names the row. A status can be
 * alone in its table and still pass to another row, so the cells of its column must all differ, in
 * enough rows to tell. Otherwise the whole text, which only fits the same row unchanged. `null`:
 * the row cannot be told.
 */
function rowOf({ byId, places }: Layout, row: AxNode, alike: readonly AxNode[]): string | null {
  const mine = readRow(byId, row);
  const rows = new Set(alike.flatMap((node) => places.get(node)?.row ?? []));
  if (mine === null || rows.size < MIN_ROWS || rows.size > MAX_ROWS) {
    return mine?.whole ?? null;
  }
  rows.delete(row);
  const others = [...rows].map((one) => readRow(byId, one));
  if (!others.every((one) => one !== null)) {
    return mine.whole;
  }
  const names = mine.cells.filter((cell, column) => {
    const values = others.map(({ cells }) => cells[column]);
    return (
      cell !== "" &&
      !isPassing(cell) &&
      new Set([cell, ...values]).size === others.length + 1 &&
      !others.some(({ whole, cells }) => whole === cell || cells.includes(cell))
    );
  });
  return names.reduce<string | null>((best, cell) => (best === null || cell.length < best.length ? cell : best), null) ?? mine.whole;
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
    if (row === null) {
      return true;
    }
    const texts = place.row === null ? null : readRow(byId, place.row);
    return texts !== null && (texts.whole === row || texts.cells.includes(row));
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
 * The description of `node`, always with its row when it is in one: alone in a list today, it may
 * be another one that is alone tomorrow. `row` is escaped, as a library file holds it. `null` when there is no name, or a secret would be told.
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
  const row = place.row === null ? "" : rowOf(layout, place.row, matching(layout, nodes, target));
  if (row === null || [target.name, ...target.within, row].some((part) => part.length > MAX_PART_CHARS || holdsCard(part))) {
    return null;
  }
  return row === "" ? target : { ...target, row: escapeTemplate(row) };
}

/** Every element that `target`, with its templates filled, describes. Only one may be acted on. */
export function matches(nodes: readonly AxNode[], target: Target): AxNode[] {
  return matching(layoutOf(nodes), nodes, target);
}
