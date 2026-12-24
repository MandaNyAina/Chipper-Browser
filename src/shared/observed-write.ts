/**
 * The write a click sent, as a `request` step: built from what was recorded, never by sending it
 * again. It goes into a file that will be replayed in the user's accounts, so it is made only when a
 * replay would send the same: a secret becomes a reference to where the page keeps it, and on any
 * doubt the click stays a click, with a reason for the user. Pure. A reason never quotes the request.
 */

import { mayChange } from "./request-policy";
import { answerTypeOf, hasGraphqlErrors, type Json, operationOf, parseRequest, type RequestRef, type RequestSpec } from "./request";
import type { RequestStep } from "./library";
import { hideNamed, isSecretName } from "./secrets";
import { isOwnSite } from "./site";

/** A request the page sent after a click, and its answer. */
export interface Observed {
  readonly method: string;
  readonly url: string;
  readonly documentUrl: string;
  readonly status: number | null;
  readonly contentType: string | null;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly requestBody: string | null;
  readonly responseBody: string | null;
}

/** What is known of the secrets of the page. */
export interface Secrets {
  /** For a value that is a secret: how a request can name it, or `null`. `undefined`: it is none. */
  refOf(value: string): RequestRef | null | undefined;
  /** Whether a text holds one, or what looks like one. */
  holds(text: string): boolean;
}

export type Write = { readonly request: RequestStep } | { readonly reason: string };

interface Context {
  readonly secrets: Secrets;
  /** When the click was, in ms since the epoch. */
  readonly at: number;
  /** A form that loads a page was sent: it is not among the requests. */
  readonly loadedForm: boolean;
}

/** Headers the browser adds by itself: a replay gets them from the browser too. */
const OF_THE_BROWSER = new Set([
  ...["accept-encoding", "accept-language", "cache-control", "content-length", "cookie", "dnt", "origin", "pragma", "priority"],
  ...["referer", "save-data", "upgrade-insecure-requests", "user-agent"],
]);
const FORM = "application/x-www-form-urlencoded";
/** A value under such a name is made anew for each request: the old one would be refused, or worse, ignored. */
const ONE_TIME_NAME = /idempoten|nonce|captcha|signature|request[-_]?id|transaction[-_]?id|client[-_]?mutation|timestamp|^(?:ts|sig|_)$/iu;
/** Within this of the click, a number of the size of a date is the time it was made. */
const NEAR_MS = 10 * 60_000;

class Unfaithful extends Error {}

const SEVERAL = "it sent several requests that change something";
const UNCONFIRMED = "the site had not confirmed the change";
const NO_BODY = "the body was not kept (too large, or a file)";
const PARTS = "it sent a file or a form in parts";
const OTHER_BODY = "what it sent is neither JSON nor a form";
const OTHER_SITE = "it sends to another site than the one of the page";
const LONG_NUMBER = "it sends a number too long to be written back as it was";
const SECRET = "it sends a secret that cannot be taken again from the page";
const IN_ADDRESS = "its address holds a secret or a one-time value";
const ONE_TIME = "it sends a value made for that one time";
const UNSENDABLE = "it cannot be written as a request that would be sent as it was";
const LOADS_A_PAGE = "it sent a form that loads a new page";

function essence(headers: Observed["requestHeaders"]): string {
  return (headers["content-type"] ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

function changes({ method, url, requestHeaders, requestBody }: Observed): boolean {
  const bare: RequestSpec = {
    method: method as RequestSpec["method"],
    url,
    headers: {},
    body: requestBody === null ? null : { type: "text", contentType: essence(requestHeaders) || "application/json", text: requestBody },
    holes: [],
  };
  if (!URL.canParse(url)) {
    return true;
  }
  const operation = operationOf(bare);
  // A query of GraphQL is a POST that only reads.
  return typeof operation === "object" && operation?.type === "query" ? false : mayChange(bare, url, []);
}

function isTimeOf(at: number, value: unknown): boolean {
  const text = typeof value === "number" || typeof value === "string" ? String(value) : "";
  if (!/^\d{10}(?:\d{3})?(?:\.\d+)?$/u.test(text)) {
    return false;
  }
  const ms = text.split(".", 1)[0]?.length === 10 ? Number(text) * 1000 : Number(text);
  return Math.abs(ms - at) < NEAR_MS;
}

/** Whether a value is itself a JSON or a form that holds something under the name of a secret. */
function holdsNamed(value: string): boolean {
  let found = false;
  hideNamed(value, value, () => {
    found = true;
  });
  return found;
}

/** Turns each value into what a step holds: itself, or `""` with a hole. */
class Values {
  readonly holes: { at: string; value: RequestRef }[] = [];

  constructor(private readonly context: Context) {}

  /** `names`: those the value is under. */
  take(at: string, names: readonly string[], value: string): string {
    const { secrets } = this.context;
    this.refuseOneTime(names, value);
    const ref = value === "" ? undefined : secrets.refOf(value);
    if (ref !== undefined && ref !== null) {
      this.holes.push({ at, value: ref });
      return "";
    }
    if (ref === null || (value !== "" && (names.some(isSecretName) || secrets.holds(value) || holdsNamed(value)))) {
      throw new Unfaithful(SECRET);
    }
    return value;
  }

  refuseOneTime(names: readonly string[], value: unknown): void {
    if (names.some((name) => ONE_TIME_NAME.test(name)) || isTimeOf(this.context.at, value)) {
      throw new Unfaithful(ONE_TIME);
    }
  }

  json(json: Json, at: string, names: readonly string[]): Json {
    if (typeof json === "string") {
      return this.take(at, names, json);
    }
    if (typeof json !== "object" || json === null) {
      this.refuseOneTime(names, json);
      if (typeof json === "number" && names.some(isSecretName) && !/tokens$/iu.test(names.at(-1) ?? "")) {
        throw new Unfaithful(SECRET);
      }
      return json;
    }
    const inside = (key: string, child: Json): Json => {
      const step = `${at}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
      return this.json(child, step, Array.isArray(json) ? names : [...names, key]);
    };
    return Array.isArray(json)
      ? (json as readonly Json[]).map((child, index) => inside(String(index), child))
      : Object.fromEntries(Object.entries(json as Readonly<Record<string, Json>>).map(([key, child]) => [key, inside(key, child)]));
  }
}

function headersOf(sent: Observed["requestHeaders"], values: Values): Record<string, string> {
  return Object.fromEntries(
    Object.entries(sent).flatMap(([key, value]) => {
      const name = key.toLowerCase();
      if (OF_THE_BROWSER.has(name) || name.startsWith("sec-") || (name === "accept" && value === "*/*")) {
        return [];
      }
      // The browser writes the type of a form by itself.
      if (name === "content-type") {
        return essence({ [name]: value }) === FORM ? [] : [[name, value]];
      }
      const taken = values.take(`/headers/${name}`, [name], value);
      if (name === "authorization" && taken !== "") {
        throw new Unfaithful(SECRET);
      }
      return [[name, taken]];
    }),
  );
}

function bodyOf({ requestBody, requestHeaders }: Observed, values: Values): RequestSpec["body"] {
  const type = essence(requestHeaders);
  if (requestBody === null) {
    // Without a type, the request had no body at all.
    if (type !== "") {
      throw new Unfaithful(NO_BODY);
    }
    return null;
  }
  if (type.startsWith("multipart/")) {
    throw new Unfaithful(PARTS);
  }
  if (type === FORM) {
    const fields = [...new URLSearchParams(requestBody)];
    if (fields.some((field) => field.some((text) => text.includes("\ufffd")))) {
      throw new Unfaithful(OTHER_BODY);
    }
    return { type: "form", fields: fields.map(([name, value], index) => [name, values.take(`/body/${String(index)}`, [name], value)] as const) };
  }
  let json: Json;
  try {
    json = JSON.parse(requestBody) as Json;
  } catch {
    throw new Unfaithful(OTHER_BODY);
  }
  if (/\d[\d.]{15,}/u.test(requestBody.replace(/"(?:[^"\\]|\\.)*"/gu, '""'))) {
    throw new Unfaithful(LONG_NUMBER);
  }
  return { type: "json", value: values.json(json, "/body", []) };
}

function stepOf(sent: Observed, context: Context): RequestStep {
  const url = new URL(sent.url);
  if (!isOwnSite(new URL(sent.documentUrl).origin, url.origin)) {
    throw new Unfaithful(OTHER_SITE);
  }
  if (context.secrets.holds(url.href) || context.secrets.holds(url.pathname)) {
    throw new Unfaithful(IN_ADDRESS);
  }
  const values = new Values(context);
  for (const [name, value] of url.searchParams) {
    values.refuseOneTime([name], value);
  }
  const headers = headersOf(sent.requestHeaders, values);
  const body = bodyOf(sent, values);
  let request: RequestSpec;
  try {
    request = parseRequest({ method: sent.method, url: url.href, headers, body, holes: values.holes });
  } catch {
    throw new Unfaithful(UNSENDABLE);
  }
  const { status, responseBody, contentType } = sent;
  let answer: unknown;
  try {
    answer = responseBody === null ? undefined : (JSON.parse(responseBody) as unknown);
  } catch {
    answer = undefined;
  }
  const isUnread = responseBody === null && operationOf(request) !== null;
  if (status === null || status < 200 || status > 299 || isUnread || hasGraphqlErrors(request, answer as Json | undefined)) {
    throw new Unfaithful(UNCONFIRMED);
  }
  const type = contentType ?? "";
  return {
    do: "request",
    request,
    answer: responseBody === null ? (/json/iu.test(type) ? "json" : /html/iu.test(type) ? "html" : "text") : answerTypeOf(type, responseBody),
    extract: [],
  };
}

/** `sent`: what the page sent after a click. `null`: nothing that changes something. */
export function writeOf(sent: readonly Observed[], context: Context): Write | null {
  if (context.loadedForm) {
    return { reason: LOADS_A_PAGE };
  }
  const [one, ...others] = sent.filter(changes);
  if (one === undefined) {
    return null;
  }
  if (others.length > 0) {
    return { reason: SEVERAL };
  }
  try {
    return { request: stepOf(one, context) };
  } catch (error) {
    return { reason: error instanceof Unfaithful ? error.message : UNSENDABLE };
  }
}
