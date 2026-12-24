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
// Variables: CHIPPER_TEXT_2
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

test("Add to the cart", async ({ page }) => {
  await page.goto("http://localhost:4173/shop-test.html");
  await under(page, page.getByRole("textbox", { name: "Size", exact: true }).and(outsideRows(page)), "Test shop").fill(value("CHIPPER_TEXT_2"));
  await under(page, page.getByRole("button", { name: "Add to cart", exact: true }).and(outsideRows(page)), "Test shop").click();
  await expect(page.locator("body")).toContainText("Added to your cart", { useInnerText: true, timeout: 15000 });
});
