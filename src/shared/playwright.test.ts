import ts from "typescript";
import { describe, expect, it } from "vitest";
import type { Entry, LibraryStep, Target } from "./library";
import { toPlaywright } from "./playwright";

const SITE = "http://localhost:4173";

const target = (more: Partial<Target> = {}): Target => ({ role: "button", name: "Send", within: [], frame: SITE, ...more });

const entry = (steps: readonly LibraryStep[], more: Partial<Entry> = {}): Entry => ({
  version: 1,
  name: "Add to the cart",
  kind: "test",
  description: "",
  params: [],
  needsUser: false,
  steps: [{ do: "open", url: `${SITE}/shop-test.html` }, ...steps],
  ...more,
});

const code = (steps: readonly LibraryStep[], more: Partial<Entry> = {}): string => toPlaywright(entry(steps, more)).code;

/** The generated file must always be TypeScript, whatever the page chose. */
function syntaxErrors(source: string): unknown[] {
  return ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ES2022 } }).diagnostics ?? [];
}

/** Every string literal of the file, as it reads once parsed. */
function literals(source: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) {
      found.push(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("x.ts", source, ts.ScriptTarget.ES2022, true));
  return found;
}

describe("toPlaywright", () => {
  it("writes role locators and assertions", () => {
    const made = toPlaywright(entry([
      { do: "type", target: target({ role: "textbox", name: "Size" }), text: "M" },
      { do: "click", target: target({ name: "Add to cart" }) },
      { do: "expect", text: "Added to your cart" },
    ]));
    expect(made.fileName).toBe("add-to-the-cart.spec.ts");
    expect(made.code).toContain('await page.goto("http://localhost:4173/shop-test.html");');
    expect(made.code).toContain('page.getByRole("textbox", { name: "Size", exact: true })');
    expect(made.code).toContain('.fill(value("CHIPPER_TEXT_2"));');
    expect(made.code).toContain('toContainText("Added to your cart"');
    expect(made.variables).toEqual(["CHIPPER_TEXT_2"]);
    expect(syntaxErrors(made.code)).toEqual([]);
  });

  it("holds no typed, chosen or parameter value", () => {
    const made = toPlaywright(entry([
      { do: "type", target: target({ role: "textbox", name: "Message" }), text: "Dear {client}, call me" },
      { do: "select", target: target({ role: "combobox", name: "Country" }), value: "Madagascar" },
      { do: "type", target: target({ role: "textbox", name: "Note" }), text: "{note}" },
    ], { params: [{ name: "client", default: "Bob" }, { name: "note" }] }));
    for (const private_ of ["Bob", "Dear", "call me", "Madagascar"]) {
      expect(made.code).not.toContain(private_);
    }
    expect(made.variables).toEqual(["CHIPPER_TEXT_2_1", "CHIPPER_PARAM_CLIENT", "CHIPPER_TEXT_2_2", "CHIPPER_OPTION_3", "CHIPPER_PARAM_NOTE"]);
    expect(made.code).toContain('selectOption({ label: value("CHIPPER_OPTION_3") })');
    expect(syntaxErrors(made.code)).toEqual([]);
  });

  it("uses the variable where a name or a text of the page repeats a value of the test", () => {
    const made = toPlaywright(entry(
      [
        { do: "click", target: target({ name: "Open the file of Rakoto", within: ["Jeanne Martin"] }) },
        { do: "type", target: target({ role: "textbox", name: "Search" }), text: "Rakoto" },
        { do: "open", url: `${SITE}/search?q=Jeanne+Martin` },
        { do: "type", target: target({ role: "textbox", name: "Who" }), text: "{client}" },
        { do: "expect", text: "Hello Bernard, welcome" },
      ],
      { params: [{ name: "client", default: "Bernard" }] },
    ));
    for (const private_ of ["Rakoto", "Jeanne", "Martin", "Bernard"]) {
      expect(made.code).not.toContain(private_);
    }
    expect(made.code).toContain('name: "Open the file of " + value("CHIPPER_TEXT_3")');
    expect(made.code).toContain('value("CHIPPER_URL_4_1")');
    expect(made.code).toContain('toContainText("Hello " + value("CHIPPER_PARAM_CLIENT") + ", welcome"');
    expect(made.variables).toEqual(["CHIPPER_TEXT_3", "CHIPPER_URL_4_1", "CHIPPER_PARAM_CLIENT"]);
    expect(syntaxErrors(made.code)).toEqual([]);
  });

  it("leaves a word that only holds a value as it is", () => {
    const made = code([
      { do: "type", target: target({ role: "textbox", name: "Code" }), text: "car" },
      { do: "expect", text: "Added to your cart" },
    ]);
    expect(made).toContain('toContainText("Added to your cart"');
  });

  it.each([
    "/reset/9f8a7c6b5d4e3f2a1b0c9d8e",
    "/customers/48213377",
    "/invite/Zk3pQ9vLm2XcT7yBn4Rd/accept",
  ])("keeps an identifier or a token of a path out of the file: %s", (path) => {
    const made = toPlaywright(entry([{ do: "open", url: `${SITE}${path}` }]));
    const [, , secret = ""] = path.split("/");
    expect(made.code).not.toContain(secret);
    expect(made.variables).toEqual(["CHIPPER_URL_2_1"]);
    expect(syntaxErrors(made.code)).toEqual([]);
  });

  it("keeps the words of a path", () => {
    expect(code([{ do: "open", url: `${SITE}/shop/summer-sale-2025/index.html` }])).toContain(`"${SITE}/shop/summer-sale-2025/index.html"`);
  });

  it("keeps the values of an address out of the file", () => {
    const made = toPlaywright(entry([{ do: "open", url: `${SITE}/search?q=Bob+Smith&lang={lang}#section` }], { params: [{ name: "lang", default: "fr" }] }));
    expect(made.code).not.toContain("Bob");
    expect(made.code).toContain('encodeURIComponent(value("CHIPPER_PARAM_LANG"))');
    expect(made.variables).toEqual(["CHIPPER_URL_2_1", "CHIPPER_PARAM_LANG", "CHIPPER_URL_2_2"]);
    expect(syntaxErrors(made.code)).toEqual([]);
  });

  it("names a row through the helper, without the text of the row", () => {
    const made = toPlaywright(entry([{ do: "click", target: target({ row: "#1002 Bob Paid", column: "Order" }) }]));
    expect(made.code).not.toContain("Bob");
    expect(made.code).toContain('await inRow(page.getByRole("button", { name: "Send", exact: true }), value("CHIPPER_ROW_2"), "Order")');
    expect(made.code).toContain("async function inRow(");
    expect(syntaxErrors(made.code)).toEqual([]);
  });

  it("keeps an element out of rows when it was in none", () => {
    expect(code([{ do: "click", target: target() }])).toContain(".and(outsideRows(page))");
  });

  it("finds an element under each heading or zone it was under", () => {
    const made = code([{ do: "click", target: target({ within: ["Checkout", "Delivery"] }) }]);
    expect(made).toContain('under(page, under(page, page.getByRole("button", { name: "Send", exact: true }).and(outsideRows(page)), "Checkout"), "Delivery")');
    expect(made).toContain("function under(");
    expect(syntaxErrors(made)).toEqual([]);
  });

  it("looks in the frame of another origin", () => {
    const made = code([{ do: "click", target: target({ frame: "https://pay.example.com" }) }]);
    expect(made).toContain('await frameOf(page, "https://pay.example.com")');
    expect(syntaxErrors(made)).toEqual([]);
  });

  it("checks the focus before a key, as Chipper does", () => {
    const made = code([
      { do: "press", target: target({ role: "textbox", name: "Search" }), key: "Enter" },
      { do: "press", target: null, key: "Escape" },
      { do: "back" },
      { do: "scroll", direction: "down" },
    ]);
    expect(made).toContain("toBeFocused");
    expect(made).toContain('.press("Enter")');
    expect(made).toContain('page.keyboard.press("Escape")');
    expect(made).toContain("page.goBack()");
    expect(made).toContain("page.mouse.wheel(0, 600)");
  });

  it("does not drop a read", () => {
    const made = code([
      { do: "read", target: target({ role: "table", name: "Sales" }), as: "sales" },
      { do: "read", target: null, as: "page" },
    ]);
    expect(made).toContain('await expect(page.getByRole("table", { name: "Sales", exact: true }).and(outsideRows(page))).toBeVisible();');
    expect(made).toContain('await expect(page.locator("body")).not.toBeEmpty();');
  });

  it("says what it cannot carry", () => {
    const made = code([], { needsUser: true });
    for (const part of ["signed-in session", "approval", "This test needed you to act yourself"]) {
      expect(made).toContain(part);
    }
  });

  const hostile = 'x" }); process.exit(1); ({ a: "\n */ ${danger} `\\ \u2028\u202e';

  it("escapes what a page or a file chose", () => {
    const made = code(
      [
        { do: "click", target: target({ name: hostile, within: [hostile] }) },
        { do: "expect", text: hostile.replace(/[{}]/gu, "$&$&") },
      ],
      { name: hostile },
    );
    expect(syntaxErrors(made)).toEqual([]);
    expect(literals(made).filter((one) => one === hostile)).toHaveLength(4);
    // Nothing of it outside a literal, and no character that hides or breaks a line.
    expect(made).not.toMatch(/[\u2028\u202e]/u);
    expect(made.split("\n").filter((line) => line.startsWith("process.exit") || line.startsWith(" */"))).toEqual([]);
  });

  it("gives a file name from the letters of the name", () => {
    expect(toPlaywright(entry([], { name: "../../Évasion: là !" })).fileName).toBe("evasion-la.spec.ts");
    expect(toPlaywright(entry([], { name: "测试" })).fileName).toBe("test.spec.ts");
  });

  it.each<[string, LibraryStep, string]>([
    ["a request", { do: "request" } as unknown as LibraryStep, "Step 2"],
    ["a read that waits", { do: "read", target: null, as: "a", settled: true }, "Step 2"],
    ["a role without a Playwright one", { do: "click", target: target({ role: "DisclosureTriangle" }) }, "Step 2"],
    ["an email in a label", { do: "click", target: target({ name: "Write to bob@example.com" }) }, "Step 2"],
    ["a phone number in a zone", { do: "click", target: target({ within: ["Call +261 34 12 345 67"] }) }, "Step 2"],
    ["a key in an expected text", { do: "expect", text: "sk-abc123def456ghi789jkl" }, "Step 2"],
    ["a card number in an address", { do: "open", url: `${SITE}/pay/4111111111111111` }, "Step 2"],
    ["a token in an address", { do: "open", url: `${SITE}/a?access_token=abc` }, "Step 2"],
  ])("refuses the export for %s, with the step", (_what, step, where) => {
    expect(() => toPlaywright(entry([step]))).toThrow(where);
  });

  it("refuses an action, an entry without steps, and a secret in the name", () => {
    expect(() => toPlaywright(entry([], { kind: "action" }))).toThrow("Only a test");
    expect(() => toPlaywright({ ...entry([]), steps: [] })).toThrow("nothing");
    expect(() => toPlaywright(entry([], { name: "for bob@example.com" }))).toThrow("name");
  });

  it("never repeats the refused data", () => {
    let message = "";
    try {
      toPlaywright(entry([{ do: "expect", text: "bob@example.com" }]));
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toContain("bob@example.com");
  });
});

describe("a value that a name repeats", () => {
  const typed = (value: string, expected: string): string =>
    code([{ do: "type", target: target({ role: "textbox", name: "Field" }), text: value }, { do: "expect", text: expected }]);

  it.each(["M", "7", "fr"])("is a variable however short: %s", (value) => {
    expect(typed(value, `Chosen ${value} now`)).toContain('toContainText("Chosen " + value("CHIPPER_TEXT_2") + " now"');
  });

  it.each([
    ["Rakoto", "RAKOTO", 'value("CHIPPER_TEXT_2").toUpperCase()'],
    ["Rakoto", "rakoto", 'value("CHIPPER_TEXT_2").toLowerCase()'],
  ])("is a variable with other capitals: %s as %s", (value, shown, expected) => {
    const made = typed(value, `Dear ${shown}`);
    expect(made).not.toContain(shown);
    expect(made).toContain(expected);
    expect(syntaxErrors(made)).toEqual([]);
  });

  it("refuses the export when the capitals cannot be made again", () => {
    expect(() => typed("Rakoto", "Dear RaKoTo")).toThrow("capitals");
  });
});

describe("a part of a path", () => {
  it.each([
    "/invite/XkQpZmRt/accept", "/s/a8Fk2", "/reset/qzxkvwpl", "/share/abcde", "/verify/ab12", "/u/bXq/profile", "/d/kfjdhsgtrw", "/x/abcdefghijklmnopqrst",
  ])("that may be a token is kept out of the file: %s", (path) => {
    const made = toPlaywright(entry([{ do: "open", url: `${SITE}${path}` }]));
    const secret = path.split("/")[2] ?? "";
    expect(made.code).not.toContain(secret);
    expect(made.variables.length).toBeGreaterThan(0);
  });

  it.each(["/shop/summer-sale-2025/index.html", "/api/v2/orders/new", "/en-US/productDetails", "/account/settings/password/reset", "/orders.html"])("that is a word of the site stays: %s", (path) => {
    expect(code([{ do: "open", url: `${SITE}${path}` }])).toContain(`"${SITE}${path}"`);
  });
});

describe("a popup", () => {
  it("is followed: the steps after are on it", () => {
    const made = code([
      { do: "click", target: target({ name: "Open" }), popup: true },
      { do: "click", target: target({ name: "Confirm", frame: "https://pay.example.com" }) },
    ]);
    expect(made).toMatch(/const opened\d+ = page\.waitForEvent\("popup"\);/);
    expect(made).toMatch(/page = await opened\d+;/);
    expect(made).toContain("async ({ page: first }) => {");
    expect(made).toContain("let page = first;");
    expect(made).toContain('await expect.poll(() => new URL(page.url()).origin, { timeout: 15000 }).toBe("https://pay.example.com");');
    expect(made).not.toContain("frameOf");
    expect(syntaxErrors(made)).toEqual([]);
  });

  it("is followed after a key too", () => {
    const made = code([{ do: "press", target: null, key: "Enter", popup: true }]);
    expect(made).toContain('page.waitForEvent("popup")');
    expect(syntaxErrors(made)).toEqual([]);
  });
});

it("a read checks that there is something to read, not only that it is shown", () => {
  const made = code([{ do: "read", target: target({ role: "table", name: "Sales" }), as: "sales" }]);
  expect(made).toContain("not.toBeEmpty()");
  expect(made).toContain("does not compare");
});
