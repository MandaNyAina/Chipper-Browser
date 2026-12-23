/**
 * What the policy decides on and what the user is shown, from one look at the page. Pure.
 *
 * Labels and addresses are chosen by the page, and texts by a model that read it: they are shown
 * whole, with what cannot be seen made visible.
 */

import { decide, ruleFor } from "../../shared/agent-policy";
import type { ToolCall } from "../../shared/agent-protocol";
import type { ActionFacts, ActionKind, Amount, AskReason, Step } from "../../shared/agent-types";
import type { Entry } from "../../shared/library";
import { fieldsOf, type RequestRef } from "../../shared/request";
import { clipText } from "../../shared/text";
import { holdsSecret } from "../../shared/trace";
import type { BrowserDriver, Inspected } from "./driver";

/** A tool call that acts, and so goes through the policy. */
export type Action = Extract<ToolCall, { name: ActionKind }>;

export interface Look {
  readonly facts: ActionFacts;
  readonly inspected: Inspected | null;
  /** The tab looked at. A popup may have become the agent's tab since. */
  readonly driver: BrowserDriver | null;
  /** Sends the request that was looked at. */
  readonly token?: string;
}

/** What the panel shows to ask the user. */
export interface ApprovalRequest {
  readonly id: string;
  readonly reason: AskReason;
  readonly action: string;
  readonly site: string;
  readonly label: string;
  readonly canRemember: boolean;
  readonly total: Amount | null;
  /** What a request holds, and what the action is part of when a task runs an entry. A line each. */
  readonly context: readonly string[];
}

/** An entry that a task runs, as far as it is. The user only sees the action they are asked about. */
export interface EntryProgress {
  readonly entry: Pick<Entry, "name" | "kind">;
  /** From 1. */
  step: number;
  /** Those the model gave. */
  readonly values: Readonly<Record<string, string>>;
  /** What was put in the pages so far, defaults and fixed texts included. */
  readonly inputs: { readonly do: "type" | "select"; readonly name: string; readonly text: string }[];
}

const MAX_STEP_CHARS = 500;
const ANY_AMOUNT: Amount = { value: 1, currency: "EUR" };
const UNSEEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/gu;

/** `text` with a mark for each character that shows nothing or reorders the others. */
export function visible(text: string): string {
  // Every other emoji holds U+FE0F, which hides nothing.
  return text.replace(UNSEEN, (character) => (character === "\ufe0f" ? character : "\ufffd"));
}

export function originOf(url: string | null): string | null {
  try {
    const { origin } = new URL(url ?? "");
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/** Whether two looks saw the same thing. The place on the page may differ, and the token does. */
export function isSameLook(a: Look, b: Look): boolean {
  const seen = ({ facts }: Look): string => {
    const { kind, pageUrl, targetUrl, element, key, total, totalUnknown, request } = facts;
    return JSON.stringify([kind, pageUrl, targetUrl, element, key, total, totalUnknown, request?.fingerprint, request?.unseen]);
  };
  return a.driver === b.driver && seen(a) === seen(b);
}

/** Whether what the user approved, for `reason`, still is what would be done now. */
export function isStillApproved(approved: Look, now: Look, reason: AskReason): boolean {
  if (!isSameLook(approved, now)) {
    return false;
  }
  const decision = decide(now.facts);
  return decision.verdict === "allow" || (decision.verdict === "ask" && decision.reason === reason);
}

/** `text` between quotes it cannot close: a name must not pass for the words of the browser. */
function quoted(text: string): string {
  return `"${visible(text).replace(/["\\]/gu, "\\$&")}"`;
}

const HIDDEN = "(hidden: it may be a card number or a key)";

/** A value given to an entry, or typed by it. */
function shown(text: string): string {
  return holdsSecret(text) ? HIDDEN : quoted(text);
}

function contextOf({ entry, step, values, inputs }: EntryProgress): string[] {
  return [
    `Part of the saved ${entry.kind} ${quoted(entry.name)}, step ${String(step)}`,
    ...Object.entries(values).map(([name, value]) => `${visible(name)}: ${shown(value)}`),
    ...inputs.map((input) => `${input.do === "type" ? "Typed" : "Chosen"} in ${quoted(input.name.replace(/\s+/gu, " "))}: ${shown(input.text)}`),
  ];
}

/** What the call does, in a few words and with all of its text. */
export function actionOf(call: ToolCall): string {
  switch (call.name) {
    case "open_url":
      return `Open ${visible(call.url)}`;
    case "click":
      return "Click";
    case "type":
      return `Type ${quoted(call.text)}`;
    case "select":
      return `Choose ${quoted(call.value)}`;
    case "press_key":
      return `Press ${call.key}`;
    case "remember":
      return "Remember this note in later conversations";
    case "snapshot":
      return "Look at the page";
    case "read_text":
      return "Read the page";
    case "read":
      return `Read a part of the page as ${quoted(call.as)}${call.settled ? ", once it stops changing" : ""}`;
    case "expect":
      return `Check that the page shows ${quoted(call.text)}`;
    case "screenshot":
      return "Take a picture of the page";
    case "scroll":
      return `Scroll ${call.direction}`;
    case "wait":
      return `Wait ${String(call.seconds)} s`;
    case "go_back":
      return "Go back";
    case "ask_user":
      return `Ask: ${visible(call.question)}`;
    case "save_report":
      return `Save the report ${quoted(call.title)}`;
    case "list_actions":
      return "Look at the saved actions and tests";
    case "list_requests":
      return "List the requests of the page";
    case "read_request":
      return `Read the request ${quoted(call.id)}`;
    case "request":
      return `Send ${call.request.method} ${visible(call.request.url)}`;
    case "run_action": {
      const values = Object.entries(call.values).map(([name, value]) => `${visible(name)}: ${shown(value)}`);
      return `Run a saved action or test${values.length === 0 ? "" : ` with ${values.join(", ")}`}`;
    }
  }
}

/** The site an action happens on; for an address to open or to send to, the site it is on. */
function siteOf({ facts }: Look): string | null {
  return originOf(facts.kind === "open_url" || facts.kind === "request" ? facts.targetUrl : facts.pageUrl);
}

function labelOf(call: Action, { inspected }: Look): string {
  if (call.name === "remember") {
    return visible(call.note);
  }
  if (inspected === null) {
    return "";
  }
  const { element, position } = inspected;
  // On one line: a page must not write lines of its own in the question.
  const name = element.name.trim() === "" ? "(no name)" : quoted(element.name.replace(/\s+/gu, " "));
  const twin = element.unique ? "" : `, at ${position}`;
  const link = element.href === null ? "" : `, leads to ${visible(element.href)}`;
  return `${name} ${visible(element.role)}${twin}${link}`.trim();
}

function isRef(value: unknown): value is RequestRef {
  return typeof value === "object" && value !== null && "ref" in value;
}

/** What a request holds besides its address, and which secrets go where the page does not send them. */
function requestLines({ request, pageUrl }: ActionFacts): string[] {
  if (request === null) {
    return [];
  }
  const { spec, unseen } = request;
  const site = originOf(spec.url) ?? "";
  const page = originOf(pageUrl) ?? "";
  const named = ({ ref, name }: RequestRef): string => `${ref} ${quoted(name)}`;
  // Headers and body: the address is told whole already.
  const fields = fieldsOf(spec).filter(({ at }) => !/^\/(?:path|query)\//u.test(at));
  return [
    ...(page === site ? [] : [`Sent from a page of ${page}, which can read the address`]),
    ...fields.map(({ label, value }) => `${visible(label)}: ${isRef(value) ? `from the page, ${named(value)}` : quoted(typeof value === "string" ? value : JSON.stringify(value))}`),
    ...unseen.map(({ at, value }) => `The page was not seen sending ${named(value)} to ${site} as ${visible(fields.find((field) => field.at === at)?.label ?? at)}`),
  ];
}

/** Whether "Always" may be offered. For a purchase the user still has to give a maximum. */
function canRemember(facts: ActionFacts, reason: AskReason): boolean {
  return ruleFor(facts, reason, reason === "purchase" ? ANY_AMOUNT : null) !== null;
}

/** What a request depends on besides the page. */
interface Circumstances {
  /** The saved approvals can be read and changed. */
  readonly rulesWork: boolean;
  /** The same action was sent before in this run, and its result is unknown. */
  readonly mayBeDone: boolean;
  /** The entry that the task runs. */
  readonly within: EntryProgress | null;
}

export function requestFor(id: string, call: Action, look: Look, reason: AskReason, { rulesWork, mayBeDone, within }: Circumstances): ApprovalRequest {
  return {
    id,
    reason,
    // In the text itself, so that no panel can leave it out.
    action: `${actionOf(call)}${mayBeDone ? " again: it may already have been done, check first" : ""}`,
    site: siteOf(look) ?? "",
    label: labelOf(call, look),
    canRemember: rulesWork && canRemember(look.facts, reason),
    total: look.facts.total,
    context: [...requestLines(look.facts), ...(within === null ? [] : contextOf(within))],
  };
}

/** The step kept with the conversation. Clipped: a page may give its elements endless names. */
export function stepFor(call: ToolCall, look: Look | null, site: string | null, status: Step["status"], note = ""): Step {
  const element = look?.inspected ?? null;
  const clip = (text: string): string => clipText(visible(text), MAX_STEP_CHARS);
  return {
    at: new Date().toISOString(),
    tool: call.name,
    site: look === null ? site : siteOf(look),
    element: element === null ? null : { role: clip(element.element.role), name: clip(element.element.name), position: clip(element.position) },
    summary: `${clip(actionOf(call))}${note === "" ? "" : ` (${clip(note)})`}`,
    status,
  };
}
