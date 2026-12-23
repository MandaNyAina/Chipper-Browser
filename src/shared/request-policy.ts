/**
 * What is decided on a request the agent wants to send from a page: whether it goes, where the
 * secrets of the page may go in it, and where a redirect may lead it. Pure.
 *
 * `agent-policy` calls {@link decideRequest}, and this file uses its words for purchases and
 * writes: nothing of either is used while the other loads.
 */

import { isAllowedTarget, namedAddress, namesPurchase } from "./agent-policy";
import type { ActionFacts, AskReason, Decision } from "./agent-types";
import { bodyNames, type Method, operationOf, type RequestRef, type RequestSpec } from "./request";
import { isOwnSite } from "./site";
import type { StreamEnd } from "./stream";

/** Names of tokens, which change by themselves and choose nothing. Narrower than those of secrets: a "key" may. */
const TOKEN_NAME = /csrf|xsrf|token|authorization|authenticity|(?:^|[^a-z])(?:auth|jwt|bearer)(?:$|[^a-z])/iu;

/**
 * Whether a request that is sent again may take the value the page then holds. In the body, only for a token: any
 * other value may be what is bought, or whom it is sent to.
 */
export function isToken(at: string, { name }: RequestRef): boolean {
  return at.startsWith("/headers/") || TOKEN_NAME.test(name);
}

export function isWrite(method: Method): boolean {
  return method !== "GET" && method !== "HEAD";
}

function ask(reason: AskReason): Decision {
  return { verdict: "ask", reason };
}

function parsed(url: string | null): URL | null {
  return url !== null && URL.canParse(url) ? new URL(url) : null;
}

/** Purchase or write, when the address says so, or the names in the body of a change, or when it holds a GraphQL mutation. */
function namedIn(spec: RequestSpec, page: URL | null, accounts: readonly string[]): "purchase" | "write" | null {
  const operation = operationOf(spec);
  const isMutation = typeof operation === "object" && operation?.type === "mutation";
  const isRead = !isWrite(spec.method);
  const named = namedAddress(new URL(spec.url), page, accounts, isRead);
  if (!isRead && named !== "purchase" && bodyNames(spec).some(([name, value]) => namesPurchase(name, value))) {
    return "purchase";
  }
  return named ?? (isMutation ? "write" : null);
}

/** Whether a request may pay, whatever else is asked about it. */
export function isPurchase({ request, pageUrl, accounts }: ActionFacts): boolean {
  return request !== null && namedIn(request.spec, parsed(pageUrl), accounts) === "purchase";
}

/** The GraphQL operation of a request, for the user. `null`: it is not GraphQL. */
export function operationText(spec: RequestSpec): string | null {
  const operation = operationOf(spec);
  if (operation === "batch") {
    return "several GraphQL operations";
  }
  if (operation === "opaque") {
    return "a GraphQL operation that cannot be told";
  }
  return operation === null ? null : `${operation.type} ${operation.name ?? "(no name)"}`;
}

/** Whether a request may change something at the site: by its method, or by what its address names. */
export function mayChange(spec: RequestSpec, pageUrl: string | null, accounts: readonly string[]): boolean {
  return isWrite(spec.method) || namedIn(spec, parsed(pageUrl), accounts) !== null;
}

/** The first rule that applies wins. */
export function decideRequest({ request, pageUrl, taintedOrigins, accounts, allowLoopback }: ActionFacts): Decision {
  const page = parsed(pageUrl);
  const target = parsed(request?.spec.url ?? null);
  if (request === null || page === null || target === null || !isAllowedTarget(page, allowLoopback) || !isAllowedTarget(target, allowLoopback)) {
    return { verdict: "deny", reason: "forbidden-target" };
  }
  // The page that sends a request can read its address: it gets what the target gets.
  const isTainted = ({ origin }: URL): boolean => taintedOrigins.some((one) => parsed(one)?.origin === origin);
  if (taintedOrigins.length > 0 && !(isTainted(page) && isTainted(target))) {
    return ask("leaves-account");
  }
  const named = namedIn(request.spec, page, accounts);
  if (named !== null || isWrite(request.spec.method)) {
    return ask(named ?? "write");
  }
  if (request.unseen.length > 0) {
    return ask("unseen-reference");
  }
  return request.wasSeen ? { verdict: "allow" } : ask("unseen-request");
}

interface ReferenceFacts {
  readonly ref: RequestRef["ref"];
  /** The origin the value is from. For a header, the one the page sent it to. */
  readonly source: string;
  readonly destination: string;
  /** The page was seen sending this value to the destination, at the same place. */
  readonly wasSeen: boolean;
  /** For an answer: the page keeps this value, or sent it as a secret. */
  readonly isKnownSecret: boolean;
}

/** Whether a value may go where a request puts it: as the page does, only once the user agreed, or not at all. */
export function referenceUse({ ref, source, destination, wasSeen, isKnownSecret }: ReferenceFacts): "seen" | "unseen" | "refused" {
  if (ref === "answer") {
    if (source !== destination) {
      return "refused";
    }
    if (!isKnownSecret) {
      return "seen"; // The site gets back what it gave.
    }
  }
  if (wasSeen) {
    return "seen";
  }
  return isOwnSite(source, destination) ? "unseen" : "refused";
}

interface HopFacts {
  /** The page that sends the request. */
  readonly pageUrl: string;
  readonly accounts: readonly string[];
  readonly isAllowed: (url: string) => boolean;
}

/** Why a request to `first` must not follow a redirect: the end of "the site redirects ...". `null`: it may. */
export function hopRefusal(first: string, hop: { readonly method: string; readonly url: string }, { pageUrl, accounts, isAllowed }: HopFacts): string | null {
  const url = parsed(hop.url);
  if (url === null || !isAllowed(hop.url)) {
    return "to an address that is not allowed";
  }
  if (url.origin !== new URL(first).origin) {
    return "to another site";
  }
  if (hop.method !== "GET" && hop.method !== "HEAD") {
    return "and would send the change again";
  }
  // The user was asked about the first address, not about this one.
  const named = namedIn({ method: hop.method, url: hop.url, headers: {}, body: null, holes: [] }, parsed(pageUrl), accounts);
  return named === null ? null : "to an address that names a change";
}

interface ChangeAnswer {
  readonly status: number;
  readonly end: StreamEnd;
  readonly isCut: boolean;
}

/**
 * What the answer to a change says of it. `"refused"`: the site says so itself. Anything but a whole answer that
 * says it was done leaves it `"uncertain"`: a server that fails, or stops half way, may have done it.
 */
export function endOfChange({ status, end, isCut }: ChangeAnswer, hasErrors: boolean): "done" | "refused" | "uncertain" {
  if (status >= 200 && status <= 299) {
    return (end === "closed" || end === "marker") && !isCut && !hasErrors ? "done" : "uncertain";
  }
  return status >= 400 && status <= 499 && status !== 408 ? "refused" : "uncertain";
}
