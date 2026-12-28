/**
 * Describes an element so that a replay can find it again, and finds it. Pure.
 *
 * The page is hostile, and a wrong match could delete or buy the wrong thing: texts are compared
 * whole, never by a part of them, and an element that cannot be described without a secret, or
 * whole, is not described. Nothing here guesses: the caller refuses zero or several matches.
 */

import type { ElementPlace } from "./agent-types";
import { type AxNode, nameOf, roleOf } from "./ax-snapshot";
import { escapeTemplate, MAX_WITHIN, type Target } from "./library";
import { digest } from "./request";

/** Longest name, zone or row that is described. Never cut: two cut texts could be equal. */
const MAX_PART_CHARS = 1000;
/** A row with more nodes than this is not read: rows inside rows would cost their square. */
const MAX_ROW_NODES = 1000;
/** How many rows around an element are looked at. */
const MAX_ROW_LEVELS = 5;

const DIALOGS: ReadonlySet<string> = new Set(["dialog", "alertdialog"]);
const ZONES: ReadonlySet<string> = new Set([...DIALOGS, "form", "region"]);
/** Chromium takes a table without headers for layout: its rows are rows all the same. */
const ROWS: ReadonlySet<string> = new Set(["row", "listitem", "article", "LayoutTableRow"]);
const TABLES: ReadonlySet<string> = new Set(["table", "grid", "treegrid", "LayoutTable"]);
const CELLS: ReadonlySet<string> = new Set(["cell", "gridcell", "columnheader", "rowheader", "LayoutTableCell"]);
const TEXTS: ReadonlySet<string> = new Set(["StaticText", "image", "img"]);
/** What these hold was typed or chosen: it is no part of the text of a row. */
const FIELDS: ReadonlySet<string> = new Set(["textbox", "searchbox", "combobox", "listbox", "spinbutton", "Date", "DateTime", "InputTime"]);
/** What they say is what they do, not which row this is. A link is not one: it often holds the name. */
const CONTROLS: ReadonlySet<string> = new Set([
  "button", "checkbox", "radio", "switch", "slider", "tab", "menuitem", "menuitemcheckbox", "menuitemradio",
  "DisclosureTriangle", "DisclosureTriangleGrouped",
]);

/** What a countdown shows: `1:05`, `9 s`, `2 minutes`. Never any other number, nor an amount: they say what is agreed to. */
const TIMER =
  /(?<![\p{L}\p{Nd}:.,]|\p{Sc}\s*)(?:\d{1,2}(?::\d{2}){1,2}(?![\p{L}\p{Nd}:]|[.,]\d)|\d+\s*(?:s|secs?|seconds?|secondes?|mins?|minutes?)(?![\p{L}\p{Nd}]))/giu;
const WORDS = /[\p{L}\p{N}]/u;

// What a heading says that is not which heading it is. Narrow on purpose: a number or a date is most
// often which record is shown ("Order #1042", "Bookings 24 December"), and those stay compared.
const COUNT = String.raw`\d{1,3}(?:[ ,.]\d{3})*\+?`;
const COUNTED = String.raw`(?:items?|results?|messages?|orders?|entries|entry|records?|unread|new|éléments?|résultats?|commandes?)`;
/** `Orders (12)`, `Inbox [3]`: after a plural or a box of messages, so that `Room (12)` is not one. */
const BRACKETED = new RegExp(String.raw`(?<=(?:s|inbox|cart|basket|panier|unread|new))\s*[(\[]\s*${COUNT}\s*[)\]]$`, "iu");
/** `12 orders`, `Orders · 12 results`. */
const COUNT_OF = new RegExp(String.raw`(^|[-–—·|,:]\s*)${COUNT}\s+(${COUNTED})$`, "iu");
const MONTH = String.raw`(?:jan|feb|fév|mar|apr|avr|may|mai|jun|juin|jul|juil|aug|aoû|sep|oct|nov|dec|déc)[\p{L}.]*`;
const DAY = String.raw`(?:mon|tue|wed|thu|fri|sat|sun|lun|mer|jeu|ven|sam|dim)[\p{L}.]*`;
/** A date or a time, after words that say it is when the page was made. */
const AS_OF = new RegExp(
  String.raw`((?:last )?updated|as of|refreshed|today|mis à jour|aujourd'hui)(?:[\s,:·–—-]*(?:on |at |le |à )?(?:\d{1,4}(?:st|nd|rd|th|er|h)?|${MONTH}|${DAY}|am|pm)(?![\p{L}\p{N}])[\s,:./-]*)+$`,
  "iu",
);

/** A heading without what changes in it by itself. Only compared when none is exactly the recorded one. */
function steady(heading: string): string {
  const made = heading
    .replace(AS_OF, "$1")
    .replace(BRACKETED, "")
    // The word stays, in the singular: `1 order` is what `12 orders` becomes.
    .replace(COUNT_OF, (_found, before: string, noun: string) => `${before}# ${noun.replace(/s$/iu, "")}`)
    .replace(/[\s,:·|–—-]+$/u, "");
  return WORDS.test(made) ? made : heading;
}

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
  readonly table: AxNode | null;
  /** In a secret field, or one itself. */
  readonly secret: boolean;
}

interface RowTexts {
  /** Everything but controls, fields and the element looked for. */
  readonly text: string;
  /**
   * Has words that may name the row. Those of pictures and links may only say what they show or do
   * ("File", "Edit"), but for a link with a number or an address in it. They stay in `text`: next
   * to "Paid", the name in a link is what tells two rows apart.
   */
  readonly isTelling: boolean;
  /** Nothing is beside the element, but for the rows inside this one. */
  readonly isAlone: boolean;
  /** The outermost cells. */
  readonly cells: readonly { readonly node: AxNode; readonly text: string }[];
}

/** A cell of the row of an element, for the user to choose what names the row. */
export interface RowCell {
  /** For `Target.column`: the header, or the index from 0 when there is none that is unique. */
  readonly column: string;
  readonly text: string;
  /** Whether a target with this cell fits the element alone. */
  readonly isUnique: boolean;
}

interface Layout {
  readonly byId: ReadonlyMap<string, AxNode>;
  readonly places: ReadonlyMap<AxNode, Place>;
  /** The first row with column headers of each table. */
  readonly headers: ReadonlyMap<AxNode, AxNode>;
  /** How many nodes a row has, itself included, but for what is not read in it. */
  readonly sizes: ReadonlyMap<AxNode, number>;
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

/** Whether nothing in a node is part of the text of a row. */
function isLeftOut(node: AxNode): boolean {
  const role = roleOf(node);
  // The number of a list item is its place, and another item takes it.
  return node.secret === true || FIELDS.has(role) || CONTROLS.has(role) || role === "ListMarker";
}

/** Walks the page in its order, once. A stack, not recursion: the page decides how deep it is. */
function layoutOf(nodes: readonly AxNode[]): Layout {
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const places = new Map<AxNode, Place>();
  const headers = new Map<AxNode, AxNode>();
  for (const root of nodes.filter((node) => node.parentId === undefined || !byId.has(node.parentId))) {
    // Of this frame only.
    let heading: AxNode | null = null;
    const stack: (Omit<Place, "heading"> & { readonly node: AxNode })[] = [
      { node: root, zone: null, row: null, table: null, secret: false },
    ];
    for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
      const { node } = item;
      if (places.has(node)) {
        continue;
      }
      const secret = item.secret || node.secret === true;
      places.set(node, { zone: item.zone, heading, row: item.row, table: item.table, secret });
      const role = node.ignored === true ? "" : roleOf(node);
      const isNamed = role !== "" && labelOf(node) !== "";
      if (role === "heading" && isNamed) {
        heading = node;
      }
      const zone: Zone | null = ZONES.has(role) && isNamed ? { node, outer: item.zone, depth: (item.zone?.depth ?? 0) + 1 } : item.zone;
      const row = ROWS.has(role) ? node : item.row;
      const table = TABLES.has(role) ? node : item.table;
      if (role === "columnheader" && item.row !== null && item.table !== null && !headers.has(item.table)) {
        headers.set(item.table, item.row);
      }
      for (const child of childrenOf(byId, node).reverse()) {
        stack.push({ node: child, zone, row, table, secret });
      }
    }
  }
  const sizes = new Map<AxNode, number>();
  // Children come after their parent, so from the end each count is whole when it is added.
  for (const node of [...places.keys()].reverse()) {
    const size = isLeftOut(node) ? 1 : (sizes.get(node) ?? 0) + 1;
    sizes.set(node, size);
    const parent = node.parentId === undefined ? undefined : byId.get(node.parentId);
    if (parent !== undefined) {
      sizes.set(parent, (sizes.get(parent) ?? 0) + size);
    }
  }
  return { byId, places, headers, sizes };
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

/** Reads a row, for `element` in it. `null` when it holds a secret or is too long. */
function readRow({ byId, sizes }: Layout, row: AxNode, element: AxNode): RowTexts | null {
  if ((sizes.get(row) ?? 0) > MAX_ROW_NODES) {
    return null; // Told at once: thousands of elements may be in such rows.
  }
  const whole: string[] = [];
  const cells: { readonly node: AxNode; readonly parts: string[] }[] = [];
  const seen = new Set<AxNode>();
  interface Item {
    readonly node: AxNode;
    readonly cell: string[] | null;
    readonly inLink: boolean;
    /** In the element itself: that its name is there says nothing of the row. */
    readonly isOwn: boolean;
    readonly inInnerRow: boolean;
  }
  const stack: Item[] = [{ node: row, cell: null, inLink: false, isOwn: false, inInnerRow: false }];
  let isTelling = false;
  let isAlone = true;
  let size = 0;
  for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
    const { node } = item;
    const role = roleOf(node);
    const isOwn = item.isOwn || node === element;
    const inInnerRow = item.inInnerRow || (node !== row && ROWS.has(role));
    const isBeside = !isOwn && !inInnerRow && node.ignored !== true && role !== "ListMarker";
    if (isBeside && (isLeftOut(node) || role === "link" || (TEXTS.has(role) && WORDS.test(labelOf(node))))) {
      isAlone = false;
    }
    if (seen.has(node) || isLeftOut(node)) {
      continue;
    }
    seen.add(node);
    if (TEXTS.has(role)) {
      if (node.ignored !== true) {
        if (node.redacted === true) {
          return null;
        }
        const text = labelOf(node);
        size += text.length + 1;
        item.cell?.push(text);
        if (!isOwn) {
          whole.push(text);
          isTelling ||= role === "StaticText" && (item.inLink ? /[\p{Nd}@]/u : WORDS).test(text);
        }
      }
    } else {
      let { cell } = item;
      if (cell === null && CELLS.has(role)) {
        cell = [];
        cells.push({ node, parts: cell });
      }
      const inLink = item.inLink || role === "link";
      // One by one: a row may have more children than a call can have arguments.
      for (const child of childrenOf(byId, node).reverse()) {
        stack.push({ node: child, cell, inLink, isOwn, inInnerRow });
      }
    }
    if (size > MAX_PART_CHARS || seen.size > MAX_ROW_NODES) {
      return null;
    }
  }
  return { text: shownText(whole.join(" ")), isTelling, isAlone, cells: cells.map(({ node, parts }) => ({ node, text: shownText(parts.join(" ")) })) };
}

/** The rows around a node, innermost first. */
function* rowsAround({ places }: Layout, node: AxNode): Generator<AxNode> {
  let row = places.get(node)?.row ?? null;
  for (let level = 0; row !== null && level < MAX_ROW_LEVELS; level++) {
    yield row;
    row = places.get(row)?.row ?? null;
  }
}

/**
 * The texts that name the row of a node: of each row around it that says something of its own,
 * innermost first. A link alone in its list item, as in a menu, is named by itself, unless a row
 * around it says anything. Empty: nothing tells this row from another. `null`: it cannot be read.
 */
function rowNames(layout: Layout, node: AxNode): string[] | null {
  const names: string[] = [];
  let isMenuItem = roleOf(node) === "link";
  let isNearest = true;
  for (const row of rowsAround(layout, node)) {
    const texts = readRow(layout, row, node);
    if (texts === null) {
      if (names.length === 0) {
        return null;
      }
      break;
    }
    if (texts.isTelling) {
      names.push(texts.text);
    }
    isMenuItem &&= isNearest ? roleOf(row) === "listitem" && texts.isAlone : !WORDS.test(texts.text);
    isNearest = false;
  }
  return names.length === 0 && isMenuItem ? [labelOf(node)] : names;
}

/** The names of the columns of a row: only headers that are sure to be above the right cell. */
function columnsOf({ places, headers, byId }: Layout, row: AxNode, count: number): string[] {
  const table = places.get(row)?.table ?? null;
  const header = table === null ? undefined : headers.get(table);
  const found = header === undefined ? [] : childrenOf(byId, header).filter((cell) => CELLS.has(roleOf(cell)));
  const names = found.length === count ? found.map((cell) => (cell.redacted === true ? "" : labelOf(cell))) : [];
  return Array.from({ length: count }, (_value, index) => {
    const name = names[index] ?? "";
    const isName = name !== "" && !/^\d+$/u.test(name) && name.length <= MAX_PART_CHARS && names.indexOf(name) === names.lastIndexOf(name);
    return isName ? name : String(index);
  });
}

interface Cell {
  readonly node: AxNode;
  readonly text: string;
  readonly column: string;
}

/** The cells of the nearest row that has some. `null`: a row cannot be read. */
function cellsAround(layout: Layout, node: AxNode): Cell[] | null {
  for (const row of rowsAround(layout, node)) {
    const texts = readRow(layout, row, node);
    if (texts === null) {
      return null;
    }
    const { cells } = texts;
    if (cells.length > 0) {
      const columns = columnsOf(layout, row, cells.length);
      return cells.map((cell, index) => ({ ...cell, column: columns[index] ?? "" }));
    }
  }
  return [];
}

type Zoned = Pick<Target, "role" | "name" | "within" | "frame">;

/**
 * The elements that fit everything in a target but its row. `isLoose`: the counts and dates of a
 * heading do not count; the name of a zone or of a dialog always does.
 */
function alikeOf({ places }: Layout, nodes: readonly AxNode[], target: Zoned, isLoose = false): AxNode[] {
  const name = shownText(target.name);
  const within = target.within.map(shownText);
  return nodes.filter((node) => {
    const place = places.get(node);
    if (place === undefined || node.ignored === true || node.origin !== target.frame || roleOf(node) !== target.role || labelOf(node) !== name) {
      return false;
    }
    const zones = around(place);
    const reads = (zone: AxNode, text: string): string => (isLoose && roleOf(zone) === "heading" ? steady(text) : text);
    return zones?.length === within.length && zones.every((zone, index) => reads(zone, labelOf(zone)) === reads(zone, within[index] ?? ""));
  });
}

/** Those of `alike` in the row that `row` names; with them, any whose row cannot be read: it may be that one. */
function inRow(layout: Layout, alike: readonly AxNode[], row: string, column: string | undefined): AxNode[] {
  const found: AxNode[] = [];
  const unsure: AxNode[] = [];
  for (const node of alike) {
    if ((layout.places.get(node)?.row ?? null) === null) {
      continue;
    }
    const texts =
      column === undefined ? rowNames(layout, node) : (cellsAround(layout, node)?.filter((cell) => cell.column === column).map((cell) => cell.text) ?? null);
    if (texts === null) {
      unsure.push(node);
    } else if (texts.includes(row)) {
      found.push(node);
    }
  }
  return found.length === 0 ? [] : [...found, ...unsure];
}

/** Whether a text holds a card number: any 13 to 19 digits in a row with a valid check digit. */
export function holdsCard(text: string): boolean {
  return (text.match(/\d(?:[ -]?\d){12,}/gu) ?? []).some((run) => {
    const digits = Array.from(run.replace(/\D/gu, ""), Number);
    // From each last digit back, as the check digit is the last one.
    return digits.some((_digit, last) => {
      let sum = 0;
      for (let length = 1; length <= 19 && length <= last + 1; length++) {
        const digit = digits[last + 1 - length] ?? 0;
        const doubled = length % 2 === 0 ? digit * 2 : digit;
        sum += doubled > 9 ? doubled - 9 : doubled;
        if (length >= 13 && sum % 10 === 0) {
          return true;
        }
      }
      return false;
    });
  });
}

/** Whether the last of some digits is the check digit of a card number (Luhn). */
function passesCheck(digits: readonly number[]): boolean {
  const sum = digits.toReversed().reduce((total, digit, index) => {
    const doubled = index % 2 === 1 ? digit * 2 : digit;
    return total + (doubled > 9 ? doubled - 9 : doubled);
  }, 0);
  return sum % 10 === 0;
}

/**
 * Whether a text shows a whole number that is one of a card, in one piece or in the groups cards
 * have. Stricter than `holdsCard`, which one long id in ten passes.
 */
export function showsCard(text: string): boolean {
  const numbers = text.matchAll(/(?<![\d-]|\d\.)(?:\d{13,19}|\d{4}([ +-])(?:\d{4}\1\d{4}\1\d{1,7}|\d{6}\1\d{4,5}))(?![\d-])/gu);
  return Array.from(numbers).some(([number]) => isCard(number.replaceAll("+", " ")));
}

/** Whether a text is a card number and nothing else: 13 to 19 digits as issuers give them. */
export function isCard(text: string): boolean {
  const digits = text.replace(/[ -]/gu, "");
  return /^[2-6]\d{12,18}$/u.test(digits) && passesCheck(Array.from(digits, Number));
}

/** What names the row of an element in a target. `null`: nothing does, or it cannot be read. */
function rowOf(layout: Layout, node: AxNode, alike: readonly AxNode[], isRecorded: boolean): Pick<Target, "row" | "column"> | null {
  const names = rowNames(layout, node);
  const cells = cellsAround(layout, node);
  if (names === null || cells === null) {
    return null;
  }
  // The one cell the page itself says names the row. No other is ever guessed: a status can be
  // alone in its table today, and be that of another row tomorrow.
  const [header, ...others] = cells.filter((cell) => roleOf(cell.node) === "rowheader" && cell.text !== "");
  if (header !== undefined && others.length === 0 && inRow(layout, alike, header.text, header.column).length === 1) {
    return { row: header.text, column: header.column };
  }
  // For a replay, the identifier of the record stands for its row: a status beside it changes.
  if (isRecorded) {
    const [id, ...more] = cells.filter(isIdentifier);
    // An address of mail may be that of a person the record is about, not of the record.
    const isWeak = id?.text.includes("@") === true && cells.some((cell) => cell !== id && isIdHeader(cell.column) && cell.text !== "");
    if (id !== undefined && more.length === 0 && !isWeak && inRow(layout, alike, id.text, id.column).length === 1) {
      return { row: id.text, column: id.column };
    }
  }
  const row = names.find((name) => inRow(layout, alike, name, undefined).length === 1) ?? names[0];
  return row === undefined ? null : { row };
}

/** Columns that hold what names a record for good. */
const ID_HEADER = /(?:^|[^\p{L}])(?:id|ref|reference|référence|order|commande|invoice|facture|ticket|sku|code|number|numéro|no\.|n°|e-?mail)(?![\p{L}])|#/iu;
/** A date is none. */
const DATE_HEADER = /(?<!\p{L})(?:date|time|day)(?!\p{L})/iu;
/** `#1042`, `INV-2024-003`, `ORD1042` or an address of mail: never a bare number, which may be a count or a rank. */
const ID_SHAPE = /^(?:#\d{3,}|[A-Z]{2,8}(?:[-_/]?\d{2,}){1,3}|[^\s@]+@[^\s@]+\.[^\s@]+)$/u;

function isIdHeader(column: string): boolean {
  return ID_HEADER.test(column) && !DATE_HEADER.test(column);
}

function isIdentifier({ column, text }: Cell): boolean {
  return isIdHeader(column) && ID_SHAPE.test(text);
}

/**
 * The description of `node`, always with its row when it is in one: alone in a list today, it may
 * be another one that is alone tomorrow. `row` is escaped, as a library file holds it. `null` when
 * there is no name, nothing names its row, or a secret would be told. The description may still fit
 * several elements: check it with {@link matches}. `isAccount`: a secret field may be described, by its
 * label alone, as the browser fills it with a test account.
 */
export function targetOf(nodes: readonly AxNode[], node: AxNode, { isRecorded = false, isAccount = false }: { readonly isRecorded?: boolean; readonly isAccount?: boolean } = {}): Target | null {
  const layout = layoutOf(nodes);
  const place = layout.places.get(node);
  const zones = place === undefined ? null : around(place);
  if (place === undefined || zones === null || (place.secret && !isAccount) || node.ignored === true || [node, ...zones].some((one) => one.redacted === true)) {
    return null;
  }
  const { origin = "" } = node;
  const target: Target = { role: roleOf(node), name: labelOf(node), within: zones.map(labelOf), frame: origin };
  if (target.role === "" || target.name === "" || !/^https?:/u.test(origin)) {
    return null;
  }
  const found = place.row === null ? {} : rowOf(layout, node, alikeOf(layout, nodes, target), isRecorded);
  if (found === null) {
    return null;
  }
  const { row, column } = found;
  if ([target.name, ...target.within, row ?? "", column ?? ""].some((part) => part.length > MAX_PART_CHARS || holdsCard(part))) {
    return null;
  }
  return { ...target, ...(row === undefined ? {} : { row: escapeTemplate(row) }), ...(column === undefined ? {} : { column }) };
}

/** `text` between quotes it cannot close. */
function quoted(text: string): string {
  return `"${text.replace(/["\\]/gu, "\\$&")}"`;
}

/**
 * The text of the outermost dialog around `node`, whether it has a name or not: "Delete" in one that asks about a
 * draft is not "Delete" in one that asks about the account. `undefined`: it is in none. `null`: it hides a secret.
 * What its fields hold is left out.
 */
export function dialogText(nodes: readonly AxNode[], node: AxNode): string | null | undefined {
  const byId = new Map(nodes.map((one) => [one.nodeId, one]));
  let dialog: AxNode | undefined;
  const above = new Set<AxNode>(); // The page may give a cycle.
  for (let one: AxNode | undefined = node; one !== undefined && !above.has(one); one = one.parentId === undefined ? undefined : byId.get(one.parentId)) {
    above.add(one);
    if (one.ignored !== true && DIALOGS.has(roleOf(one))) {
      dialog = one;
    }
  }
  if (dialog === undefined) {
    return undefined;
  }
  const texts: string[] = [];
  const seen = new Set<AxNode>();
  const stack = [dialog];
  for (let one = stack.pop(); one !== undefined; one = stack.pop()) {
    if (seen.has(one) || one.secret === true || FIELDS.has(roleOf(one))) {
      continue;
    }
    seen.add(one);
    if (TEXTS.has(roleOf(one)) && one.ignored !== true) {
      if (one.redacted === true) {
        return null;
      }
      texts.push(labelOf(one));
    }
    // One by one: a node may have more children than a call can have arguments.
    for (const child of childrenOf(byId, one).reverse()) {
      stack.push(child);
    }
  }
  return texts.join("\n");
}

/** What two looks at a dialog compare: its text, but for a countdown. */
function lookOf(dialog: string): string {
  return dialog.replace(TIMER, "0:00");
}

/**
 * What an approval that lasts must know of an element besides its name. `target`: its description, when it fits it
 * alone; `dialog`: see {@link dialogText}. Its row, its headings and its zones count even when nothing else has its
 * name: tomorrow the same address may show another one there. Without a description, all that is left is its
 * rank (`among`: which one of how many) in a page that shows the same text.
 */
export function placeFor(
  target: Target | null,
  isUnique: boolean,
  pageText: string | null,
  among: readonly [index: number, count: number],
  dialog?: string | null,
): ElementPlace {
  if (target !== null && dialog !== null) {
    const { within, frame, row, column } = target;
    if (isUnique && row === undefined && within.length === 0 && dialog === undefined) {
      return "alone";
    }
    const zone = within.length === 0 ? "with this exact name" : `within ${within.map(quoted).join(", ")}`;
    const text = `${row === undefined ? zone : `in the row ${quoted(row)}`}${dialog === undefined ? "" : ", while its dialog shows this same text"}`;
    const keyWith = (shown: string | null): string => digest({ within, frame, row: row ?? null, column: column ?? null, dialog: shown });
    return { kind: "described", key: keyWith(dialog ?? null), look: keyWith(typeof dialog === "string" ? lookOf(dialog) : null), text };
  }
  // The whole page may change all the time, but not what the dialog asks.
  const look = typeof dialog === "string" ? digest(lookOf(dialog)) : "";
  if (pageText === null) {
    return look === "" ? "unknown" : { kind: "unknown", look };
  }
  return { kind: "page", key: digest([...among, pageText]), look, text: `at this place (${String(among[0])} of ${String(among[1])}), while the page shows this same text` };
}

/** Every element that `target`, with its templates filled, may describe. Only one alone may be acted on. */
export function matches(nodes: readonly AxNode[], target: Target): AxNode[] {
  const layout = layoutOf(nodes);
  const exact = alikeOf(layout, nodes, target);
  // Several that fit once loosened are all given: the caller acts on none.
  const alike = exact.length > 0 ? exact : alikeOf(layout, nodes, target, true);
  if (target.row === undefined) {
    // It was in no row when it was recorded.
    return alike.filter((node) => layout.places.get(node)?.row === null);
  }
  return inRow(layout, alike, shownText(target.row), target.column === undefined ? undefined : shownText(target.column));
}

/**
 * The cells of the row of `node`, for the user to choose the one that names it. `text` is as shown:
 * a target needs it escaped. Empty when there are none or the row holds a secret.
 */
export function rowCells(nodes: readonly AxNode[], node: AxNode): RowCell[] {
  const layout = layoutOf(nodes);
  const place = layout.places.get(node);
  const within = place === undefined ? null : around(place);
  if (within === null) {
    return [];
  }
  const alike = alikeOf(layout, nodes, { role: roleOf(node), name: labelOf(node), within: within.map(labelOf), frame: node.origin ?? "" });
  // Each row is read once: a page decides how many there are.
  const others = alike.filter((one) => one !== node).map((one) => cellsAround(layout, one));
  return (cellsAround(layout, node) ?? [])
    .filter(({ text, column }) => text !== "" && !holdsCard(text) && !holdsCard(column))
    .map(({ text, column }) => ({
      column,
      text,
      isUnique: others.every((cells) => cells?.every((cell) => cell.column !== column || cell.text !== text) ?? false),
    }));
}
