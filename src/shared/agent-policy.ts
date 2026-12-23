/**
 * The approval policy of the Ask agent: may it do this in the user's logged-in accounts, must it
 * ask first, or is it refused?
 *
 * Everything about the page (labels, roles, addresses) is chosen by the page, and everything else
 * by a model that read it. So nothing here trusts a label to be harmless, except on the user's
 * own listed accounts, and whatever is not recognised asks. Pure.
 */

import { searchUrl } from "./address";
import { isAccountHost } from "./agent-config";
import type { ActionFacts, Amount, ApprovalRule, AskReason, Decision, ElementFacts } from "./agent-types";
import { isPublicIconHost } from "./favicon";
import { decideRequest } from "./request-policy";
import { plainWords } from "./text";

/** Longest name, role or path a rule may hold. */
export const MAX_RULE_CHARS = 2048;

/** Reasons a rule may lift. The others protect against leaks and always ask. */
export const REMEMBERABLE_REASONS: ReadonlySet<AskReason> = new Set<AskReason>(["purchase", "write", "form-submit", "unknown-control"]);

// Matched against words without accents, plurals included. The French forms cover "Payer", "Payez"
// and "Paye". Not "pays": in French it is the country field of every address form.
const PURCHASE = wordPattern(
  "buy|payment|purchase|order|check ?out|donate|achat|achete[rz]?|paye[rz]?|paiement|commande[rz]?",
  "pay",
);
const WRITE = wordPattern(
  "send|submit|post|publish|delete|remove|confirm|save|unsubscribe|log ?out|sign ?out|cancel|transfer|accept|approve|" +
    "close (?:(?:my|your|this|the) )?account|refund|book|subscribe|share|reply|replie|" +
    "envoye[rz]|envoie|envoi|publie[rz]?|supprime[rz]?|retire[rz]?|confirme[rz]?|enregistre[rz]?|valide[rz]?|" +
    "desabonne[rz]?|resilie[rz]?|deconnexion|deconnecte[rz]?|annule[rz]?|efface[rz]?|transfere[rz]?|accepte[rz]?|" +
    "reserve[rz]?|partage[rz]?|rembourse[rz]?|remboursement|abonne[rz]?|repond|repondre|repondez",
);
/** Lists an account is browsed by ("Orders", `/orders/1`), not actions, on the user's own accounts. */
const ACCOUNT_LISTS: ReadonlySet<string> = new Set(["orders", "commandes", "payments", "paiements", "posts"]);

/** An account page that lists orders or shows one: not `/orders/new`, not `/payments`. */
const ORDER_PAGE = /\/(?:orders|commandes)(?:\/\d+)?\/?$/u;
const PAYMENT_HOST = /^(?:pay|payments?|checkout)\./u;
const CART = wordPattern("cart|basket|panier");

const SORT_KEY = /^(?:order|sort)(?: ?by)?$/u;
const SORT_VALUES: ReadonlySet<string> = new Set(
  (
    "asc desc ascending descending date title name price amount total status created updated modified at by id number " +
    "order customer payment relevance popularity newest oldest"
  ).split(" "),
);

/** On a listed account, a control is a filter when it holds one of these words... */
const FILTER = wordPattern(
  "filters?|sort|dates?|periods?|next|previous|page \\d+|filtre[rs]?|trier|periodes?|suivante?|precedente?",
);
/**
 * ...and no word but these: "Launch next campaign" is not pagination. "clear" and the things a
 * list holds are left out on purpose: "Clear orders from previous month" erases, and "Apply
 * payments by date" pays.
 */
const FILTER_WORDS: ReadonlySet<string> = new Set(
  (
    "filter filters sort date dates period periods next previous page filtre filtrer filtres trier periode periodes suivant " +
    "suivante precedent precedente apply choose select show by the all a of and to from range start end last days " +
    "day week month year appliquer choisir afficher par le la les l " +
    "tous toutes un une de des du et au plage debut fin derniers jours jour semaine mois annee"
  ).split(" "),
);
/** The only labels where "order" and "payment" are what a list is sorted by. Whole labels. */
const SORT_LABEL =
  /^(?:sort order|(?:sort|order) by (?:(?:order |payment )?date|period|title|name|price|amount|total|status|number)|(?:order|payment) date|date de (?:paiement|commande)|trier par (?:commande|date de (?:paiement|commande)))$/u;
/** In a form these send the step just filled in: a checkout's "Next". */
const STEP_WORDS = wordPattern("next|previous|suivante?|precedente?");

/** Letters that pass for Latin ones, so a label can read "Delete" without holding the word. */
const LOOKALIKES = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Lisu}]/u;
/** Characters that show nothing. U+2800 is the blank Braille pattern. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800]|(?!\s)\p{Cc}/u;
/** Emoji are built with invisible joiners and variation marks. */
const EMOJI = /\p{Extended_Pictographic}[\p{Emoji_Modifier}\ufe0f\u200d]*/gu;

const TEXT_TYPES: ReadonlySet<string> = new Set(["", "text", "search", "email", "tel", "url"]);
const VALUE_TYPES: ReadonlySet<string> = new Set(["number", "date", "datetime-local", "month", "week", "time"]);
const TEXT_ROLES: ReadonlySet<string> = new Set(["textbox", "searchbox"]);
/** Controls whose value the arrow keys change. */
const VALUE_ROLES: ReadonlySet<string> = new Set([
  "combobox", "listbox", "option", "radio", "radiogroup", "menuitemradio", "slider", "spinbutton", "switch",
]);
const FOCUS_KEYS: ReadonlySet<string> = new Set(["Tab", "Escape"]);
const SCROLL_KEYS: ReadonlySet<string> = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown"]);

const ALLOW: Decision = { verdict: "allow" };
const FORBIDDEN: Decision = { verdict: "deny", reason: "forbidden-target" };

function ask(reason: AskReason): Decision {
  return { verdict: "ask", reason };
}

/** Matches whole words, in the singular or plural; `singular` ones only as they are. */
function wordPattern(alternatives: string, singular = "(?!)"): RegExp {
  return new RegExp(`(?:^| )(?:(?:${alternatives})(?:e?s)?|${singular})(?: |$)`, "u");
}

function parseUrl(text: string, base?: string): URL | null {
  try {
    return new URL(text, base);
  } catch {
    return null;
  }
}

/** Whether the agent may go to `url` or act there: a public website. */
export function isAllowedTarget(url: URL, allowLoopback: boolean): boolean {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  if (allowLoopback && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    return true;
  }
  return isPublicIconHost(url.hostname.replace(/\.+$/u, ""));
}

function withoutHash(url: URL): string {
  return url.href.split("#", 1)[0] ?? "";
}

/** Where an action leads. */
interface Destination {
  readonly page: URL | null;
  /** The addresses the element or the model names; none for a script or a fragment. */
  readonly links: readonly URL[];
  /**
   * Whether the action opens `links` and does nothing else. When it does not (typing in a field
   * that carries an href), it acts on the page, whatever address the page put there.
   */
  readonly follows: boolean;
}

/** `null` when the action leads, or happens, somewhere forbidden. */
function destinationOf(facts: ActionFacts): Destination | null {
  const page = facts.pageUrl === null ? null : parseUrl(facts.pageUrl);
  const allowed = (url: URL | null): url is URL => url !== null && isAllowedTarget(url, facts.allowLoopback);
  if (facts.kind === "open_url") {
    const target = parseUrl(facts.targetUrl ?? "");
    return allowed(target) ? { page, links: [target], follows: true } : null;
  }
  if (!allowed(page)) {
    return null;
  }
  const links: URL[] = [];
  let scripted = false;
  // Both are checked: if they disagree, the stricter one decides.
  for (const href of [facts.targetUrl, facts.element?.href ?? null]) {
    if (href === null) {
      continue;
    }
    const url = parseUrl(href, page.href);
    const samePage = href.trim() === "" || (href.includes("#") && url !== null && withoutHash(url) === withoutHash(page));
    if (samePage || url?.protocol === "javascript:") {
      scripted = true;
    } else if (allowed(url)) {
      links.push(url);
    } else {
      return null;
    }
  }
  return { page, links: scripted ? [] : links, follows: !scripted && links.length > 0 && followsLink(facts) };
}

/** A click on a real link, or Enter on it. */
function followsLink({ kind, key, element }: ActionFacts): boolean {
  const activates = kind === "click" || (kind === "press_key" && key === "Enter");
  return activates && element?.tag.toLowerCase() === "a" && element.role !== "button" && element.role !== "tab" && !isTextField(element);
}

function originsOf(urls: readonly string[]): ReadonlySet<string> {
  return new Set(urls.flatMap((url) => parseUrl(url)?.origin ?? []));
}

/** A plain search on the default engine; its redirect and settings addresses are not. */
function isDefaultSearch(url: URL): boolean {
  const engine = new URL(searchUrl(""));
  return (
    url.origin === engine.origin &&
    url.pathname === engine.pathname &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    [...url.searchParams.keys()].join() === "q"
  );
}

/** Whether an address can carry data chosen by the model, outside its path. */
function carriesData(url: URL): boolean {
  return url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "";
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    // One broken escape must not hide the others.
    return text.replace(/%([0-7][0-9a-f])/giu, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

function isSortParameter([key, value]: readonly [string, string]): boolean {
  const words = plainWords(value);
  return SORT_KEY.test(plainWords(key).join(" ")) && words.length > 0 && words.every((word) => SORT_VALUES.has(word));
}

/** The words of an address after its host, without `order=title` and other sort parameters. */
function addressText(url: URL): string {
  const query = [...url.searchParams].filter((entry) => !isSortParameter(entry));
  return [decoded(url.pathname), ...query.flat(), decoded(url.hash)].join(" ");
}

/** `text` as plain words: as it is, and with `deleteItem`, `DELETEItem` and `DELETEitem` split. */
function readings(text: string): string[][] {
  const composed = text.normalize("NFKC");
  return [
    composed,
    composed.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2").replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2"),
    composed.replace(/(\p{Lu}{2})(\p{Ll})/gu, "$1 $2"),
  ].map(plainWords);
}

function isAccountPage(page: URL | null, facts: ActionFacts): boolean {
  return page !== null && isAccountHost(page.hostname, facts.accounts);
}

function names(pattern: RegExp, text: string, onAccount: boolean): boolean {
  return readings(text).some((words) => pattern.test(words.filter((word) => !(onAccount && ACCOUNT_LISTS.has(word))).join(" ")));
}

/** "Order by date" on a listed account. On a submit button the same words may place an order. */
function isSortLabel(element: ElementFacts | null, page: URL | null, facts: ActionFacts): boolean {
  return element !== null && !isSubmitter(element) && isAccountPage(page, facts) && SORT_LABEL.test(plainWords(element.name).join(" "));
}

/** Purchase or write, when the label or the address names one. */
function namedAction(facts: ActionFacts, { page, links }: Destination): "purchase" | "write" | null {
  const onAccount = isAccountPage(page, facts);
  const label = facts.element?.name ?? "";
  const addresses = links.filter((url) => !isDefaultSearch(url)).map(addressText);
  if (links.length === 0) {
    // A script or a fragment: `javascript:buyNow()` says what the control does.
    for (const href of [facts.targetUrl, facts.element?.href ?? null]) {
      const url = href === null ? null : parseUrl(href, page?.href);
      if (url !== null) {
        addresses.push(addressText(url));
      }
    }
  }
  const purchaseTexts = isSortLabel(facts.element, page, facts) ? addresses : [label, ...addresses];
  if (purchaseTexts.some((text) => names(PURCHASE, text, onAccount))) {
    return "purchase";
  }
  return facts.modelFlaggedSensitive || [label, ...addresses].some((text) => names(WRITE, text, onAccount)) ? "write" : null;
}

/**
 * Purchase or write, when an address that a request goes to names one. `page` is the one that sends it.
 * Reading buys nothing, whatever the address is called: the user's choice.
 */
export function namedAddress(url: URL, page: URL | null, accounts: readonly string[], isRead: boolean): "purchase" | "write" | null {
  if (isRead && isDefaultSearch(url)) {
    return null;
  }
  const text = addressText(url);
  // `/orders` is a list to browse on the user's own account. A change sent there makes an order.
  if (!isRead && (PAYMENT_HOST.test(url.hostname) || names(PURCHASE, text, false))) {
    return "purchase";
  }
  return names(WRITE, text, page !== null && isAccountHost(page.hostname, accounts)) ? "write" : null;
}

/** Whether a part of the body of a change is called like a purchase. `value`: its text, if it is one. */
export function namesPurchase(name: string, value: string | null): boolean {
  return !isSortParameter([name, value ?? ""]) && names(PURCHASE, name, false);
}

/** Whether a label may not read as it is written: mixed alphabets, or characters nobody sees. */
function isDisguised(label: string): boolean {
  const text = label.replace(EMOJI, "");
  return INVISIBLE.test(text) || (/\p{Script=Latin}/u.test(text.normalize("NFKC")) && LOOKALIKES.test(text));
}

function typeOf(element: ElementFacts): string {
  return (element.inputType ?? "").toLowerCase();
}

function isTextField(element: ElementFacts): boolean {
  const tag = element.tag.toLowerCase();
  if (tag === "input") {
    return TEXT_TYPES.has(typeOf(element)) || VALUE_TYPES.has(typeOf(element));
  }
  return tag === "textarea" || (tag !== "button" && tag !== "select" && TEXT_ROLES.has(element.role));
}

/** A button that sends its form. In HTML a `<button>` without a type does. */
function isSubmitter(element: ElementFacts): boolean {
  const tag = element.tag.toLowerCase();
  const type = typeOf(element);
  return element.inForm && ((tag === "button" && type !== "button" && type !== "reset") || (tag === "input" && (type === "submit" || type === "image")));
}

function isAccountFilter(element: ElementFacts, facts: ActionFacts, { page }: Destination): boolean {
  if (isSortLabel(element, page, facts)) {
    return true;
  }
  const words = plainWords(element.name);
  const label = words.join(" ");
  if (isSubmitter(element) && STEP_WORDS.test(label)) {
    return false;
  }
  return isAccountPage(page, facts) && FILTER.test(label) && words.every((word) => FILTER_WORDS.has(word) || /^\d+$/u.test(word));
}

/** Whether a movement key only moves: in a list or a slider, an arrow changes the value. */
function onlyMoves(key: string | null, element: ElementFacts | null): boolean {
  if (key === null || FOCUS_KEYS.has(key)) {
    return key !== null;
  }
  if (!SCROLL_KEYS.has(key)) {
    return false;
  }
  if (element === null || (element.tag.toLowerCase() === "input" && TEXT_TYPES.has(typeOf(element)))) {
    return true;
  }
  const isValue = VALUE_ROLES.has(element.role) || ["select", "input"].includes(element.tag.toLowerCase());
  return !isValue;
}

/** A click, or Enter, which clicks the focused element. */
function decideActivation(facts: ActionFacts, element: ElementFacts, destination: Destination): Decision {
  if (facts.kind === "press_key" && isTextField(element)) {
    // Enter in a field sends its form, whatever the field is called.
    if (element.searchField) {
      return ALLOW;
    }
    return ask(element.inForm ? "form-submit" : "unknown-control");
  }
  if (destination.follows || isAccountFilter(element, facts, destination)) {
    return ALLOW;
  }
  if (isSubmitter(element)) {
    // Checked before the harmless roles: a page can put role="tab" on its submit button.
    return ask(element.searchField ? "unknown-control" : "form-submit");
  }
  return element.role === "tab" || element.expandable ? ALLOW : ask("unknown-control");
}

/** Decides one action. The first rule that applies wins; see the design's approval policy. */
export function decide(facts: ActionFacts): Decision {
  const { element, kind } = facts;
  if (kind === "remember") {
    return ask("memory");
  }
  if (kind === "request") {
    return decideRequest(facts);
  }
  const destination = destinationOf(facts);
  if (destination === null) {
    return FORBIDDEN;
  }
  if (element !== null && (element.secret || typeOf(element) === "password")) {
    return { verdict: "deny", reason: "secret-field" };
  }
  const { page, links, follows } = destination;
  // What is typed or clicked reaches the page itself, so an href cannot vouch for the page.
  const goesTo = follows || page === null ? links : [page, ...links];
  if (facts.taintedOrigins.length > 0) {
    const tainted = originsOf(facts.taintedOrigins);
    if (!goesTo.every((url) => tainted.has(url.origin))) {
      return ask("leaves-account");
    }
  }
  if (kind === "open_url") {
    const visited = originsOf(facts.visitedOrigins);
    if (links.some((url) => carriesData(url) && !visited.has(url.origin) && !isDefaultSearch(url))) {
      return ask("composed-url");
    }
  }
  const named = namedAction(facts, destination);
  if (named !== null) {
    return ask(named);
  }
  if (element !== null && isDisguised(element.name)) {
    return ask("unknown-control");
  }
  switch (kind) {
    case "open_url":
      return ALLOW;
    case "type":
      return element !== null && isTextField(element) ? ALLOW : ask("unknown-control");
    case "select":
      return element !== null && isAccountFilter(element, facts, destination) ? ALLOW : ask("unknown-control");
    case "press_key":
      if (facts.key !== "Enter") {
        return onlyMoves(facts.key, element) ? ALLOW : ask("unknown-control");
      }
      return element === null ? ask("unknown-control") : decideActivation(facts, element, destination);
    case "click":
      return element === null ? ask("unknown-control") : decideActivation(facts, element, destination);
  }
}

type RuleTarget = Pick<ApprovalRule, "kind" | "reason" | "origin" | "path" | "role" | "name">;

/** Whether an address is where people pay: a rule without a maximum must not work there. */
function isPaymentAddress(url: URL, facts: ActionFacts): boolean {
  const place = new URL(url);
  if (isAccountPage(url, facts)) {
    place.pathname = place.pathname.replace(ORDER_PAGE, "");
  }
  return PAYMENT_HOST.test(url.hostname) || [PURCHASE, CART].some((pattern) => names(pattern, addressText(place), false));
}

/** Whether an action other than a named purchase may still pay: "Continue" on a checkout. */
function mayPay(facts: ActionFacts, { page, links }: Destination): boolean {
  const label = facts.element?.name ?? "";
  return (
    facts.total !== null ||
    facts.totalUnknown ||
    names(PURCHASE, label, false) ||
    readings(label).some((words) => words.some((word) => ACCOUNT_LISTS.has(word))) ||
    [page, ...links].some((url) => url !== null && isPaymentAddress(url, facts))
  );
}

/** What a rule for this action is about, or `null` when no rule may cover it. */
function ruleTarget(facts: ActionFacts, reason: AskReason): RuleTarget | null {
  const decision = decide(facts);
  // Decided again here, so a rule can never lift a refusal or another reason.
  if (decision.verdict !== "ask" || decision.reason !== reason || !REMEMBERABLE_REASONS.has(reason)) {
    return null;
  }
  const destination = destinationOf(facts);
  const { kind, element } = facts;
  if (destination === null || kind === "request" || kind === "select" || kind === "type" || (kind === "press_key" && facts.key !== "Enter")) {
    return null; // A rule does not say which value, text, key or request it is about.
  }
  const { page, links, follows } = destination;
  if (reason !== "purchase" && mayPay(facts, destination)) {
    return null; // This rule would have no maximum.
  }
  if (links.length > 0 && !follows) {
    return null; // The rule could not say where the control's href leads.
  }
  const place = links[0] ?? page;
  if (place === null || links.some((url) => url.href !== place.href)) {
    return null;
  }
  if (kind !== "open_url") {
    // The user must have seen what the rule covers: one element, with a readable name. A link to
    // another site would make the rule work from any page that copies the link.
    if (element === null || !element.unique || element.name.trim() === "" || isDisguised(element.name) || page?.origin !== place.origin) {
      return null;
    }
  }
  const path = place.pathname + place.search + place.hash;
  const role = element?.role ?? "";
  const name = element?.name ?? "";
  if ([path, role, name].some((text) => text.length > MAX_RULE_CHARS)) {
    return null;
  }
  return { kind, reason, origin: place.origin, path, role, name };
}

/** Whether `amount` can be a purchase's maximum. */
export function isMaxAmount(amount: Amount): boolean {
  return Number.isFinite(amount.value) && amount.value > 0 && /^[A-Z]{3}$/u.test(amount.currency);
}

/** The rule "Always" creates for this action, or `null` when it must keep asking. */
export function ruleFor(facts: ActionFacts, reason: AskReason, maxAmount: Amount | null): ApprovalRule | null {
  const target = ruleTarget(facts, reason);
  if (target === null) {
    return null;
  }
  const isPurchase = reason === "purchase";
  if (isPurchase && (maxAmount === null || !isMaxAmount(maxAmount))) {
    return null;
  }
  return {
    id: globalThis.crypto.randomUUID(),
    ...target,
    maxAmount: isPurchase ? maxAmount : null,
    createdAt: new Date().toISOString(),
  };
}

/** Whether `rule` lifts the question `reason` for this action. */
export function ruleAllows(rule: ApprovalRule, facts: ActionFacts, reason: AskReason): boolean {
  const target = ruleTarget(facts, reason);
  if (target === null || !isSameAction(rule, target)) {
    return false;
  }
  if (reason !== "purchase") {
    return true;
  }
  const { maxAmount } = rule;
  const { total } = facts;
  if (maxAmount === null || total === null || facts.totalUnknown) {
    return false;
  }
  return total.currency === maxAmount.currency && total.value >= 0 && total.value <= maxAmount.value;
}

/** Whether two rules, or a rule and an action, are about the same thing. */
export function isSameAction(a: RuleTarget, b: RuleTarget): boolean {
  return a.kind === b.kind && a.reason === b.reason && a.origin === b.origin && a.path === b.path && a.role === b.role && a.name === b.name;
}
