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
import { plainWords } from "./text";

/** Longest name, role or path a rule may hold. */
export const MAX_RULE_CHARS = 2048;

/** Reasons a rule may lift. The others protect against leaks and always ask. */
export const REMEMBERABLE_REASONS: ReadonlySet<AskReason> = new Set<AskReason>(["purchase", "write", "form-submit", "unknown-control"]);

// Matched against words without accents. The French forms cover "Payer", "Payez" and "Paye".
const PURCHASE = wordPattern(
  "buy|pay|payment|purchase|order|check ?out|achat|achete[rz]?|paye[rz]?|paiement|commande[rz]?",
);
const WRITE = wordPattern(
  "send|submit|post|publish|delete|remove|confirm|save|unsubscribe|log ?out|sign ?out|" +
    "envoye[rz]|envoie|envoi|publie[rz]?|supprime[rz]?|retire[rz]?|confirme[rz]?|enregistre[rz]?|valide[rz]?|" +
    "desabonne[rz]?|resilie[rz]?|deconnexion|deconnecte[rz]?",
);

/** On a listed account, a control is a filter when it holds one of these words... */
const FILTER = wordPattern(
  "filters?|sort|dates?|periods?|next|previous|page \\d+|filtre[rs]?|trier|periodes?|suivante?|precedente?",
);
/**
 * ...and no word but these: "Launch next campaign" is not pagination. "clear" and "effacer" are
 * left out on purpose: "Clear orders from previous month" erases.
 */
const FILTER_WORDS: ReadonlySet<string> = new Set(
  (
    "filter filters sort date dates period periods next previous page filtre filtrer filtres trier periode periodes suivant " +
    "suivante precedent precedente apply choose select show by the all a of and to from range start end last days " +
    "day week month year results products orders customers appliquer choisir afficher par le la les l " +
    "tous toutes un une de des du et au plage debut fin derniers jours jour semaine mois annee resultats produits commandes clients"
  ).split(" "),
);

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

function wordPattern(alternatives: string): RegExp {
  return new RegExp(`(?:^| )(?:${alternatives})(?: |$)`, "u");
}

function parseUrl(text: string, base?: string): URL | null {
  try {
    return new URL(text, base);
  } catch {
    return null;
  }
}

/** Whether the agent may go to `url` or act there: a public website. */
function isAllowedTarget(url: URL, allowLoopback: boolean): boolean {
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
  /** The addresses it opens; empty for a control, which acts on the page itself. */
  readonly links: readonly URL[];
  /** An href that runs a script or stays on the page: the element is a control. */
  readonly scripted: boolean;
}

/** `null` when the action leads, or happens, somewhere forbidden. */
function destinationOf(facts: ActionFacts): Destination | null {
  const page = facts.pageUrl === null ? null : parseUrl(facts.pageUrl);
  const allowed = (url: URL | null): url is URL => url !== null && isAllowedTarget(url, facts.allowLoopback);
  if (facts.kind === "open_url") {
    const target = parseUrl(facts.targetUrl ?? "");
    return allowed(target) ? { page, links: [target], scripted: false } : null;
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
  return { page, links: scripted ? [] : links, scripted };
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

/** Purchase or write, when the label or the address names one. */
function namedAction(facts: ActionFacts, { links }: Destination): "purchase" | "write" | null {
  const texts = [facts.element?.name ?? ""];
  for (const url of links) {
    if (!isDefaultSearch(url)) {
      texts.push(decoded(url.pathname + url.search + url.hash));
    }
  }
  if (links.length === 0) {
    // A script or a fragment: `javascript:buyNow()` says what the control does.
    texts.push(decoded(facts.targetUrl ?? ""), decoded(facts.element?.href ?? ""));
  }
  // Each text is read as it is and with `deleteItem` split in two.
  const spoken = texts
    .flatMap((text) => [text, text.replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")])
    .map((text) => plainWords(text).join(" "));
  if (spoken.some((text) => PURCHASE.test(text))) {
    return "purchase";
  }
  return facts.modelFlaggedSensitive || spoken.some((text) => WRITE.test(text)) ? "write" : null;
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

function isPageLink(element: ElementFacts, { links }: Destination): boolean {
  return links.length > 0 && element.tag.toLowerCase() === "a" && element.role !== "button";
}

function isAccountFilter(element: ElementFacts, facts: ActionFacts, { page }: Destination): boolean {
  if (page === null || !isAccountHost(page.hostname, facts.accounts)) {
    return false;
  }
  const words = plainWords(element.name);
  return FILTER.test(words.join(" ")) && words.every((word) => FILTER_WORDS.has(word) || /^\d+$/u.test(word));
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
  if (isPageLink(element, destination) || isAccountFilter(element, facts, destination)) {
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
  const destination = destinationOf(facts);
  if (destination === null) {
    return FORBIDDEN;
  }
  if (element !== null && (element.secret || typeOf(element) === "password")) {
    return { verdict: "deny", reason: "secret-field" };
  }
  const { page, links } = destination;
  const goesTo = links.length > 0 ? links : page === null ? [] : [page];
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

/** What a rule for this action is about, or `null` when no rule may cover it. */
function ruleTarget(facts: ActionFacts, reason: AskReason): RuleTarget | null {
  const decision = decide(facts);
  // Decided again here, so a rule can never lift a refusal or another reason.
  if (decision.verdict !== "ask" || decision.reason !== reason || !REMEMBERABLE_REASONS.has(reason)) {
    return null;
  }
  const destination = destinationOf(facts);
  const { kind, element } = facts;
  if (destination === null || (kind === "press_key" && facts.key !== "Enter")) {
    return null; // A rule does not say which key it is about.
  }
  const { page, links } = destination;
  const place = links[0] ?? page;
  if (place === null || links.some((url) => url.href !== place.href)) {
    return null;
  }
  if (kind !== "open_url") {
    // Without a name, every icon button of the page would match. A link to another site would
    // make the rule work from any page that copies the link.
    if (element === null || element.name.trim() === "" || page?.origin !== place.origin) {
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
  if (maxAmount === null || total === null) {
    return false;
  }
  return total.currency === maxAmount.currency && total.value >= 0 && total.value <= maxAmount.value;
}

/** Whether two rules, or a rule and an action, are about the same thing. */
export function isSameAction(a: RuleTarget, b: RuleTarget): boolean {
  return a.kind === b.kind && a.reason === b.reason && a.origin === b.origin && a.path === b.path && a.role === b.role && a.name === b.name;
}
