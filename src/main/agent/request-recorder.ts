/**
 * What the pages of one tab sent with XHR and `fetch`, and what they got, from the events of
 * DevTools. In memory only, and bounded: the oldest go first.
 *
 * It holds secrets as they are: nothing leaves it for the model but through `page-network`, which
 * masks. It also says what the page itself was seen sending, which lets the agent do as much. So
 * nothing of ours counts, nor what a page of another site sent, nor where a redirect led.
 *
 * Only the page's own session is followed, with the frames of its own site. A worker, or a frame of
 * another site, has its own.
 */

import { GRAPHQL_NAMES, type Json, placeOf, type RequestRef, type RequestSpec, under } from "../../shared/request";
import { cookieValues, isSecretName } from "../../shared/secrets";

/** Starts the fragment of the address of our own requests. It never leaves the browser. */
export const OWN_FRAGMENT = "#chipper-";

const MAX_REQUESTS = 200;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
/** Values of headers waiting to be learned by the masker. */
const MAX_SECRETS = 2000;

const FORM = "application/x-www-form-urlencoded";
/** What the browser adds by itself, besides `sec-*`: a request without them is the same one. */
const BROWSER_HEADERS: ReadonlySet<string> = new Set([
  ...["accept", "accept-encoding", "accept-language", "cache-control", "content-type", "cookie", "dnt", "origin", "pragma", "priority"],
  ...["referer", "save-data", "upgrade-insecure-requests", "user-agent"],
]);

type Headers = Readonly<Record<string, string>>;

/** One request and its answer, as they were. */
export interface Exchange {
  /** `r12`. Never used again. */
  readonly id: string;
  readonly method: string;
  /** Without fragment. */
  readonly url: string;
  /** The document that sent it. */
  readonly documentUrl: string;
  readonly status: number | null;
  readonly contentType: string | null;
  /** Of the answer, in bytes. */
  readonly size: number | null;
  /** As the page set them, with some that the browser adds. Names in lower case. */
  readonly requestHeaders: Headers;
  readonly requestBody: string | null;
  readonly responseHeaders: Headers;
  readonly responseBody: string | null;
  /** What is missing, and why. Our words only. */
  readonly notes: readonly string[];
}

export interface HeaderSecret {
  readonly value: string;
  readonly ref: RequestRef | null;
}

/** Asks DevTools for a body. */
type Ask = (method: "Network.getResponseBody" | "Network.getRequestPostData", params: { readonly requestId: string }) => Promise<unknown>;

interface Entry extends Exchange {
  status: number | null;
  contentType: string | null;
  size: number | null;
  requestBody: string | null;
  responseHeaders: Headers;
  responseBody: string | null;
  readonly notes: string[];
  readonly requestId: string;
  /** Where a redirect led: the site chose it, not the page. */
  readonly isHop: boolean;
}

interface Answer {
  readonly status: number;
  readonly headers: Headers;
  readonly mimeType?: string;
}

interface Begun {
  readonly requestId: string;
  readonly documentURL: string;
  readonly type?: string;
  readonly redirectResponse?: Answer;
  readonly request: {
    readonly url: string;
    readonly urlFragment?: string;
    readonly method: string;
    readonly headers: Headers;
    readonly postData?: string;
    readonly hasPostData?: boolean;
  };
}

function originOf(url: string): string | null {
  return /^https?:/iu.test(url) && URL.canParse(url) ? new URL(url).origin : null;
}

function lowerCase(headers: Headers): Headers {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
}

function valueOf(headers: Headers, name: string): string | null {
  return Object.hasOwn(headers, name) ? (headers[name] ?? null) : null;
}

/** The text of a body DevTools gives in base64, which it does for types it does not know. `null`: it is no text. */
function textOf(base64: string): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(base64, "base64"));
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** What must be the same for two requests to be the same one: the values of its parameters may differ, but for those that choose a GraphQL operation. */
function shapeOf(method: string, url: string): string {
  const { origin, pathname, searchParams } = new URL(url);
  const query = [...searchParams].map(([name, value]) => JSON.stringify(GRAPHQL_NAMES.has(name.toLowerCase()) ? [name, value] : [name]));
  return JSON.stringify([method, origin, pathname, query.sort()]);
}

function hasHeaders(sent: Headers, wanted: Headers): boolean {
  const isAdded = (name: string): boolean => BROWSER_HEADERS.has(name) || name.startsWith("sec-");
  return Object.keys(wanted).every((name) => Object.hasOwn(sent, name)) && Object.keys(sent).every((name) => isAdded(name) || Object.hasOwn(wanted, name));
}

export class RequestRecorder {
  /** Oldest first. */
  private entries: Entry[] = [];
  /** Those whose answer is still to come, by the id of DevTools. */
  private readonly open = new Map<string, Entry>();
  private readonly asking = new Set<Promise<void>>();
  private readonly secrets = new Map<string, RequestRef | null>();
  private isHeld = false;
  private nextId = 1;

  constructor(
    private readonly ask: Ask,
    /** The address of the page the tab shows. */
    private readonly pageUrl: () => string,
  ) {}

  /** While the user has the tab nothing is recorded: neither what begins then, nor the answers that come. */
  hold(on: boolean): void {
    this.isHeld = on;
    if (on) {
      for (const entry of this.open.values()) {
        entry.notes.push("the answer came while the user was using the tab: it was not recorded");
      }
      this.open.clear();
    }
  }

  onEvent(method: string, params: unknown, sessionId: string): void {
    if (sessionId !== "" || this.isHeld) {
      return;
    }
    switch (method) {
      case "Network.requestWillBeSent":
        this.begin(params as Begun);
        break;
      case "Network.requestWillBeSentExtraInfo":
      case "Network.responseReceivedExtraInfo":
        this.learn((params as { headers: Headers }).headers, false);
        break;
      case "Network.responseReceived": {
        const { requestId, response } = params as { requestId: string; response: Answer };
        const entry = this.open.get(requestId);
        if (entry !== undefined) {
          this.answered(entry, response);
        }
        break;
      }
      case "Network.loadingFinished": {
        const { requestId, encodedDataLength } = params as { requestId: string; encodedDataLength: number };
        const entry = this.open.get(requestId);
        if (entry !== undefined) {
          this.open.delete(requestId);
          entry.size = Math.max(0, Math.round(encodedDataLength));
          this.askAnswer(entry);
        }
        break;
      }
      case "Network.loadingFailed": {
        const { requestId } = params as { requestId: string };
        this.open.get(requestId)?.notes.push("the request failed");
        this.open.delete(requestId);
        break;
      }
    }
  }

  /** Settles once the bodies asked for so far are there. */
  async settled(): Promise<void> {
    await Promise.all(this.asking);
  }

  /** What is kept now, oldest first. Later events do not change it. */
  exchanges(): readonly Exchange[] {
    return this.entries.map((entry) => {
      const { id, method, url, documentUrl, status, contentType, size, requestHeaders, requestBody, responseHeaders, responseBody } = entry;
      const notes = this.open.get(entry.requestId) === entry ? [...entry.notes, "the answer has not ended"] : [...entry.notes];
      return { id, method, url, documentUrl, status, contentType, size, requestHeaders, requestBody, responseHeaders, responseBody, notes };
    });
  }

  /** The secrets in the headers seen since the last call. */
  takeSecrets(): readonly HeaderSecret[] {
    const taken = [...this.secrets].map(([value, ref]) => ({ value, ref }));
    this.secrets.clear();
    return taken;
  }

  clear(): void {
    this.entries = [];
    this.open.clear();
  }

  /**
   * Whether the page was seen sending this request: same method, origin, path, names of parameters
   * and names of headers.
   */
  hasSent(request: RequestSpec): boolean {
    const shape = shapeOf(request.method, request.url);
    return this.sentByPage().some(({ method, url, requestHeaders }) => shapeOf(method, url) === shape && hasHeaders(requestHeaders, request.headers));
  }

  /** The last value the page gave to a header at an origin. */
  lastHeader(origin: string, name: string): string | null {
    const wanted = name.toLowerCase();
    const last = this.sentByPage().findLast(({ url, requestHeaders }) => originOf(url) === origin && Object.hasOwn(requestHeaders, wanted));
    return last === undefined ? null : valueOf(last.requestHeaders, wanted);
  }

  /**
   * Whether the page was seen sending a value to an origin at this very place: `/headers/<name>`, or
   * `/body/…`, a pointer into a JSON body. For a form it is `/body/<name>`, with the name of the
   * field and not its index: the page may send its fields in another order.
   */
  hasSentValue(value: string, origin: string, at: string): boolean {
    const place = placeOf(at);
    if (place === null || (place.in !== "headers" && place.in !== "body")) {
      return false;
    }
    return this.sentByPage().some((entry) => {
      if (originOf(entry.url) !== origin) {
        return false;
      }
      return place.in === "headers" ? valueOf(entry.requestHeaders, place.name) === value : holdsAt(entry, place.keys, value);
    });
  }

  /** What a page of the site now shown sent itself. Another site may have sent anything here, to have the agent do it. */
  private sentByPage(): Entry[] {
    const origin = originOf(this.pageUrl());
    return origin === null ? [] : this.entries.filter((entry) => !entry.isHop && originOf(entry.documentUrl) === origin);
  }

  private begin({ requestId, documentURL, type, request, redirectResponse }: Begun): void {
    const before = this.open.get(requestId);
    this.open.delete(requestId);
    if (redirectResponse !== undefined) {
      if (before === undefined) {
        return; // Ours, begun while the user had the tab, or forgotten since.
      }
      this.answered(before, redirectResponse);
    }
    if (request.urlFragment?.startsWith(OWN_FRAGMENT) === true) {
      return;
    }
    this.learn(request.headers, true);
    // A document without an address of its own could not be told from the account it may show.
    if ((type !== "XHR" && type !== "Fetch") || originOf(request.url) === null || originOf(documentURL) === null) {
      return;
    }
    const entry: Entry = {
      id: `r${String(this.nextId++)}`,
      method: request.method,
      url: request.url,
      documentUrl: documentURL,
      status: null,
      contentType: null,
      size: null,
      requestHeaders: lowerCase(request.headers),
      requestBody: null,
      responseHeaders: {},
      responseBody: null,
      notes: [],
      requestId,
      isHop: redirectResponse !== undefined,
    };
    this.entries.push(entry);
    this.open.set(requestId, entry);
    if (request.postData !== undefined) {
      entry.requestBody = this.fitting(entry, request.postData, "request");
    } else if (request.hasPostData === true) {
      // The event leaves out a large body, a blob and a form with a file.
      this.askFor(entry, "request", async () => {
        const { postData } = (await this.ask("Network.getRequestPostData", { requestId })) as { postData: string };
        entry.requestBody = this.fitting(entry, postData, "request");
      });
    }
    this.evict();
  }

  private answered(entry: Entry, { status, headers, mimeType }: Answer): void {
    this.learn(headers, false);
    entry.status = status;
    entry.responseHeaders = lowerCase(headers);
    entry.contentType = valueOf(entry.responseHeaders, "content-type") ?? mimeType ?? null;
    this.evict();
  }

  /** At once: the browser forgets the answer when the page goes. */
  private askAnswer(entry: Entry): void {
    this.askFor(entry, "response", async () => {
      const { body, base64Encoded } = (await this.ask("Network.getResponseBody", { requestId: entry.requestId })) as { body: string; base64Encoded: boolean };
      entry.size = Buffer.byteLength(body, base64Encoded ? "base64" : "utf8");
      const text = base64Encoded ? textOf(body) : body;
      if (text === null) {
        entry.notes.push("the response body is not text");
      } else {
        entry.responseBody = this.fitting(entry, text, "response");
      }
    });
  }

  private askFor(entry: Entry, what: "request" | "response", work: () => Promise<void>): void {
    const asked: Promise<void> = work()
      .catch(() => {
        entry.notes.push(`the ${what} body is not available`);
      })
      .finally(() => {
        this.asking.delete(asked);
        this.evict();
      });
    this.asking.add(asked);
  }

  private fitting(entry: Entry, body: string, what: "request" | "response"): string | null {
    if (Buffer.byteLength(body) <= MAX_BODY_BYTES) {
      return body;
    }
    entry.notes.push(`the ${what} body is over 512 KiB: it was not kept`);
    return null;
  }

  private evict(): void {
    let total = this.entries.reduce((sum, entry) => sum + bytesOf(entry), 0);
    while (this.entries.length > MAX_REQUESTS || total > MAX_TOTAL_BYTES) {
      const oldest = this.entries.shift();
      if (oldest === undefined) {
        return;
      }
      total -= bytesOf(oldest);
      if (this.open.get(oldest.requestId) === oldest) {
        this.open.delete(oldest.requestId);
      }
    }
  }

  /** `isSent`: these are the headers the page set, which a request can take again by name. */
  private learn(headers: Headers, isSent: boolean): void {
    for (const [key, value] of Object.entries(headers)) {
      const name = key.toLowerCase();
      if (name === "cookie" || name === "set-cookie") {
        for (const cookie of cookieValues(name, value)) {
          this.keepSecret(cookie, null);
        }
      } else if (isSecretName(name)) {
        this.keepSecret(value, isSent && !/^(?:sec|proxy)-/u.test(name) ? { ref: "header", name } : null);
      }
    }
  }

  private keepSecret(value: string, ref: RequestRef | null): void {
    this.secrets.set(value, this.secrets.get(value) ?? ref);
    const [oldest] = this.secrets.keys();
    if (this.secrets.size > MAX_SECRETS && oldest !== undefined) {
      this.secrets.delete(oldest);
    }
  }
}

function bytesOf({ url, documentUrl, requestHeaders, requestBody, responseHeaders, responseBody }: Entry): number {
  const headers = [requestHeaders, responseHeaders].flatMap((one) => Object.entries(one).flat());
  return [url, documentUrl, ...headers, requestBody ?? "", responseBody ?? ""].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
}

function holdsAt({ requestHeaders, requestBody }: Entry, keys: readonly string[], value: string): boolean {
  if (requestBody === null) {
    return false;
  }
  if (keys.length === 0) {
    return requestBody === value;
  }
  const [name = ""] = keys;
  if (valueOf(requestHeaders, "content-type")?.split(";", 1)[0]?.trim().toLowerCase() === FORM) {
    return keys.length === 1 && new URLSearchParams(requestBody).getAll(name).includes(value);
  }
  try {
    return under(JSON.parse(requestBody) as Json, keys) === value;
  } catch {
    return false; // Not JSON: it has no such place.
  }
}
