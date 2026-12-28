/**
 * What the policy decides on and what the user is shown, from one look at the page. Pure.
 *
 * Labels and addresses are chosen by the page, and texts by a model that read it: they are shown
 * whole, with what cannot be seen made visible.
 */

import { decide } from "../../shared/agent-policy";
import type { ToolCall } from "../../shared/agent-protocol";
import type { ActionFacts, ActionKind, Amount, AskReason, Step } from "../../shared/agent-types";
import { coverLines, needsMaximum, ruleFor } from "../../shared/approval-rule";
import type { Entry } from "../../shared/library";
import { bodyType, fieldsOf, labelOf as fieldName, type RequestField, type RequestRef, variableFields } from "../../shared/request";
import { operationText } from "../../shared/request-policy";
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
  /** The user said yes to this very action, just now. */
  readonly wasApproved?: true;
}

/** What the panel shows to ask the user. */
export interface ApprovalRequest {
  readonly id: string;
  /** `external-`: of a program connected over MCP, about what it gets or saves. */
  readonly reason: AskReason | "external-read" | "external-save";
  readonly action: string;
  readonly site: string;
  readonly label: string;
  /** "Always" can be answered. */
  readonly canRemember: boolean;
  /** It then needs the most that may be paid. */
  readonly needsMaximum: boolean;
  /** What it would cover. */
  readonly covers: readonly string[];
  readonly total: Amount | null;
  /** What the user should know of a request, and what the action is part of when a task runs an entry. A line each. */
  readonly context: readonly string[];
  /** All that a request holds. `null` for any other action. */
  readonly request: RequestCard | null;
}

export interface RequestCard {
  readonly method: string;
  readonly address: string;
  /** The GraphQL operation it runs. */
  readonly operation: string | null;
  /** Its headers and its body. A text is between quotes, so that it cannot pass for a reference. */
  readonly fields: readonly {
    readonly at: string;
    readonly label: string;
    readonly value: string;
    readonly isRef: boolean;
    /** "Always" may leave its value free. Those of the address are only listed for that. */
    readonly canVary: boolean;
    readonly isInAddress: boolean;
  }[];
}

/** An entry that a task runs, as far as it is. The user only sees the action they are asked about. */
export interface EntryProgress {
  readonly entry: Pick<Entry, "name" | "kind" | "steps">;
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

/** Whether two looks saw the same thing. The position on the page may differ, and the token does. */
export function isSameLook(a: Look, b: Look): boolean {
  const seen = ({ facts }: Look): string => {
    const { kind, pageUrl, targetUrl, element, place, key, total, totalUnknown, request } = facts;
    // Not the key of a place: the text of a page or a dialog may change all the time.
    const spot = typeof place === "string" ? place : [place.kind, place.look];
    return JSON.stringify([kind, pageUrl, targetUrl, element, spot, key, total, totalUnknown, request?.fingerprint, request?.unseen, request?.pageValues]);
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

/** The name of a field on one line: it must not write others on the card, nor in the settings. */
export function shownName(text: string): string {
  const name = visible(text).replace(/[\n\t]/gu, "\ufffd");
  return name.trim() === "" ? "(no name)" : name;
}

function fieldText(value: RequestField["value"]): string {
  if (isRef(value)) {
    return visible(`${value.ref === "answer" ? "from an earlier answer:" : `from the page: ${value.ref}`} ${value.name}`);
  }
  return typeof value === "string" ? quoted(value) : JSON.stringify(value);
}

function requestCard({ request }: ActionFacts): RequestCard | null {
  if (request === null) {
    return null;
  }
  const { spec } = request;
  const variable = new Set(variableFields(spec).map(({ at }) => at));
  const isInAddress = ({ at }: RequestField): boolean => /^\/(?:path|query)\//u.test(at);
  // The address is told whole already.
  const all = fieldsOf(spec).filter((field) => !isInAddress(field) || variable.has(field.at));
  // Sent too, though nobody wrote it.
  const type: RequestField[] = spec.body === null || "content-type" in spec.headers ? [] : [{ at: "/headers/content-type", label: "content-type", value: bodyType(spec.body) }];
  const isHeader = ({ at }: RequestField): boolean => at.startsWith("/headers/");
  const fields = [...all.filter(isHeader), ...type, ...all.filter((field) => !isHeader(field))];
  return {
    method: spec.method,
    address: visible(spec.url),
    operation: operationText(spec),
    fields: fields.map((field) => ({ at: field.at, label: shownName(fieldName(field, spec)), value: fieldText(field.value), isRef: isRef(field.value), canVary: variable.has(field.at), isInAddress: isInAddress(field) })),
  };
}

/** From where a request is sent, when that matters, and which secrets go where the page does not send them. */
function requestLines({ request, pageUrl }: ActionFacts): string[] {
  if (request === null) {
    return [];
  }
  const { spec, unseen } = request;
  const site = originOf(spec.url) ?? "";
  const page = originOf(pageUrl) ?? "";
  const named = ({ ref, name }: RequestRef): string => `${ref} ${quoted(name)}`;
  const fields = fieldsOf(spec);
  return [
    ...(page === site ? [] : [`Sent from a page of ${page}, which can read the address`]),
    ...unseen.map(({ at, value }) => `The page was not seen sending ${named(value)} to ${site} as ${visible(fields.find((field) => field.at === at)?.label ?? at)}`),
  ];
}

/** Whether "Always" may be offered: for any action, unless nothing tells its element from others. */
function canRemember(facts: ActionFacts, reason: AskReason): boolean {
  return ruleFor(facts, reason, ANY_AMOUNT) !== null;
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
    needsMaximum: needsMaximum(look.facts, reason),
    covers: coverLines(look.facts, reason).map(visible),
    total: look.facts.total,
    context: [...requestLines(look.facts), ...(within === null ? [] : contextOf(within))],
    request: requestCard(look.facts),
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
