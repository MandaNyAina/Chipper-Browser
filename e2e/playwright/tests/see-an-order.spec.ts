// Exported from Chipper Browser: a saved test.
//
// What this file does not carry:
// - the signed-in session, cookies and storage of your Chipper profile. A page that needs you signed in fails
//   here: give Playwright a state you saved yourself (`test.use({ storageState })`), and never commit it;
// - the values that were typed or chosen, put in an address or used to name a row: set the variables below.
//   A name or a text that repeats one of them as a whole word reads the variable too;
// - Chipper's approval questions. Playwright acts at once, also on steps that send, buy or delete.
//
// Elements are found by role and accessible name. "Under a heading" means anywhere after it, a looser
// test than Chipper's. Names of elements, expected texts and the words of paths were copied from the page:
// read them before you share this file.
//
// Variables: CHIPPER_URL_1_1, CHIPPER_PARAM_NOTE, CHIPPER_PARAM_ORDER
import { expect, type Locator, type Page, test } from "@playwright/test";

/** A value the file does not hold. */
function value(name: string): string {
  const found = process.env[name];
  if (found === undefined) {
    throw new Error(`Set the environment variable ${name}.`);
  }
  return found;
}

/** Chipper had the element under `label`: inside the zone of that name, or after the heading of that name. */
function under(page: Page, found: Locator, label: string): Locator {
  const named = { name: label, exact: true };
  const zone = page.getByRole("dialog", named).or(page.getByRole("alertdialog", named)).or(page.getByRole("form", named)).or(page.getByRole("region", named));
  return found.and(zone.locator("*").or(page.getByRole("heading", named).locator("xpath=following::*")));
}

/** Chipper had the element in no row, list item nor article. */
function outsideRows(page: Page): Locator {
  return page.locator(":not(tr *, li *, article *, [role=row] *, [role=listitem] *, [role=article] *)");
}

/** The one element of `found` in the row that reads `wanted`, or whose cell in `column` does: compared whole, as Chipper does. */
async function inRow(found: Locator, wanted: string, column: string | null): Promise<Locator> {
  const matching = (): Promise<number[]> =>
    found.evaluateAll((elements, [wanted, column]) => {
      const ROWS = "tr, li, article, [role=row], [role=listitem], [role=article]";
      const CELLS = "td, th, [role=cell], [role=gridcell], [role=columnheader], [role=rowheader]";
      const SKIPPED = "script, style, button, input, select, textarea, [role=button], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=menuitem], [role=textbox], [role=combobox], summary";
      const clean = (text: string): string => text.normalize("NFC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/[\s\p{Cc}]+/gu, " ").trim();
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
      const cellsOf = (row: Element): Element[] => Array.from(row.querySelectorAll(CELLS)).filter((cell) => cell.parentElement?.closest(`${CELLS}, ${ROWS}`) === row);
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
            const isName = name !== "" && !/^\d+$/u.test(name) && names.indexOf(name) === names.lastIndexOf(name);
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
  await expect.poll(async () => (await matching()).length, { timeout: 15000 }).toBe(1);
  const [index = 0] = await matching();
  return found.nth(index);
}

test("See an order", async ({ page }) => {
  await page.goto("http://localhost:4173/orders.html?status=" + value("CHIPPER_URL_1_1"));
  await under(page, page.getByRole("textbox", { name: "Note", exact: true }).and(outsideRows(page)), "Orders").fill(value("CHIPPER_PARAM_NOTE"));
  await (await inRow(under(page, page.getByRole("button", { name: "View", exact: true }), "Orders"), value("CHIPPER_PARAM_ORDER"), "Order")).click();
  await expect(page.locator("body")).toContainText("Order opened", { useInnerText: true, timeout: 15000 });
});
