/**
 * The "Always" rules: what one covers, and whether it lifts a question. Any question may be answered
 * with "Always" (the user's choice), so a rule covers the very action that was approved and nothing
 * else. What its fields do not tell is in a hash: a rule never holds what is typed or sent. Pure.
 */

import { decide, type Destination, destinationOf, mayPay } from "./agent-policy";
import type { ActionFacts, Amount, ApprovalRule, AskReason, RequestRule } from "./agent-types";
import { addressWithout, digest, fingerprint, type Json, variableFields } from "./request";
import { isPurchase, operationText } from "./request-policy";

/** Longest text a rule holds. The end of a longer one is in the hash. */
export const MAX_RULE_CHARS = 2048;
/** Most fields of a request that may change. */
export const MAX_VARIABLE = 50;

type RuleTarget = Pick<ApprovalRule, "kind" | "reason" | "origin" | "path" | "role" | "name" | "accounts" | "pin" | "request">;

function clip(text: string): string {
  // By length, as the store checks it, and never half a character.
  return text.slice(0, MAX_RULE_CHARS).replace(/[\ud800-\udbff]$/u, "");
}

/** The accounts whose data may leave. Known by the user as read when they were asked. */
function accountsOf({ taintedOrigins }: ActionFacts, reason: AskReason): readonly string[] {
  return reason === "leaves-account" ? [...new Set(taintedOrigins)].sort() : [];
}

/** Whether an action on a page can pay: typing or choosing only fills the page in. */
function activates({ kind, key }: ActionFacts): boolean {
  return kind === "click" || (kind === "press_key" && key === "Enter");
}

/** Whether money may be involved. */
function pays(facts: ActionFacts, reason: AskReason): boolean {
  if (facts.kind === "request") {
    return isPurchase(facts);
  }
  const destination = activates(facts) ? destinationOf(facts) : null;
  return reason === "purchase" || (destination !== null && mayPay(facts, destination));
}

/** Whether "Always" needs the most that may be paid: there is a total to compare it with. */
export function needsMaximum(facts: ActionFacts, reason: AskReason): boolean {
  return facts.total !== null && pays(facts, reason);
}

/** What the user approved that the fields of the rule do not tell. `null`: it cannot be told either. */
function detailsOf(facts: ActionFacts, reason: AskReason, { page, links, follows }: Destination, place: URL): Record<string, Json> | null {
  const { kind, element, key, input, targetUrl } = facts;
  const details: Record<string, Json> = {};
  if (kind === "type" || kind === "select") {
    if (input === null) {
      return null;
    }
    details.input = input;
  }
  if (kind === "press_key" && key !== "Enter") {
    details.key = key;
  }
  if (place.username !== "" || place.password !== "") {
    details.signIn = [place.username, place.password];
  }
  if (kind !== "open_url") {
    if (follows) {
      if (page?.origin !== place.origin) {
        details.from = page?.origin ?? null; // Or any page that copies the link could use the rule.
      }
      if (links.some((url) => url.href !== place.href)) {
        details.links = links.map((url) => url.href);
      }
    } else {
      // Also a script: it says what a button does that is called the same as another.
      const hrefs = [targetUrl, element?.href ?? null].filter((href) => href !== null && !/^\s*#?\s*$/u.test(href));
      if (hrefs.length > 0) {
        details.links = [...new Set(hrefs)];
      }
      const isNamed = element?.unique === true && element.name.trim() !== "";
      if (element === null) {
        details.element = false;
      } else if (facts.place === "unknown" || (facts.place === "alone" && !isNamed)) {
        return null;
      } else if (facts.place !== "alone") {
        details.place = facts.place.key;
      }
    }
  }
  if (activates(facts) && reason !== "purchase" && facts.total === null && pays(facts, reason)) {
    details.mayPay = true; // Not what was approved on a page that spoke of no money.
  }
  return details;
}

function pageTarget(facts: ActionFacts, reason: AskReason): RuleTarget | null {
  const { kind, element, input } = facts;
  const none = { kind, reason, role: "", name: "", accounts: accountsOf(facts, reason), request: null };
  if (kind === "remember") {
    return input === null ? null : { ...none, origin: "", path: "", pin: digest({ input }) };
  }
  const destination = destinationOf(facts);
  const place = destination === null ? undefined : destination.follows ? destination.links[0] : destination.page;
  const details = destination === null || !place ? null : detailsOf(facts, reason, destination, place);
  if (!place || details === null) {
    return null;
  }
  const texts = { path: place.pathname + place.search + place.hash, role: element?.role ?? "", name: element?.name ?? "" };
  if (Object.values(texts).some((text) => text.length > MAX_RULE_CHARS)) {
    details.whole = texts;
  }
  return {
    ...none,
    origin: place.origin,
    path: clip(texts.path),
    role: clip(texts.role),
    name: clip(texts.name),
    pin: Object.keys(details).length === 0 ? null : digest(details),
  };
}

/** What a rule covers of a request. `null`: there is none, or a value named in `variable` must not change. */
function requestPart({ request }: ActionFacts, variable: readonly string[]): RequestRule | null {
  if (request === null || variable.length > MAX_VARIABLE || new Set(variable).size !== variable.length) {
    return null;
  }
  const { spec, answers } = request;
  // Never on the word of the panel: what may change is found again here.
  const labels = variable.length === 0 ? new Map<string, string>() : new Map(variableFields(spec).map(({ at, label }) => [at, label]));
  if (!variable.every((at) => labels.has(at))) {
    return null;
  }
  const operation = operationText(spec);
  const print = fingerprint(spec, variable);
  return {
    method: spec.method,
    address: clip(addressWithout(spec, variable)),
    operation: operation === null ? null : clip(operation),
    variable: [...variable],
    labels: variable.map((at) => clip(labels.get(at) ?? "")),
    // The model chose which part of an answer a name stands for: another value is another request.
    fingerprint: answers === "" ? print : digest([print, answers]),
  };
}

function requestTarget(facts: ActionFacts, reason: AskReason, variable: readonly string[]): RuleTarget | null {
  const request = requestPart(facts, variable);
  if (request === null || facts.pageUrl === null) {
    return null;
  }
  const { origin } = new URL(facts.pageUrl);
  return { kind: "request", reason, origin, path: "", role: "", name: "", accounts: accountsOf(facts, reason), pin: null, request };
}

/** What a rule for this action is about, or `null` when none can say it. */
function ruleTarget(facts: ActionFacts, reason: AskReason, variable: readonly string[]): RuleTarget | null {
  const decision = decide(facts);
  // Decided again here, so a rule can never lift a refusal or another reason.
  if (decision.verdict !== "ask" || decision.reason !== reason) {
    return null;
  }
  if (facts.kind === "request") {
    return requestTarget(facts, reason, variable);
  }
  return variable.length > 0 ? null : pageTarget(facts, reason);
}

/** Whether `amount` can be a maximum. */
export function isMaxAmount(amount: Amount): boolean {
  return Number.isFinite(amount.value) && amount.value > 0 && /^[A-Z]{3}$/u.test(amount.currency);
}

/**
 * The rule "Always" creates for this action. `variable`: the fields of a request that the user lets
 * change. `null`: a maximum is missing, a field must not change, or nothing tells the element from others.
 */
export function ruleFor(facts: ActionFacts, reason: AskReason, maxAmount: Amount | null, variable: readonly string[] = []): ApprovalRule | null {
  const target = ruleTarget(facts, reason, variable);
  const isLimited = needsMaximum(facts, reason);
  if (target === null || (isLimited && (maxAmount === null || !isMaxAmount(maxAmount)))) {
    return null;
  }
  return {
    id: globalThis.crypto.randomUUID(),
    ...target,
    maxAmount: isLimited ? maxAmount : null,
    covers: clip([...(facts.kind === "request" ? [] : [whatOf(facts)]), ...limitsOf(facts, reason)].join(" ")),
    createdAt: new Date().toISOString(),
  };
}

function sameTarget(a: RuleTarget, b: RuleTarget): boolean {
  const texts = ({ kind, reason, origin, path, role, name, pin, request }: RuleTarget): string =>
    JSON.stringify([kind, reason, origin, path, role, name, pin, request?.fingerprint ?? null]);
  return texts(a) === texts(b);
}

/** Whether `rule` lifts the question `reason` for this action. */
export function ruleAllows(rule: ApprovalRule, facts: ActionFacts, reason: AskReason): boolean {
  if (rule.kind !== facts.kind || rule.reason !== reason) {
    return false;
  }
  const target = ruleTarget(facts, reason, rule.request?.variable ?? []);
  if (target === null || !sameTarget(rule, target) || !target.accounts.every((account) => rule.accounts.includes(account))) {
    return false;
  }
  const { maxAmount } = rule;
  const { total } = facts;
  if (!needsMaximum(facts, reason)) {
    return maxAmount === null; // One with a maximum has nothing to compare it with.
  }
  return maxAmount !== null && total?.currency === maxAmount.currency && total.value >= 0 && total.value <= maxAmount.value;
}

/** Whether two rules are about the same thing, so that the later one replaces the other. */
export function isSameAction(a: ApprovalRule, b: ApprovalRule): boolean {
  return sameTarget(a, b) && a.accounts.join() === b.accounts.join() && (a.maxAmount === null) === (b.maxAmount === null);
}

/** Whether a rule fits this request, from whatever page and for whatever reason. */
export function coversRequest({ request }: ApprovalRule, facts: ActionFacts): boolean {
  return requestPart(facts, request?.variable ?? [])?.fingerprint === (request?.fingerprint ?? null);
}

// --- For the user ---

/** The action, in words. */
function whatOf(facts: ActionFacts): string {
  const { kind, key } = facts;
  switch (kind) {
    case "open_url":
      return "“Always” covers opening this exact address.";
    case "type":
      return "“Always” covers typing this exact text in this field of this same page.";
    case "select":
      return "“Always” covers choosing this exact value in this list of this same page.";
    case "remember":
      return "“Always” covers saving this exact note again.";
    case "press_key":
      return key === "Enter"
        ? "“Always” covers later uses of Enter on this same element of this same page, whatever it sends."
        : "“Always” covers later uses of this key on this same element of this same page.";
    case "click":
      return destinationOf(facts)?.follows === true
        ? "“Always” covers following this link to this exact address."
        : "“Always” covers later uses of this same button on this same page, whatever it sends.";
    case "request": {
      const canChange = facts.request !== null && variableFields(facts.request.spec).length > 0;
      return `“Always” covers this exact request. ${canChange ? "Only the fields you tick may change." : "Nothing in it may change."}`;
    }
  }
}

/** What else must be the same. */
function limitsOf(facts: ActionFacts, reason: AskReason): string[] {
  const { place, request, pageUrl, kind } = facts;
  const isPlaced = typeof place === "object" && kind !== "request" && destinationOf(facts)?.follows !== true;
  return [
    ...(isPlaced ? [`Only the one ${place.text}.`] : []),
    ...(request === null || pageUrl === null ? [] : [`Only from a page of ${new URL(pageUrl).origin}.`]),
    ...(request === null || request.answers === "" ? [] : ["A value from an earlier answer must stay the same."]),
    ...(reason === "leaves-account" ? [`Only for data of ${accountsOf(facts, reason).join(", ")}.`] : []),
    ...(facts.total === null && pays(facts, reason) ? ["No total can be read here, so there is no maximum amount."] : []),
  ];
}

/** What the card says "Always" will cover. Some of it was chosen by the page. */
export function coverLines(facts: ActionFacts, reason: AskReason): string[] {
  return [whatOf(facts), ...limitsOf(facts, reason), "Later tasks will not ask, even if a result was unknown or refused."];
}
