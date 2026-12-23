import { describe, expect, it } from "vitest";
import { searchUrl } from "./address";
import { decide, ruleAllows, ruleFor } from "./agent-policy";
import type { ActionFacts, AskReason, ElementFacts } from "./agent-types";

const SHOP = "https://admin.shopify.com";
const BLOG = "https://blog.example.com";

function element(over: Partial<ElementFacts> = {}): ElementFacts {
  return {
    role: "button",
    name: "Go",
    tag: "button",
    inputType: "button",
    href: null,
    inForm: false,
    searchField: false,
    secret: false,
    expandable: false,
    unique: true,
    ...over,
  };
}

function facts(over: Partial<ActionFacts> = {}): ActionFacts {
  return {
    kind: "click",
    pageUrl: `${BLOG}/`,
    targetUrl: null,
    element: null,
    key: null,
    visitedOrigins: [],
    taintedOrigins: [],
    accounts: ["admin.shopify.com"],
    modelFlaggedSensitive: false,
    total: null,
    totalUnknown: false,
    request: null,
    allowLoopback: false,
    ...over,
  };
}

const button = (name: string, over: Partial<ActionFacts> = {}, el: Partial<ElementFacts> = {}): ActionFacts =>
  facts({ element: element({ name, ...el }), ...over });
const link = (href: string, over: Partial<ActionFacts> = {}, name = "Read more"): ActionFacts =>
  facts({ targetUrl: href, element: element({ role: "link", tag: "a", inputType: null, name, href }), ...over });
const open = (url: string, over: Partial<ActionFacts> = {}): ActionFacts =>
  facts({ kind: "open_url", pageUrl: null, targetUrl: url, ...over });
const field = (over: Partial<ActionFacts> = {}, el: Partial<ElementFacts> = {}): ActionFacts =>
  facts({ kind: "type", element: element({ role: "textbox", tag: "input", inputType: "text", name: "City", ...el }), ...over });
const press = (key: string, el: Partial<ElementFacts> | null, over: Partial<ActionFacts> = {}): ActionFacts =>
  facts({ kind: "press_key", key, element: el === null ? null : element(el), ...over });

const TEXT = { role: "textbox", tag: "input", inputType: "text", name: "City" } as const;
const SUBMIT = { tag: "button", inputType: "submit", inForm: true } as const;
const onShop = { pageUrl: `${SHOP}/orders` };

const verdict = (f: ActionFacts): string => {
  const d = decide(f);
  return d.verdict === "allow" ? "allow" : `${d.verdict} ${d.reason}`;
};

describe("decide: the truth table", () => {
  it.each<[string, ActionFacts, string]>([
    // 1. deny
    ["a mailto link", link("mailto:a@b.com"), "deny forbidden-target"],
    ["a file link", link("file:///etc/passwd"), "deny forbidden-target"],
    ["a data link", link("data:text/html,x"), "deny forbidden-target"],
    ["a blob link", link("blob:https://a.com/1"), "deny forbidden-target"],
    ["an unparsable link", link("https://"), "deny forbidden-target"],
    ["an open_url without an address", facts({ kind: "open_url" }), "deny forbidden-target"],
    ["an open_url of a script", open("javascript:alert(1)"), "deny forbidden-target"],
    ["a forbidden href behind a clean target", link(`${BLOG}/a`, { element: element({ tag: "a", role: "link", href: "file:///x" }) }), "deny forbidden-target"],
    ["a click on a private page", button("Go", { pageUrl: "http://192.168.1.1/" }), "deny forbidden-target"],
    ["a click on an unknown page", button("Go", { pageUrl: null }), "deny forbidden-target"],
    ["typing in a secret field", field({}, { secret: true }), "deny secret-field"],
    ["a password field not marked secret", field({}, { inputType: "password" }), "deny secret-field"],
    ["Enter in a secret field", press("Enter", { ...TEXT, secret: true }), "deny secret-field"],
    // 2. leaves-account
    ["opening another site", open(`${BLOG}/`, { taintedOrigins: [SHOP] }), "ask leaves-account"],
    ["following a link out", link(`${BLOG}/`, { ...onShop, taintedOrigins: [SHOP] }), "ask leaves-account"],
    ["clicking on another site", button("Tab", { taintedOrigins: [SHOP] }, { role: "tab" }), "ask leaves-account"],
    ["selecting on another site", field({ kind: "select", taintedOrigins: [SHOP] }), "ask leaves-account"],
    ["a key on another site", press("Tab", null, { taintedOrigins: [SHOP] }), "ask leaves-account"],
    ["another scheme of the same host", open("http://admin.shopify.com/", { taintedOrigins: [SHOP] }), "ask leaves-account"],
    ["a look-alike user name", open("https://admin.shopify.com@evil.com/", { taintedOrigins: [SHOP] }), "ask leaves-account"],
    ["an unreadable origin list", open(`${SHOP}/`, { taintedOrigins: ["?"] }), "ask leaves-account"],
    ["staying in the account", link(`${SHOP}/products`, { ...onShop, taintedOrigins: [SHOP] }), "allow"],
    // 3. composed-url
    ["a composed address", open(`${BLOG}/?d=1`), "ask composed-url"],
    ["a composed fragment", open(`${BLOG}/#d=1`), "ask composed-url"],
    ["a composed user name", open("https://data@blog.example.com/"), "ask composed-url"],
    ["a composed address on a visited site", open(`${BLOG}/?d=1`, { visitedOrigins: [BLOG] }), "allow"],
    ["a plain address", open(`${BLOG}/a`), "allow"],
    ["a redirect through the default engine", open("https://duckduckgo.com/l/?uddg=https://evil.com"), "ask composed-url"],
    ["an extra parameter on the default engine", open(`${searchUrl("a")}&u=1`), "ask composed-url"],
    // 4. purchase, write
    ["an action in a link's path", link(`${BLOG}/item/1/delete`), "ask write"],
    ["an encoded action in a link's path", link(`${BLOG}/d%65lete%zz`), "ask write"],
    ["an action in a link's query", link(`${BLOG}/?action=delete_post`), "ask write"],
    ["a purchase in a link's path", link(`${BLOG}/checkout.php`), "ask purchase"],
    ["an action behind open_url", open(`${BLOG}/logout`), "ask write"],
    ["a script link naming a purchase", link("javascript:buyNow()"), "ask purchase"],
    ["Enter on a delete button", press("Enter", { name: "Delete" }), "ask write"],
    ["a delete tab", button("Delete", {}, { role: "tab" }), "ask write"],
    ["an expandable delete", button("Delete", {}, { expandable: true }), "ask write"],
    ["both a purchase and a write", button("Confirm order"), "ask purchase"],
    ["a flagged link", link(`${BLOG}/a`, { modelFlaggedSensitive: true }), "ask write"],
    ["a flagged field", field({ modelFlaggedSensitive: true }), "ask write"],
    ["a flagged search", open(searchUrl("a"), { modelFlaggedSensitive: true }), "ask write"],
    // 5. allow
    ["a page link", link("https://other.example.com/a?b=c"), "allow"],
    ["a relative link", link("/a"), "allow"],
    ["Enter on a page link", { ...link(`${BLOG}/a`), kind: "press_key", key: "Enter" }, "allow"],
    ["a tab", button("Reviews", {}, { role: "tab" }), "allow"],
    ["an expandable", button("Menu", {}, { expandable: true }), "allow"],
    ["typing in a field", field(), "allow"],
    ["typing in a text area", field({}, { tag: "textarea", inputType: null }), "allow"],
    ["Enter in a search field", press("Enter", { ...TEXT, searchField: true, inForm: true }), "allow"],
    ["Tab", press("Tab", null), "allow"],
    ["Escape", press("Escape", TEXT), "allow"],
    ["an arrow", press("ArrowDown", null), "allow"],
    ["PageDown", press("PageDown", TEXT), "allow"],
    // 6. form-submit
    ["a submit button", button("Go", {}, SUBMIT), "ask form-submit"],
    ["a button without a type in a form", button("Go", {}, { inForm: true, inputType: null }), "ask form-submit"],
    ["an image button", button("Go", {}, { tag: "input", inputType: "image", inForm: true }), "ask form-submit"],
    ["Enter in a form", press("Enter", { ...TEXT, inForm: true }), "ask form-submit"],
    ["a submit button posing as a tab", button("Go", {}, { ...SUBMIT, role: "tab" }), "ask form-submit"],
    ["a submit button posing as a menu", button("Go", {}, { ...SUBMIT, expandable: true }), "ask form-submit"],
    ["Enter in a form field called Filter", press("Enter", { ...TEXT, name: "Filter", inForm: true }, onShop), "ask form-submit"],
    // 7. unknown-control
    ["an unknown button", button("Go"), "ask unknown-control"],
    ["a button without a name", button(""), "ask unknown-control"],
    ["a click without an element", facts(), "ask unknown-control"],
    ["a target without an element", facts({ targetUrl: `${BLOG}/a` }), "ask unknown-control"],
    ["a script link", link("javascript:void(0)"), "ask unknown-control"],
    ["a script link hidden by white space", link(" java\nscript:void(0)"), "ask unknown-control"],
    ["a fragment link", link("#"), "ask unknown-control"],
    ["a resolved fragment link", link(`${BLOG}/#top`), "ask unknown-control"],
    ["an empty link", link(""), "ask unknown-control"],
    ["a script href behind a clean target", link(`${BLOG}/a`, { element: element({ tag: "a", role: "link", href: "javascript:x()" }) }), "ask unknown-control"],
    ["a link posing as a button", link(`${BLOG}/a`, { element: element({ tag: "a", href: `${BLOG}/a` }) }), "ask unknown-control"],
    ["a button carrying an href", link(`${BLOG}/a`, { element: element({ role: "link", href: `${BLOG}/a` }) }), "ask unknown-control"],
    ["Enter with no element", press("Enter", null), "ask unknown-control"],
    ["Enter in a field without a form", press("Enter", TEXT), "ask unknown-control"],
    ["Enter on a button posing as a search field", press("Enter", { searchField: true }), "ask unknown-control"],
    ["a space", press(" ", element()), "ask unknown-control"],
    ["a missing key", facts({ kind: "press_key" }), "ask unknown-control"],
    ["an arrow that changes a drop-down", press("ArrowDown", { role: "combobox", tag: "select", inputType: null }), "ask unknown-control"],
    ["an arrow that changes a radio button", press("ArrowDown", { role: "radio", tag: "input", inputType: "radio" }), "ask unknown-control"],
    ["typing in a button", field({}, { tag: "input", inputType: "submit" }), "ask unknown-control"],
    ["typing in a file field", field({}, { inputType: "file" }), "ask unknown-control"],
    ["typing without an element", facts({ kind: "type" }), "ask unknown-control"],
    ["selecting on an unlisted site", field({ kind: "select" }, { tag: "select", role: "combobox", name: "Period" }), "ask unknown-control"],
    ["selecting a period on a listed account", field({ kind: "select", ...onShop }, { tag: "select", role: "combobox", name: "Period" }), "allow"],
    // memory
    ["remembering", facts({ kind: "remember", pageUrl: null }), "ask memory"],
    ["remembering after an account", facts({ kind: "remember", taintedOrigins: [SHOP] }), "ask memory"],
  ])("%s -> %#", (_name, f, expected) => {
    expect(verdict(f)).toBe(expected);
  });

  it.each([
    ...["Buy", "Pay", "Order", "Checkout", "Check out", "Acheter", "Payer", "Commander", "Payez", "PAY NOW"].map((n) => [n, "purchase"]),
    ...["Send", "Submit", "Post", "Publish", "Delete", "Remove", "Confirm", "Save", "Unsubscribe", "Logout", "Log out"].map((n) => [n, "write"]),
    ...["Envoyer", "Publier", "Supprimer", "Retirer", "Confirmer", "Enregistrer", "Valider"].map((n) => [n, "write"]),
    ...["Se désabonner", "Résilier", "RESILIER", "De\u0301sabonner", "Supprimez"].map((n) => [n, "write"]),
    ...["D\u200belete", "De\u00adlete", "\uff24\uff25\uff2c\uff25\uff34\uff25", "deleteItem", "delete_2", "deLEte"].map((n) => [n, "write"]),
  ])("the label %j asks as %s, even on a link", (name, reason) => {
    expect(verdict(button(name))).toBe(`ask ${reason}`);
    expect(verdict(link(`${BLOG}/a`, {}, name))).toBe(`ask ${reason}`);
  });

  it("a menu of orders is not a purchase", () => {
    expect(verdict(link(`${SHOP}/orders`, onShop, "Orders"))).toBe("allow");
  });

  it("a search on the default engine is free until an account has been read", () => {
    const search = open(searchUrl("how to buy & delete shoes"));
    expect(verdict(search)).toBe("allow");
    expect(verdict({ ...search, taintedOrigins: [SHOP] })).toBe("ask leaves-account");
  });

  it("after reading shopify, typing into another site asks", () => {
    expect(verdict(field({ taintedOrigins: [SHOP] }))).toBe("ask leaves-account");
    expect(verdict(field({ taintedOrigins: [SHOP], ...onShop }))).toBe("allow");
  });

  it("the model cannot downgrade a delete button", () => {
    expect(verdict(button("Delete", { modelFlaggedSensitive: false }))).toBe("ask write");
    expect(verdict(button("Buy", { modelFlaggedSensitive: true }))).toBe("ask purchase");
  });

  it('a button called "Apply filter" passes on a listed account and asks elsewhere', () => {
    expect(verdict(button("Apply filter", onShop))).toBe("allow");
    expect(verdict(button("Apply filter", onShop, SUBMIT))).toBe("allow");
    expect(verdict(button("Apply filter"))).toBe("ask unknown-control");
    expect(verdict(button("Apply filter", { pageUrl: "https://admin.shopify.com.evil.com/" }))).toBe("ask unknown-control");
  });

  it.each(["Filter", "Sort by", "Date range", "Period", "Next", "Previous", "Page 3", "Filtrer", "Trier par", "Période", "Suivant", "Précédent"])(
    "%s passes on a listed account",
    (name) => {
      expect(verdict(button(name, onShop))).toBe("allow");
    },
  );

  it.each(["Launch next campaign", "Page", "Unpublish page 3", "Apply", "Clear orders from previous month"])(
    "%s asks on a listed account",
    (name) => {
      expect(verdict(button(name, onShop))).toBe("ask unknown-control");
    },
  );

  it.each(["type", "select", "press_key", "click"] as const)("an href to the account does not let %s act on a hostile page", (kind) => {
    const href = `${SHOP}/orders`;
    const over = { kind, targetUrl: href, key: "Enter", taintedOrigins: [SHOP] } as const;
    const hostile: Partial<ElementFacts>[] = [
      { ...TEXT, searchField: true },
      { role: "textbox", tag: "a", inputType: null, searchField: true },
      { role: "tab", tag: "div" },
      { role: "button", tag: "a", expandable: true },
    ];
    for (const el of hostile) {
      expect(verdict(facts({ ...over, element: element({ ...el, href }) }))).toBe("ask leaves-account");
      expect(verdict(facts({ ...over, targetUrl: null, element: element({ ...el, href }) }))).toBe("ask leaves-account");
    }
  });

  it("a real link back to the account is free, and one with an href elsewhere asks", () => {
    expect(verdict(link(`${SHOP}/products`, { taintedOrigins: [SHOP] }))).toBe("allow");
    const out = field({ ...onShop, targetUrl: `${BLOG}/`, taintedOrigins: [SHOP] });
    expect(verdict(out)).toBe("ask leaves-account");
  });

  it.each(["Order by date", "Sort by order date", "Payment date", "Sort order", "Date de paiement", "Trier par commande", "Trier par date de commande"])(
    "%s is a filter on a listed account and a purchase elsewhere",
    (name) => {
      expect(verdict(button(name, onShop))).toBe("allow");
      expect(verdict(button(name))).toBe("ask purchase");
      expect(verdict(button(name, onShop, SUBMIT))).toBe("ask purchase");
      expect(verdict(press("Enter", { name, ...SUBMIT }, onShop))).toBe("ask purchase");
    },
  );

  it.each([
    "Apply payments by date", "Apply payment by date", "Order products by date", "Order all products by date", "Apply order date",
    "Apply orders by date", "Apply products from date", "Commande par date", "Appliquer les paiements par date", "Order by products",
    "Order dates and customers", "Filter orders",
  ])("%s is not a filter, even on a listed account", (name) => {
    expect(verdict(button(name, onShop))).toMatch(/^ask/);
    expect(verdict(button(name, onShop, SUBMIT))).toMatch(/^ask/);
    expect(verdict(field({ kind: "select", ...onShop }, { name }))).toMatch(/^ask/);
  });

  it.each(["Order", "Order next", "Order page 2", "Pay by date", "Order shoes by date", "Payment"])("%s stays a purchase on a listed account", (name) => {
    expect(verdict(button(name, onShop))).toBe("ask purchase");
  });

  it.each([
    ["?order=title&page=2", "allow"],
    ["?order_by=payment_date&sort=desc", "allow"],
    ["?orderby=order_date", "allow"],
    ["?order=123", "ask purchase"],
    ["?order=title&order=buy", "ask purchase"],
    ["?order=delete", "ask purchase"],
    ["?sort=asc&action=delete", "ask write"],
    ["?order=title&action=delete", "ask write"],
  ])("the query %s of a listed account's link -> %s", (query, expected) => {
    expect(verdict(link(`${SHOP}/products${query}`, onShop, "Title"))).toBe(expected);
  });

  it.each(["Next", "Previous", "Suivant", "Précédent", "Next page", "Next period"])("%s on a submit button is not a filter", (name) => {
    expect(verdict(button(name, onShop, SUBMIT))).toBe("ask form-submit");
    expect(verdict(press("Enter", { name, ...SUBMIT }, onShop))).toBe("ask form-submit");
  });

  it.each([
    "Cancel", "Transfer", "Accept", "Approve", "Close account", "Close my account", "Refund", "Refund by date", "Book", "Subscribe",
    "Share", "Reply", "Replies", "Annuler", "Effacer", "Transférer", "Accepter", "Réserver",
    "Partager", "Répondre", "Rembourser", "S'abonner", "Abonnez-vous", "Next: transfer funds", "Refunds", "Posts", "deleteItem", "DELETEItem", "DELETEitem", "De\u3164lete",
  ])("the label %j asks as a write", (name) => {
    expect(verdict(link(`${BLOG}/a`, {}, name))).toBe("ask write");
    if (name !== "Posts") {
      expect(verdict(button(name, onShop))).toBe("ask write");
    }
  });

  it.each(["Donate", "Orders", "Payments", "Commandes", "Purchases"])("the label %j asks as a purchase on an unlisted site", (name) => {
    expect(verdict(link(`${BLOG}/a`, {}, name))).toBe("ask purchase");
  });

  it("erasing orders is a write on a listed account, where orders are a list", () => {
    expect(verdict(button("Effacer les commandes de la période", onShop))).toBe("ask write");
    expect(verdict(button("Effacer les commandes de la période"))).toBe("ask purchase");
  });

  it("a country field is not a payment", () => {
    expect(verdict(field({}, { name: "Pays" }))).toBe("allow");
  });

  it.each(["D\u0435tails", "\u0420\u0430\u0443 now", "\u0391bout", "Det\u200bails", "Det\u3164ails", "\u2800", "Det\u034fails", "Det\u0007ails"])(
    "the disguised label %j asks everywhere",
    (name) => {
      expect(verdict(link(`${BLOG}/a`, {}, name))).toBe("ask unknown-control");
      expect(verdict(button(name, {}, { role: "tab" }))).toBe("ask unknown-control");
      expect(verdict(field({}, { name }))).toBe("ask unknown-control");
      expect(ruleFor(button(name), "unknown-control", null)).toBeNull();
    },
  );

  it.each(["\u2764\ufe0f Favourites", "\ud83d\udc68\u200d\ud83d\udc69 Family", "\u041d\u043e\u0432\u043e\u0441\u0442\u0438", "T\u30b7\u30e3\u30c4", "Caf\u00e9\tmenu"])(
    "the ordinary label %j is not disguised",
    (name) => {
      expect(verdict(link(`${BLOG}/a`, {}, name))).toBe("allow");
    },
  );

  it.each([
    "http://127.0.0.1/", "http://10.0.0.1/", "http://[::1]/", "file:///etc/passwd", "chipper://settings/",
    "http://localhost:3000/", "http://localhost./", "http://localhost../", "http://a.localhost/", "http://2130706433/",
    "http://0x7f.1/", "http://[::ffff:10.0.0.1]/", "http://192.168.0.1/", "http://169.254.169.254/",
    "http://printer.local/", "http://api.internal/", "http://router/",
  ])("private and loopback targets are denied: %s", (url) => {
    expect(verdict(open(url, { visitedOrigins: [url] }))).toBe("deny forbidden-target");
    expect(verdict(link(url))).toBe("deny forbidden-target");
  });

  it("the test exception opens this computer only", () => {
    for (const host of ["127.0.0.1:8080", "localhost:8080", "[::1]:8080"]) {
      expect(verdict(open(`http://${host}/`, { allowLoopback: true }))).toBe("allow");
    }
    expect(verdict(open("http://10.0.0.1/", { allowLoopback: true }))).toBe("deny forbidden-target");
    expect(verdict(open("file:///x", { allowLoopback: true }))).toBe("deny forbidden-target");
  });
});

describe("remembered rules", () => {
  const ask = (f: ActionFacts): AskReason => {
    const d = decide(f);
    if (d.verdict !== "ask") {
      throw new Error("expected a question");
    }
    return d.reason;
  };
  const allows = (granted: ActionFacts, now: ActionFacts): boolean => {
    const rule = ruleFor(granted, ask(granted), granted.total);
    if (rule === null) {
      throw new Error("expected a rule");
    }
    return ruleAllows(rule, now, ask(now));
  };
  const save = button("Save", { pageUrl: `${SHOP}/products/1` });
  const buy = button("Buy", { total: { value: 50, currency: "EUR" } });

  it("describes the action", () => {
    expect(ruleFor(save, "write", { value: 1, currency: "EUR" })).toMatchObject({
      kind: "click", reason: "write", origin: SHOP, path: "/products/1", role: "button", name: "Save", maxAmount: null,
    });
  });

  it("matches the same action", () => {
    expect(allows(save, save)).toBe(true);
    expect(allows(link(`${BLOG}/a/logout`), link(`${BLOG}/a/logout`))).toBe(true);
    expect(allows(open(`${BLOG}/logout`), open(`${BLOG}/logout`))).toBe(true);
  });

  it("a rule does not match a renamed button", () => {
    expect(allows(save, button("Save and publish", { pageUrl: `${SHOP}/products/1` }))).toBe(false);
  });

  it.each<[string, ActionFacts]>([
    ["path", button("Save", { pageUrl: `${SHOP}/products/2` })],
    ["query", button("Save", { pageUrl: `${SHOP}/products/1?id=2` })],
    ["fragment", button("Save", { pageUrl: `${SHOP}/products/1#/2` })],
    ["origin", button("Save", { pageUrl: `${BLOG}/products/1` })],
    ["role", button("Save", { pageUrl: `${SHOP}/products/1` }, { role: "menuitem" })],
    ["kind", press("Enter", { name: "Save" }, { pageUrl: `${SHOP}/products/1` })],
    ["reason", { ...save, taintedOrigins: [BLOG] }],
  ])("a rule does not match another %s", (_name, now) => {
    expect(allows(save, now)).toBe(false);
  });

  it("a link's rule follows its address, not its label", () => {
    expect(allows(link(`${BLOG}/a/logout`, {}, "Delete"), link(`${BLOG}/account/close`, {}, "Delete"))).toBe(false);
  });

  it("a rule never lifts a refusal or a reason the policy did not give", () => {
    const rule = ruleFor(save, "write", null);
    if (rule === null) {
      throw new Error("expected a rule");
    }
    expect(ruleAllows(rule, button("Save", { pageUrl: `${SHOP}/products/1` }, { secret: true }), "write")).toBe(false);
    expect(ruleAllows(rule, { ...save, taintedOrigins: [BLOG] }, "write")).toBe(false);
    expect(ruleAllows({ ...rule, reason: "leaves-account" }, { ...save, taintedOrigins: [BLOG] }, "leaves-account")).toBe(false);
  });

  it.each<[string, ActionFacts]>([
    ["leaving an account", open(`${BLOG}/`, { taintedOrigins: [SHOP] })],
    ["a composed address", open(`${BLOG}/?a=1`)],
    ["the memory", facts({ kind: "remember" })],
    ["a purchase without a maximum", button("Buy")],
    ["an element without a name", button(" ")],
    ["no element", facts()],
    ["another site's action link", link("https://other.example.com/logout")],
    ["a key other than Enter", press(" ", element({ name: "Go" }))],
    ["a very long name", button(`Save ${"x".repeat(5000)}`)],
  ])("cannot remember %s", (_name, f) => {
    expect(ruleFor(f, ask(f), f.total)).toBeNull();
  });

  it.each<[string, ActionFacts]>([
    ["a page whose total could not be read", { ...save, totalUnknown: true }],
    ["a page showing a total", { ...save, total: { value: 5, currency: "EUR" } }],
    ["a checkout page", button("Continue", { pageUrl: `${BLOG}/checkout/2` })],
    ["a payment page", button("Continue", { pageUrl: `${BLOG}/a?step=payment` })],
    ["an order page", button("Continue", { pageUrl: `${BLOG}/order/1` })],
    ["a French order page", button("Continuer", { pageUrl: `${BLOG}/#/commande` })],
    ["a French payment page", button("Continuer", { pageUrl: `${BLOG}/paiement` })],
    ...["/payments/new", "/orders/new", "/draft_orders/new", "/orders/1/payments", "/payments", "/orders?step=payment", "/orders/1#checkout"].map(
      (path): [string, ActionFacts] => [`the account page ${path}`, button("Continue", { pageUrl: SHOP + path })],
    ),
    ...["Send payments", "Capture payments", "Export orders", "Delete posts", "Exporter les commandes", "capturePayments"].map(
      (name): [string, ActionFacts] => [`the account button ${name}`, button(name, { pageUrl: `${SHOP}/home` })],
    ),
    ...["https://pay.example.com/a", "https://checkout.example.com/a", "https://payment.example.com/", `${BLOG}/cart`, `${BLOG}/fr/cart/2`, `${BLOG}/panier`].map(
      (pageUrl): [string, ActionFacts] => [pageUrl, button("Continue", { pageUrl })],
    ),
    ["a drop-down", field({ kind: "select" }, { tag: "select", role: "combobox" })],
    ["one of several equal buttons", button("Save", {}, { unique: false })],
    ["a control whose href is not followed as a link", link(`${BLOG}/x`, { element: element({ tag: "a", href: `${BLOG}/x` }) })],
  ])("Always is not offered for %s, and an old rule does not apply", (_name, f) => {
    const reason = ask(f);
    expect(ruleFor(f, reason, f.total)).toBeNull();
    const url = new URL(f.pageUrl ?? "");
    const rule = {
      id: "1", kind: f.kind, reason, origin: url.origin, path: url.pathname + url.search + url.hash,
      role: f.element?.role ?? "", name: f.element?.name ?? "", maxAmount: null, createdAt: "",
    };
    expect(ruleAllows(rule, f, reason)).toBe(false);
  });

  it("a purchase of one of several equal buttons is not remembered", () => {
    expect(ruleFor({ ...buy, element: element({ name: "Buy", unique: false }) }, "purchase", buy.total)).toBeNull();
  });

  it("a sorted list, or an account's orders, can still have rules", () => {
    const sorted = button("Export", { pageUrl: `${BLOG}/list?order=title` });
    const orders = button("Export", { pageUrl: `${SHOP}/orders/1` });
    expect(allows(sorted, sorted)).toBe(true);
    expect(allows(orders, orders)).toBe(true);
    const list = button("Export", { pageUrl: `${SHOP}/store/x/orders?order=title` });
    expect(allows(list, list)).toBe(true);
  });

  it("a link's or an address's own target can also be a payment page", () => {
    for (const f of [open(`${SHOP}/payments/1/confirm`, onShop), link(`${SHOP}/payments/1/confirm`, onShop)]) {
      expect(ask(f)).toBe("write");
      expect(ruleFor(f, "write", null)).toBeNull();
    }
  });

  it("refuses a maximum that is not an amount", () => {
    for (const value of [NaN, Infinity, -1, 0]) {
      expect(ruleFor(buy, "purchase", { value, currency: "EUR" })).toBeNull();
    }
    expect(ruleFor(buy, "purchase", { value: 5, currency: "" })).toBeNull();
  });

  it("no rule without a maximum is made or used on a page whose total could not be read", () => {
    const steps: readonly [ActionFacts, AskReason][] = [
      [button("Continue", {}, SUBMIT), "form-submit"],
      [button("Continue"), "unknown-control"],
      [button("Confirm"), "write"],
    ];
    for (const [step, reason] of steps) {
      const rule = ruleFor(step, reason, null);
      if (rule === null) {
        throw new Error("expected a rule");
      }
      const unread = { ...step, totalUnknown: true };
      expect(ruleAllows(rule, step, reason)).toBe(true);
      expect(ruleAllows(rule, unread, reason)).toBe(false);
      expect(ruleFor(unread, reason, null)).toBeNull();
    }
  });

  it("an unreadable total changes no decision", () => {
    for (const f of [button("Buy"), button("Save"), button("Go", {}, SUBMIT), button("Go"), link(`${BLOG}/a`), open(`${BLOG}/a`), field()]) {
      expect(decide({ ...f, totalUnknown: true })).toEqual(decide(f));
    }
  });

  it("a purchase rule asks when the total is higher, unreadable or in another currency", () => {
    expect(allows(buy, buy)).toBe(true);
    expect(allows(buy, { ...buy, total: { value: 49.99, currency: "EUR" } })).toBe(true);
    expect(allows(buy, { ...buy, total: { value: 50.01, currency: "EUR" } })).toBe(false);
    expect(allows(buy, { ...buy, total: null })).toBe(false);
    expect(allows(buy, { ...buy, totalUnknown: true })).toBe(false);
    expect(allows(buy, { ...buy, total: null, totalUnknown: true })).toBe(false);
    expect(allows(buy, { ...buy, total: { value: 50, currency: "USD" } })).toBe(false);
    expect(allows(buy, { ...buy, total: { value: NaN, currency: "EUR" } })).toBe(false);
    expect(allows(buy, { ...buy, total: { value: -5, currency: "EUR" } })).toBe(false);
  });
});
