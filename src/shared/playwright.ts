/**
 * A saved test as a Playwright test, in the style of `playwright codegen`. Pure.
 *
 * The file is meant to be shared and committed, so it holds no value that was typed, chosen, given
 * as a parameter, put in an address or used to name a row: each is an environment variable, also
 * where a name or a text of the page repeats it. What a
 * page chose and the file must hold (names of elements, expected texts) is only ever written as a
 * string literal, and refused when it looks like a secret or a contact. A step that Playwright
 * cannot do as Chipper does it makes the whole export fail: nothing is left out in silence.
 */

import { type Entry, LibraryError, type LibraryStep, type Target, templateParts } from "./library";
import { holdsCredential, holdsSecret } from "./trace";
import { decoded } from "./text";

export interface PlaywrightExport {
  readonly fileName: string;
  readonly code: string;
  /** The environment variables the test reads, in the order of the steps. */
  readonly variables: readonly string[];
}

/** Email addresses and international phone numbers: the personal values that can be told by their shape. */
const CONTACT = /[^\s@/]+@[^\s@/]+\.\p{L}{2,}|\+\d(?:[\d ().-]{7,})\d/u;

/** The roles of Chromium's accessibility tree that `getByRole` knows under the same name. */
const ROLES: ReadonlySet<string> = new Set([
  "alert", "alertdialog", "application", "article", "banner", "blockquote", "button", "caption", "cell", "checkbox", "code", "columnheader",
  "combobox", "complementary", "contentinfo", "definition", "dialog", "directory", "document", "emphasis", "feed", "figure", "form",
  "grid", "gridcell", "group", "heading", "img", "insertion", "link", "list", "listbox", "listitem", "log", "main", "marquee", "math", "meter",
  "menu", "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "navigation", "note", "option", "paragraph", "progressbar", "radio",
  "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar", "search", "searchbox", "separator", "slider", "spinbutton", "status",
  "strong", "subscript", "superscript", "switch", "tab", "table", "tablist", "tabpanel", "term", "textbox", "time", "timer", "toolbar",
  "tooltip", "tree", "treegrid", "treeitem",
]);

const SCROLL_PIXELS = 600;
const EXPECT_MS = 15_000;

/** Words of a path after which comes a key of its own, whatever it looks like. */
const BEFORE_TOKEN = /^(?:activate|confirm|invite|invitation|join|key|magic|reset|s|share|token|unsubscribe|verify|session|auth)$/iu;
/** What follows one of them and is still a word of the site. */
const AFTER_TOKEN = /^(?:accept|new|index|confirm|password|email|account|request|success|done)$/iu;
const EXTENSION = /\.(?:html?|php|aspx?|jsp|json|xml|pdf|svg|png|jpe?g|css|js)$/iu;
const MAX_WORD_CHARS = 15;

/** Whether a piece of a path reads as a word, a year or a version: what a token seldom does. */
function isWord(piece: string): boolean {
  if (/^(?:\d{1,4}|v\d{1,2}|[A-Z]{2,5})$/u.test(piece)) {
    return true;
  }
  // `productDetails` is words written together; `XkQpZmRt` is not.
  const words = /^\p{Ll}+(?:\p{Lu}\p{Ll}{2,})+$/u.test(piece) ? piece.split(/(?=\p{Lu})/u) : [piece];
  return words.every((word) => {
    const plain = word.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    return /^\p{Lu}?\p{Ll}*$/u.test(word) && word.length <= MAX_WORD_CHARS && (plain.length <= 3 || /[aeiouy]/u.test(plain)) && !/[^aeiouy]{5}/u.test(plain);
  });
}

/**
 * Whether a part of a path may be an identifier or a token. On doubt it is one: a variable too many
 * only has to be set, a token in a shared file cannot be taken back. `before`: the part before it.
 */
function isOpaque(segment: string, before: string): boolean {
  const text = decoded(segment);
  if (BEFORE_TOKEN.test(before) && !AFTER_TOKEN.test(text) && text !== "") {
    return true;
  }
  return (text.match(/\d/gu)?.length ?? 0) >= 6 || !text.replace(EXTENSION, "").split(/[-_.~]/u).every((piece) => piece === "" || isWord(piece));
}

const UNSEEN = /[\u007f-\u009f\u2028\u2029\p{Bidi_Control}\p{Default_Ignorable_Code_Point}]/gu;

/** A string literal. Whatever it holds stays inside it, and nothing in it is hidden from a reader. */
function literal(text: string): string {
  return JSON.stringify(text).replace(UNSEEN, (character) =>
    Array.from({ length: character.length }, (_value, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, "0")}`).join(""),
  );
}

/** What the export needs beside its steps. */
type Helper = "value" | "under" | "outsideRows" | "inRow" | "frameOf";

const HELPERS: Readonly<Record<Helper, string>> = {
  value: `/** A value the file does not hold. */
function value(name: string): string {
  const found = process.env[name];
  if (found === undefined) {
    throw new Error(\`Set the environment variable \${name}.\`);
  }
  return found;
}`,
  under: `/** Chipper had the element under \`label\`: inside the zone of that name, or after the heading of that name. */
function under(page: Page, found: Locator, label: string): Locator {
  const named = { name: label, exact: true };
  const zone = page.getByRole("dialog", named).or(page.getByRole("alertdialog", named)).or(page.getByRole("form", named)).or(page.getByRole("region", named));
  return found.and(zone.locator("*").or(page.getByRole("heading", named).locator("xpath=following::*")));
}`,
  outsideRows: `/** Chipper had the element in no row, list item nor article. */
function outsideRows(page: Page): Locator {
  return page.locator(":not(tr *, li *, article *, [role=row] *, [role=listitem] *, [role=article] *)");
}`,
  inRow: `/** The one element of \`found\` in the row that reads \`wanted\`, or whose cell in \`column\` does: compared whole, as Chipper does. */
async function inRow(found: Locator, wanted: string, column: string | null): Promise<Locator> {
  const matching = (): Promise<number[]> =>
    found.evaluateAll((elements, [wanted, column]) => {
      const ROWS = "tr, li, article, [role=row], [role=listitem], [role=article]";
      const CELLS = "td, th, [role=cell], [role=gridcell], [role=columnheader], [role=rowheader]";
      const SKIPPED = "script, style, button, input, select, textarea, [role=button], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=textbox], [role=combobox], summary";
      const clean = (text: string): string => text.normalize("NFC").replace(/\\p{Default_Ignorable_Code_Point}/gu, "").replace(/[\\s\\p{Cc}]+/gu, " ").trim();
      const read = (root: Element, without: Element | null): string => {
        const parts: string[] = [];
        const walk = (node: Node): void => {
          if (node.nodeType === 3) {
            parts.push(node.textContent ?? "");
          } else if (node instanceof Element && node !== without && (node === root || !node.matches(SKIPPED)) && node.checkVisibility()) {
            if (node instanceof HTMLImageElement) parts.push(node.alt);
            node.childNodes.forEach(walk);
            parts.push(" ");
          }
        };
        walk(root);
        return clean(parts.join(""));
      };
      const cellsOf = (row: Element): Element[] => Array.from(row.querySelectorAll(CELLS)).filter((cell) => cell.parentElement?.closest(\`\${CELLS}, \${ROWS}\`) === row);
      const fits = (element: Element): boolean => {
        for (let row = element.parentElement?.closest(ROWS) ?? null, level = 0; row !== null && level < 5; row = row.parentElement?.closest(ROWS) ?? null, level++) {
          if (column === null) {
            if (read(row, element) === wanted) return true;
            continue;
          }
          const cells = cellsOf(row);
          if (cells.length === 0) continue;
          const table = row.closest("table, [role=table], [role=grid], [role=treegrid]");
          const header = table?.querySelector("th, [role=columnheader]")?.closest(ROWS);
          const names = header ? cellsOf(header).map((cell) => read(cell, null)) : [];
          const at = cells.findIndex((_cell, index) => {
            const name = names.length === cells.length ? (names[index] ?? "") : "";
            const isName = name !== "" && !/^\\d+$/u.test(name) && names.indexOf(name) === names.lastIndexOf(name);
            return (isName ? name : String(index)) === column;
          });
          const cell = cells[at];
          return cell !== undefined && read(cell, null) === wanted;
        }
        // A link alone in its list item is named by itself.
        return column === null && element.closest("li") !== null && read(element, null) === wanted && read(element.closest("li") as Element, element) === "";
      };
      return elements.flatMap((element, index) => (fits(element) ? [index] : []));
    }, [wanted, column] as const);
  await expect.poll(async () => (await matching()).length, { timeout: ${String(EXPECT_MS)} }).toBe(1);
  const [index = 0] = await matching();
  return found.nth(index);
}`,
  frameOf: `/** The one frame of \`origin\`. */
async function frameOf(page: Page, origin: string): Promise<Frame> {
  const matching = (): Frame[] => page.frames().filter((frame) => URL.canParse(frame.url()) && new URL(frame.url()).origin === origin);
  await expect.poll(() => matching().length, { timeout: ${String(EXPECT_MS)} }).toBe(1);
  return matching()[0] as Frame;
}`,
};

function refuse(reason: string): never {
  throw new LibraryError(`This test cannot be exported. ${reason}`);
}

/** Collects the variables and helpers the steps need. */
class Writer {
  readonly variables: string[] = [];
  readonly helpers = new Set<Helper>();
  private readonly params = new Map<string, string>();
  private step = 1;
  /** Of the page last opened. `null`: of a popup, whose address the file does not hold. */
  private origin: string | null = "";
  /** A step opens a popup: the page of the test changes. */
  hasPopup = false;
  /** Checks to write before the step being written. */
  private arrivals: string[] = [];

  /** The values the steps keep in variables, each with the name of its variable. */
  readonly values = new Map<string, string>();

  constructor(
    private readonly defaults: ReadonlyMap<string, string>,
    /** {@link values} of a first pass over the same steps: a name may repeat what is typed after it. */
    private readonly repeated: ReadonlyMap<string, string> = new Map(),
  ) {}

  private keep(value: string, name: string): void {
    // A space or a dash is no value that a name would give away.
    if (/[\p{L}\p{N}]/u.test(value)) {
      this.values.set(value, name);
    }
  }

  /** A name or a text of a page: a literal, with a variable where it repeats a value. */
  private named(text: string): string {
    const whole = this.shared(text);
    const found = [...this.repeated.keys()].sort((a, b) => b.length - a.length).map((one) => one.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
    if (found.length === 0) {
      return whole;
    }
    // Whole words only, whatever their capitals: the odd indexes of the result are the values.
    const parts = text.split(new RegExp(`(?<![\\p{L}\\p{N}])(${found.join("|")})(?![\\p{L}\\p{N}])`, "iu"));
    if (parts.length === 1) {
      return whole;
    }
    return parts.flatMap((part, index) => (index % 2 === 1 ? [this.repeat(part)] : part === "" ? [] : [literal(part)])).join(" + ");
  }

  /** The variable that gives `shown`, which is a value with its capitals or with others. */
  private repeat(shown: string): string {
    const exact = this.repeated.get(shown);
    if (exact !== undefined) {
      return this.variable(exact);
    }
    for (const [value, name] of this.repeated) {
      for (const made of ["toLowerCase", "toUpperCase"] as const) {
        if (value[made]() === shown) {
          return `${this.variable(name)}.${made}()`;
        }
      }
    }
    return this.fail("a name or a text repeats one of its values with other capitals, which a variable cannot give back.");
  }

  /** A text of a page or a file that the export holds as it is. */
  private shared(text: string): string {
    const read = decoded(text);
    if (holdsSecret(read) || CONTACT.test(read)) {
      this.fail("it holds what may be a secret, an email address or a phone number.");
    }
    return literal(text);
  }

  private fail(reason: string): never {
    refuse(`Step ${String(this.step)}: ${reason}`);
  }

  private variable(name: string): string {
    if (!this.variables.includes(name)) {
      this.variables.push(name);
    }
    this.helpers.add("value");
    return `value(${literal(name)})`;
  }

  private parameter(name: string, kind: "PARAM" | "ACCOUNT" = "PARAM"): string {
    const known = `${kind} ${name}`; // A test account may have the name of a parameter.
    let made = this.params.get(known);
    if (made === undefined) {
      const plain = name.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().replace(/[^A-Z0-9]+/gu, "_");
      const used = new Set(this.params.values());
      made = `CHIPPER_${kind}_${plain}`;
      for (let count = 2; used.has(made); count++) {
        made = `CHIPPER_${kind}_${plain}_${String(count)}`;
      }
      this.params.set(known, made);
    }
    this.keep(kind === "PARAM" ? (this.defaults.get(name) ?? "") : "", made);
    return this.variable(made);
  }

  /** A value of a step. Its literal parts are variables too, named after `kind` and the step. */
  private hidden(template: string, kind: string): string {
    const parts = templateParts(template);
    const literals = parts.filter(({ isParam }) => !isParam).length;
    let count = 0;
    const made = parts.map(({ text, isParam }) => {
      if (isParam) {
        return this.parameter(text);
      }
      count += 1;
      const name = `CHIPPER_${kind}_${String(this.step)}${literals > 1 ? `_${String(count)}` : ""}`;
      this.keep(text, name);
      return this.variable(name);
    });
    return made.length === 0 ? '""' : made.join(" + ");
  }

  /**
   * An address: its site and the words of its path as they are; each value of its query and its
   * fragment, and each part of its path that looks like an identifier or a token, as variables.
   */
  private address(template: string): string {
    const [, site = "", path = "", rest = ""] = /^(https?:\/\/[^/?#]+)([^?#]*)(.*)$/su.exec(template) ?? [];
    const url = new URL(site);
    if (holdsCredential(new URL(template.replace(/[{}]/gu, "")))) {
      this.fail("its address holds what may be a credential.");
    }
    this.origin = url.origin;
    const pieces: string[] = [];
    let fixed = site;
    let count = 0;
    const add = (made: string): void => {
      if (fixed !== "") {
        pieces.push(this.shared(fixed));
      }
      fixed = "";
      pieces.push(made);
    };
    const hidden = (text: string): void => {
      count += 1;
      const name = `CHIPPER_URL_${String(this.step)}_${String(count)}`;
      this.keep(decoded(text.replaceAll("+", " ")), name);
      add(this.variable(name));
    };
    /** `text` with each parameter encoded. */
    const value = (text: string): void => {
      const parts = templateParts(text);
      if (parts.every(({ isParam }) => !isParam) && text !== "") {
        hidden(text);
        return;
      }
      for (const part of parts) {
        if (part.isParam) {
          add(`encodeURIComponent(${this.parameter(part.text)})`);
        } else {
          hidden(part.text);
        }
      }
    };
    let before = "";
    for (const part of templateParts(path)) {
      if (part.isParam) {
        add(`encodeURIComponent(${this.parameter(part.text)})`);
        continue;
      }
      for (const segment of part.text.split(/(\/)/u)) {
        if (holdsSecret(segment)) {
          this.fail("its address holds what may be a secret.");
        } else if (segment === "/" || segment === "") {
          fixed += segment;
        } else {
          if (isOpaque(segment, before)) {
            hidden(segment);
          } else {
            fixed += segment;
          }
          before = segment;
        }
      }
    }
    const hash = rest.indexOf("#");
    const query = hash === -1 ? rest : rest.slice(0, hash);
    for (const [index, pair] of query.slice(1).split("&").entries()) {
      const equals = pair.indexOf("=");
      // A pair without `=` is a value of its own.
      const key = templateParts(equals === -1 ? "" : pair.slice(0, equals + 1));
      if (key.some(({ isParam }) => isParam)) {
        this.fail("a parameter is the name of a value of its address.");
      }
      fixed += `${index === 0 && query !== "" ? "?" : index > 0 ? "&" : ""}${key.map(({ text }) => text).join("")}`;
      value(equals === -1 ? pair : pair.slice(equals + 1));
    }
    if (hash !== -1) {
      fixed += "#";
      value(rest.slice(hash + 1));
    }
    if (fixed !== "") {
      pieces.push(this.shared(fixed));
    }
    return pieces.join(" + ");
  }

  private locator(target: Target): string {
    let page = "page";
    if (this.origin === null) {
      // The first element of a popup says where it must have arrived.
      this.origin = target.frame;
      this.arrivals.push(`await expect.poll(() => new URL(page.url()).origin, { timeout: ${String(EXPECT_MS)} }).toBe(${this.shared(target.frame)});`);
    }
    if (target.frame !== this.origin) {
      this.helpers.add("frameOf");
      page = `(await frameOf(page, ${this.shared(target.frame)}))`;
    }
    const name = this.named(target.name);
    let found: string;
    if (target.role === "StaticText") {
      found = `${page}.getByText(${name}, { exact: true })`;
    } else {
      const role = target.role === "image" ? "img" : target.role;
      if (!ROLES.has(role)) {
        this.fail("Playwright has no role for this element.");
      }
      found = `${page}.getByRole(${literal(role)}, { name: ${name}, exact: true })`;
    }
    const isElsewhere = page !== "page";
    if (isElsewhere && (target.within.length > 0 || target.row !== undefined)) {
      this.fail("its element is in a row or a zone of a frame of another site.");
    }
    if (target.row === undefined && !isElsewhere) {
      this.helpers.add("outsideRows");
      found = `${found}.and(outsideRows(page))`;
    }
    for (const label of target.within) {
      this.helpers.add("under");
      found = `under(page, ${found}, ${this.named(label)})`;
    }
    if (target.row !== undefined) {
      this.helpers.add("inRow");
      const row = this.hidden(target.row, "ROW");
      found = `(await inRow(${found}, ${row}, ${target.column === undefined ? "null" : this.named(target.column)}))`;
    }
    return found;
  }

  write(step: LibraryStep, number: number): string[] {
    this.arrivals = [];
    const lines = this.lines(step, number);
    const made = [...this.arrivals, ...lines];
    if (!("popup" in step)) {
      return made;
    }
    // Asked for before the action, or the popup may be gone by.
    this.hasPopup = true;
    this.origin = null;
    const at = made.length - 1;
    return [...made.slice(0, at), `const opened${String(number)} = page.waitForEvent("popup");`, ...made.slice(at), `page = await opened${String(number)};`];
  }

  private lines(step: LibraryStep, number: number): string[] {
    this.step = number;
    const changes = "sensitive" in step ? ["// Chipper asks before this step: it changes, sends or buys something."] : [];
    switch (step.do) {
      case "open":
        return [`await page.goto(${this.address(step.url)});`];
      case "back":
        return ["await page.goBack();"];
      case "scroll":
        return [`await page.mouse.wheel(0, ${String(step.direction === "down" ? SCROLL_PIXELS : -SCROLL_PIXELS)});`];
      case "click":
        return [...changes, `await ${this.locator(step.target)}.click();`];
      case "type":
        return [...changes, `await ${this.locator(step.target)}.fill(${step.account === true ? this.parameter(step.text, "ACCOUNT") : this.hidden(step.text, "TEXT")});`];
      case "select":
        return [...changes, `await ${this.locator(step.target)}.selectOption({ label: ${this.hidden(step.value, "OPTION")} });`];
      case "press": {
        const key = literal(step.key);
        if (step.target === null) {
          return [`await page.keyboard.press(${key});`];
        }
        const found = this.locator(step.target);
        return [`await expect(${found}).toBeFocused();`, `await ${found}.press(${key});`];
      }
      case "read":
        if (step.settled === true) {
          this.fail("it waits for a text to stop changing, which Playwright has no assertion for.");
        }
      {
        const found = step.target === null ? 'page.locator("body")' : this.locator(step.target);
        const isPicture = step.target !== null && (step.target.role === "image" || step.target.role === "img");
        return [
          "// Chipper read a text here. The file does not hold it: the test does not compare it.",
          `await expect(${found}).toBeVisible();`,
          ...(isPicture ? [] : [`await expect(${found}).not.toBeEmpty();`]),
        ];
      }
      case "expect": {
        const text = templateParts(step.text).map((part) => (part.isParam ? this.parameter(part.text) : this.named(part.text))).join(" + ");
        return [`await expect(page.locator("body")).toContainText(${text}, { useInnerText: true, timeout: ${String(EXPECT_MS)} });`];
      }
      case "request":
        return this.fail("it sends a request, which a test cannot hold.");
    }
  }
}

function slugOf(name: string): string {
  const slug = name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+/u, "").slice(0, 60).replace(/-+$/u, "");
  return slug || "test";
}

/** The comment at the top. Only our own words, and names made of `A-Z`, digits and `_`. */
function header({ needsUser }: Entry, variables: readonly string[]): string {
  return [
    "Exported from Chipper Browser: a saved test.",
    "",
    "What this file does not carry:",
    "- the signed-in session, cookies and storage of your Chipper profile. A page that needs you signed in fails",
    "  here: give Playwright a state you saved yourself (`test.use({ storageState })`), and never commit it;",
    "- the values that were typed or chosen, put in an address or used to name a row: set the variables below.",
    "  A name or a text that repeats one of them as a whole word reads the variable too;",
    "- Chipper's approval questions. Playwright acts at once, also on steps that send, buy or delete.",
    ...(needsUser ? ["", "This test needed you to act yourself when it was recorded, such as to sign in."] : []),
    "",
    "Elements are found by role and accessible name. \"Under a heading\" means anywhere after it, a looser",
    "test than Chipper's. Names of elements, expected texts and the words of paths were copied from the page:",
    "read them before you share this file.",
    "",
    variables.length === 0 ? "Variables: none." : `Variables: ${variables.join(", ")}`,
  ]
    .map((line) => (line === "" ? "//" : `// ${line}`))
    .join("\n");
}

export interface ExportOptions {
  /** Dialogs of the page were accepted when it was recorded, but those that ask for a text. Playwright refuses them all by itself. */
  readonly acceptsDialogs?: boolean;
}

/** Throws a {@link LibraryError} that tells why, without repeating what it is about. */
export function toPlaywright(entry: Entry, { acceptsDialogs = false }: ExportOptions = {}): PlaywrightExport {
  if (entry.kind !== "test") {
    refuse("Only a test can be exported.");
  }
  if (entry.steps.length === 0) {
    refuse("There is nothing to run.");
  }
  if (holdsSecret(entry.name) || CONTACT.test(entry.name)) {
    refuse("Its name holds what may be a secret, an email address or a phone number.");
  }
  const defaults = new Map(entry.params.flatMap(({ name, default: value }) => (value === undefined ? [] : [[name, value] as const])));
  const write = (writer: Writer): string[] => entry.steps.flatMap((step, index) => writer.write(step, index + 1));
  const first = new Writer(defaults);
  write(first);
  const writer = new Writer(defaults, first.values);
  const body = write(writer);
  const helpers = (Object.keys(HELPERS) as Helper[]).filter((one) => writer.helpers.has(one));
  const types = [
    ...(helpers.includes("frameOf") ? ["type Frame"] : []),
    ...(helpers.some((one) => one === "under" || one === "outsideRows" || one === "inRow") ? ["type Locator"] : []),
    ...(helpers.some((one) => one === "under" || one === "outsideRows" || one === "frameOf") ? ["type Page"] : []),
  ];
  const code = [
    header(entry, writer.variables),
    `import { expect, ${[...types, "test"].join(", ")} } from "@playwright/test";`,
    ...helpers.map((one) => `\n${HELPERS[one]}`),
    "",
    ...(entry.viewport === undefined ? [] : [`test.use({ viewport: { width: ${String(entry.viewport.width)}, height: ${String(entry.viewport.height)} } });`, ""]),
    `test(${literal(entry.name)}, async (${writer.hasPopup ? "{ page: first }" : "{ page }"}) => {`,
    ...(writer.hasPopup ? ["  let page = first;"] : []),
    ...(acceptsDialogs ? ['  page.context().on("dialog", (dialog) => (dialog.type() === "prompt" ? dialog.dismiss() : dialog.accept()));'] : []),
    ...body.map((line) => `  ${line}`),
    "});",
    "",
  ].join("\n");
  return { fileName: `${slugOf(entry.name)}.spec.ts`, code, variables: writer.variables };
}
