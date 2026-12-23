import { describe, expect, it } from "vitest";
import { ruleAllows, ruleFor } from "./agent-policy";
import type { ActionFacts } from "./agent-types";
import { extractTotal, readTotal } from "./amount";

describe("extractTotal", () => {
  it.each([
    ["Total: 49,90 €", 49.9, "EUR"],
    ["Total $1,249.00", 1249, "USD"],
    ["Subtotal $40.00\nShipping $9.00\nOrder total:\n\n$49.00\nPay now", 49, "USD"],
    ["Sous-total 40 €\nTotal TTC\t1\u202f249,50\u00a0€", 1249.5, "EUR"],
    ["Total (3 items): £12", 12, "GBP"],
    ["Total: $50.00 CAD", 50, "CAD"],
    ["Total: CA$50.00", 50, "CAD"],
    ["Total: EUR 1.249,00", 1249, "EUR"],
    ["Total: $20\nThank you\nTotal to pay: $20.00", 20, "USD"],
    ["Total: $20\nDelivery in 3 days\nAmount due: $20", 20, "USD"],
    // The same sum again changes nothing.
    ["Total: $20\nTotal to pay: $20.00\nThank you\nPay $20", 20, "USD"],
    // Three digits after the only separator: thousands, the larger reading.
    ["Total: 1.249 €", 1249, "EUR"],
  ])("reads %j", (text, value, currency) => {
    expect(extractTotal(text)).toEqual({ value, currency });
  });

  it.each<readonly [string, string]>([
    ["no total", "Shoes 49,90 €"],
    ["an empty page", ""],
    ["only a subtotal", "Subtotal: $40\nSub-total: $40\nSous-total : 40 €"],
    ["two different totals", "Total: $20\nTotal: $30"],
    ["the same value in two currencies", "Total: $20\nTotal: 20 €"],
    ["two amounts on the line", "Total: $20 $30"],
    ["a total without a currency", "Total: 1249.00"],
    ["an unreadable total next to a readable one", "Total: 1249.00\nTotal: $5"],
    ["an amount before the word", "$900 total\nTotal: $5"],
    ["a total that is not the price", "Total savings: $5\nAmount due: $500"],
    ["a recurring total", "Total: $5 / month"],
    ["a partial total", "Total due today: $5"],
    ["a negative total", "Total: -$5"],
    ["mixed separators", "Total: $1,249,00"],
    ["split decimals", "Total: 49€90"],
    ["contradicting currencies", "Total: €50 USD"],
    ["an unknown currency", "Total: ¥500"],
    ["digits of another script", "Total: $5\u0660"],
    ["an invisible character", "Total: $5\u200b0"],
    ["a second amount below", "Total\n$5.00\n$500.00"],
    ["a supplement below", "Total\n$5.00\n+ $20 shipping"],
    ["split decimals below", "Total\n$49\n99"],
    ["a bare amount under a complete line", "Total: $5.00\n$500.00"],
    ["an amount due", "Total: $5\nAmount due: $500"],
    ["an amount due on two lines", "Total: $5\nAmount due\n$500"],
    ["a balance due", "Balance due: $500\nTotal: $5"],
    ["an amount to pay in French", "Total : 5 €\nReste à payer : 500 €"],
    ["an amount due in French", "Total : 5 €\nMontant dû : 500 €"],
    ["only an amount due", "Amount due: $5"],
    ...["+ shipping", "- $5", "\u2212 5", "Shipping $20", "Shipping 20 EUR", "Fees 4.50", "Fees MXN 20", "Fees \u00a5500", "3 payments", "\u20bf 1"].map(
      (next) => [`the next line ${JSON.stringify(next)}`, `Total: $5\n${next}`] as const,
    ),
    ["a supplement in words below", "Total\n$5\n+ shipping"],
    ...["Amount payable", "Amount now due", "Payment due", "Due today", "To pay", "You pay", "Solde d\u00fb", "Amount due"].flatMap((label) => [
      [`another ${label}`, `Total: $5\nThank you\n${label}: $500`] as const,
      [`an unreadable ${label}`, `Total: $5\nThank you\n${label}\nsee below`] as const,
    ]),
    ["a supplement two lines below", "Total: $5\nShipping\n$20"],
    ["a supplement two lines below a split total", "Total\n$5\nShipping\n$20"],
    ["a bare number below a split total", "Total\n$5\nShipping 20"],
    ["a delivery cost below a split total", "Total\n$5\nplus 20 delivery"],
    ["instalments below a split total", "Total\n$5\nThen 12 monthly payments of 40"],
    ["another sum far below", `Total: $5\n${"Thank you\n".repeat(50)}Shipping: $20`],
    ["the same value in another currency below", "Total: $5\nThank you\nShipping\n5 €"],
    ["an unknown currency far below", "Total: $5\nThank you\nShipping\n¥500"],
    ["a sum without a currency far below", "Total: $5\nThank you\nShipping\n4.50"],
    ["a plus far below", "Total: $5\nThank you\n+ shipping"],
    ["a plus before the same sum", "Total: $5\nThank you\nShipping + $5"],
    ["a word holding total", "Totally free: $5"],
  ])("finds nothing with %s", (_name, text) => {
    expect(extractTotal(text)).toBeNull();
  });
});

describe("readTotal", () => {
  it.each<readonly [string, string | null]>([
    ["a page that could not be read", null],
    ["two different totals", "Total: 10,00 EUR\nTotal: 900,00 EUR"],
    ["a total in an unknown currency", "Total: ¥500"],
    ["a total without its amount", "Order total\nsee below"],
    ["a total followed by another sum", "Total: $5\nShipping: $20"],
    ["another name of the total, alone", "Amount due: $20"],
    ["another name of the total, in French", "Montant dû"],
    ["another name that disagrees", "Total: $20\nTo pay: $30"],
  ])("does not know the total of %s", (_name, text) => {
    expect(readTotal(text)).toEqual({ total: null, totalUnknown: true });
  });

  it.each<readonly [string, string]>([
    ["an empty page", ""],
    ["a page without a label", "Shoes 49,90 €\nAdd to cart"],
    ["a page with only a subtotal", "Subtotal: $40\nSous-total : 40 €"],
    ["a word holding total", "Totally free: $5"],
  ])("sees no total on %s", (_name, text) => {
    expect(readTotal(text)).toEqual({ total: null, totalUnknown: false });
  });

  it("gives a total that is clear", () => {
    expect(readTotal("Total: $20\nAmount due: $20")).toEqual({ total: { value: 20, currency: "USD" }, totalUnknown: false });
  });

  it("two different totals on a page allow no rule without a maximum", () => {
    const step = (text: string | null): ActionFacts => ({
      kind: "click",
      pageUrl: "https://shop.example.com/step2",
      targetUrl: null,
      request: null,
      element: {
        role: "button", name: "Continue", tag: "button", inputType: "submit", href: null,
        inForm: true, searchField: false, secret: false, expandable: false, unique: true,
      },
      key: null,
      visitedOrigins: [],
      taintedOrigins: [],
      accounts: [],
      modelFlaggedSensitive: false,
      allowLoopback: false,
      ...readTotal(text),
    });
    const rule = ruleFor(step("Your address"), "form-submit", null);
    if (rule === null) {
      throw new Error("expected a rule");
    }
    for (const text of ["Total: 10,00 EUR\nTotal: 900,00 EUR", null]) {
      expect(ruleFor(step(text), "form-submit", null)).toBeNull();
      expect(ruleAllows(rule, step(text), "form-submit")).toBe(false);
    }
  });
});
