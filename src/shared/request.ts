/**
 * A request the agent wants to send: one shape for its tool, the library file, the approval card
 * and the "Always" rule. Plain JSON, plus a list of holes: places, as JSON Pointers, that take a
 * reference to a secret of the page or a parameter. So a body key named `ref` is only data.
 *
 * It comes from a model that read hostile pages, or from a copied file: it is parsed field by field
 * into a fresh copy, and anything unknown is refused. Errors never repeat the data they refuse.
 * Which sites may be reached is not decided here.
 */

import { createHash } from "node:crypto";
import { isParamName } from "./library";
import { decoded } from "./trace";

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
type JsonObject = Readonly<Record<string, Json>>;

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Method = (typeof METHODS)[number];

export function isMethod(value: unknown): value is Method {
  return (METHODS as readonly unknown[]).includes(value);
}

const REFS = ["cookie", "meta", "local", "session", "header", "answer"] as const;
export interface RequestRef {
  readonly ref: (typeof REFS)[number];
  readonly name: string;
}

const PARAM_TYPES = ["string", "number", "boolean"] as const;
type ParamType = (typeof PARAM_TYPES)[number];

/**
 * `at` is `/query/<index>`, `/path/<index>` (one whole segment), `/headers/<name>` or `/body/…`: a
 * key or an index of a JSON body, the index of a form field. `/body` alone is the whole body.
 */
export type Hole =
  | { readonly at: string; readonly value: RequestRef }
  | { readonly at: string; readonly param: string; readonly type: ParamType };

export type RequestBody =
  | null
  | { readonly type: "json"; readonly value: Json }
  | { readonly type: "form"; readonly fields: readonly (readonly [string, string])[] }
  | { readonly type: "text"; readonly contentType: string; readonly text: string };

export interface RequestSpec {
  readonly method: Method;
  /** As a browser writes it, without fragment. */
  readonly url: string;
  /** Names in lower case. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: RequestBody;
  readonly holes: readonly Hole[];
}

/** A request that was refused. `message` is shown to the model and the user, and never quotes the data. */
export class RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestError";
  }
}

export const MAX_URL_BYTES = 8 * 1024;
export const MAX_HEADERS = 50;
export const MAX_HEADERS_BYTES = 16 * 1024;
/** A tool call holds 64 KiB. The card shows all of a body, so a larger one is refused. */
export const MAX_BODY_BYTES = 48 * 1024;
export const MAX_HOLES = 50;
export const MAX_DEPTH = 20;
const MAX_REF_NAME_CHARS = 200;

const FORM = "application/x-www-form-urlencoded";
const TOKEN = /^[!#$%&'*+.^_`|~\w-]+$/u;
/** What `fetch` takes in a header, less the controls. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/u;
/** Without a comma: browsers and servers do not take the same one of two types. */
const MEDIA_TYPE = /^[!#$&^_.+\w-]+\/[!#$&^_.+\w-]+(?:[ \t]*;[\t\x20-\x2b\x2d-\x7e]*)?$/u;

const METHOD_OVERRIDES = ["x-http-method-override", "x-http-method", "x-method-override"];
/**
 * Headers that are the browser's to set, or that change the method or the address the user approves. `fetch` drops
 * most of them without a word: the card would then show what is not sent.
 */
const FORBIDDEN_HEADERS = new Set([
  ...METHOD_OVERRIDES,
  ...["x-original-url", "x-rewrite-url", "x-forwarded-host"],
  ...["cookie", "cookie2", "set-cookie", "set-cookie2", "host", "origin", "referer", "content-length", "connection"],
  ...["accept-charset", "accept-encoding", "access-control-request-headers", "access-control-request-method"],
  ...["access-control-request-private-network", "date", "dnt", "expect", "keep-alive", "te", "trailer"],
  ...["transfer-encoding", "upgrade", "via"],
]);

function isForbiddenHeader(name: string): boolean {
  // Many servers read `x_a` and `x-a` as one name.
  const plain = name.replaceAll("_", "-");
  return FORBIDDEN_HEADERS.has(plain) || /^(?:sec|proxy)-/u.test(plain) || name === "__proto__";
}

/** Whether a parameter of the address, or a field of the body, changes the method. PHP reads `.` and a space as `_`, and `a[b]` as `a`. */
function isMethodOverride(name: string): boolean {
  const plain = name.trim().toLowerCase().split("[", 1)[0] ?? "";
  return plain.replace(/[. ]/gu, "_") === "_method" || METHOD_OVERRIDES.includes(plain.replaceAll("_", "-"));
}

type Fields = Readonly<Record<string, unknown>>;

function isRecord(raw: unknown): raw is Fields {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/** An object with no other keys than `keys`. A missing one is refused by the field's own check. */
function fields(raw: unknown, keys: readonly string[]): Fields {
  if (!isRecord(raw) || Object.keys(raw).some((key) => !keys.includes(key))) {
    throw new RequestError("A part of the request is missing, unknown or misplaced.");
  }
  return raw;
}

function oneOf<T extends string>(raw: unknown, allowed: readonly T[], what: string): T {
  const found = allowed.find((item) => item === raw);
  if (found === undefined) {
    throw new RequestError(`The ${what} must be one of ${allowed.join(", ")}.`);
  }
  return found;
}

function text(raw: unknown): string {
  // Half a character is sent as another one than what was approved.
  if (typeof raw !== "string" || /\p{Cs}/u.test(raw)) {
    throw new RequestError("A value of the request is not valid text.");
  }
  return raw;
}

/** Null and `""` are what a hole covers. */
function isBlank(value: Json | undefined): boolean {
  return value === null || value === "";
}

// --- Address ---

function address(raw: unknown): string {
  const value = text(raw);
  if (value.length > MAX_URL_BYTES || !URL.canParse(value)) {
    throw new RequestError("The address is not valid, or longer than 8 KiB.");
  }
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new RequestError("The address must start with https://.");
  }
  if (url.username !== "" || url.password !== "") {
    throw new RequestError("The address must not hold a user name or a password.");
  }
  if (url.href.includes("#")) {
    throw new RequestError("The address must not have a fragment (#).");
  }
  if (url.href.length > MAX_URL_BYTES) {
    throw new RequestError("The address is longer than 8 KiB.");
  }
  // Some servers cut at `;` too.
  if (url.search.slice(1).split(/[&;]/u).some((part) => isMethodOverride(decoded(queryName(part).replaceAll("+", " "))))) {
    throw new RequestError("The address must not change the method.");
  }
  return url.href;
}

function pathOf(url: string): string[] {
  return new URL(url).pathname.slice(1).split("/");
}

/** The parameters of an address as they are written, each at the index `URLSearchParams` gives it. */
function queryOf(url: string): string[] {
  return new URL(url).search.slice(1).split("&").filter((part) => part !== "");
}

function queryName(part: string): string {
  return part.split("=", 1)[0] ?? "";
}

/** `url` with one parameter's value replaced. The rest is left as it is written. */
function withQuery(url: string, index: number, value: string): string {
  const result = new URL(url);
  let count = -1;
  const parts = result.search.slice(1).split("&").map((part) => {
    count += part === "" ? 0 : 1;
    return part !== "" && count === index ? `${queryName(part)}=${encodeURIComponent(value)}` : part;
  });
  result.search = `?${parts.join("&")}`;
  return result.href;
}

/** Whether a value goes up in a path once decoded, as many times as a chain of servers may. */
function climbs(value: string): boolean {
  let text = value;
  for (let level = 0; level < 5; level++) {
    // `..;x` is `..` to some servers.
    if (/(?:^|[/\\])\.{1,2}(?:$|[/\\;])/u.test(text)) {
      return true;
    }
    const next = decoded(text);
    if (next === text) {
      return false;
    }
    text = next;
  }
  return true;
}

function withSegment(url: string, index: number, value: string): string {
  // Empty, `DELETE /orders/7` would be `DELETE /orders/`. Dots climb, on servers that decode `%2F` too.
  if (value === "" || climbs(value)) {
    throw new RequestError("A value cannot be a part of the path.");
  }
  const result = new URL(url);
  result.pathname = `/${pathOf(url).with(index, encodeURIComponent(value)).join("/")}`;
  return result.href;
}

// --- Headers ---

function essence(contentType: string): string {
  return (contentType.split(";", 1)[0] ?? "").trim().toLowerCase();
}

function headerValue(raw: unknown): string {
  const value = text(raw);
  // `fetch` would drop the spaces around it: what is sent would not be what was approved.
  if (!HEADER_VALUE.test(value) || /^[\t ]|[\t ]$/u.test(value)) {
    throw new RequestError("A header has a value that cannot be sent.");
  }
  return value;
}

function headersOf(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) {
    throw new RequestError("The headers must be an object.");
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_HEADERS) {
    throw new RequestError("There are more than 50 headers.");
  }
  const parsed = entries.map(([key, value]) => {
    const name = key.toLowerCase();
    if (!TOKEN.test(name)) {
      throw new RequestError("A header has a name that is not valid.");
    }
    if (isForbiddenHeader(name)) {
      throw new RequestError("A header is one that only the browser sets, or that changes the method or the address.");
    }
    return [name, headerValue(value)] as const;
  });
  if (new Set(parsed.map(([name]) => name)).size < parsed.length) {
    throw new RequestError("A header is there twice.");
  }
  if (parsed.reduce((total, [name, value]) => total + name.length + value.length, 0) > MAX_HEADERS_BYTES) {
    throw new RequestError("The headers are longer than 16 KiB.");
  }
  return Object.fromEntries(parsed);
}

// --- Body ---

function jsonOf(raw: unknown, depth = 0): Json {
  if (typeof raw === "string") {
    return text(raw);
  }
  if (raw === null || typeof raw === "boolean" || (typeof raw === "number" && Number.isFinite(raw))) {
    return raw;
  }
  if (typeof raw !== "object") {
    throw new RequestError("The body is not valid JSON.");
  }
  if (depth >= MAX_DEPTH) {
    throw new RequestError("The body is nested more than 20 levels deep.");
  }
  if (Array.isArray(raw)) {
    return Array.from(raw as readonly unknown[], (item) => jsonOf(item, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => {
      if (key === "__proto__") {
        throw new RequestError("The body has a key that is not supported.");
      }
      return [text(key), jsonOf(value, depth + 1)];
    }),
  );
}

function bodyText(body: RequestBody): string {
  switch (body?.type) {
    case undefined:
      return "";
    case "json":
      return JSON.stringify(body.value);
    case "form":
      return new URLSearchParams(body.fields.map(([name, value]) => [name, value])).toString();
    case "text":
      return body.text;
  }
}

function formField(raw: unknown): readonly [string, string] {
  if (!Array.isArray(raw) || raw.length !== 2) {
    throw new RequestError("A form field must be a name and a value.");
  }
  return [text(raw[0]), text(raw[1])];
}

function contentTypeOf(raw: unknown): string {
  const value = text(raw);
  if (value.length > 200 || !MEDIA_TYPE.test(value)) {
    throw new RequestError("The type of the body is not valid.");
  }
  return value;
}

function bodyOf(raw: unknown): RequestBody {
  if (raw === null) {
    return null;
  }
  const type = oneOf(isRecord(raw) ? raw.type : undefined, ["json", "form", "text"], "body type");
  let body: RequestBody;
  if (type === "json") {
    body = { type, value: jsonOf(fields(raw, ["type", "value"]).value) };
  } else if (type === "form") {
    const { fields: list } = fields(raw, ["type", "fields"]);
    if (!Array.isArray(list)) {
      throw new RequestError("The fields of a form must be a list.");
    }
    body = { type, fields: Array.from(list as readonly unknown[], formField) };
  } else {
    const data = fields(raw, ["type", "contentType", "text"]);
    body = { type, contentType: contentTypeOf(data.contentType), text: text(data.text) };
  }
  if (Buffer.byteLength(bodyText(body)) > MAX_BODY_BYTES) {
    throw new RequestError("The body is larger than 48 KiB.");
  }
  return body;
}

/** The server reads the body as its header says: it must not be another way than the user is shown. */
function checkType(headers: Readonly<Record<string, string>>, body: RequestBody): void {
  const told = headers["content-type"];
  if (told === undefined) {
    return;
  }
  contentTypeOf(told);
  if (body === null) {
    return;
  }
  const type = essence(told);
  const fits =
    body.type === "json" ? type !== "" && type !== FORM && !type.startsWith("multipart/") : body.type === "form" ? type === FORM : told === body.contentType;
  if (!fits) {
    throw new RequestError("The content-type header does not fit the body.");
  }
}

// --- Places ---

/** A place in the request. `keys` go down into a body. */
export type Place =
  | { readonly in: "path" | "query"; readonly index: number }
  | { readonly in: "headers"; readonly name: string }
  | { readonly in: "body"; readonly keys: readonly string[] };

function indexOf(key: string | undefined): number | null {
  return key !== undefined && /^(?:0|[1-9]\d{0,5})$/u.test(key) ? Number(key) : null;
}

function pointer(...keys: readonly (string | number)[]): string {
  return keys.map((key) => `/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

export function placeOf(at: string): Place | null {
  if (!at.startsWith("/") || /~(?![01])/u.test(at)) {
    return null;
  }
  const [root, ...keys] = at.slice(1).split("/").map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (root === "body") {
    return { in: root, keys };
  }
  const [key] = keys;
  if (key === undefined || keys.length !== 1) {
    return null;
  }
  if (root === "headers") {
    return { in: root, name: key.toLowerCase() };
  }
  const index = indexOf(key);
  return (root === "path" || root === "query") && index !== null ? { in: root, index } : null;
}

function childOf(json: Json | undefined, key: string): Json | undefined {
  if (Array.isArray(json)) {
    const index = indexOf(key);
    return index === null ? undefined : (json as readonly Json[])[index];
  }
  return isRecord(json) && Object.hasOwn(json, key) ? (json as JsonObject)[key] : undefined;
}

/** The value at the end of `keys`. `undefined`: there is none. */
export function under(json: Json, keys: readonly string[]): Json | undefined {
  return keys.reduce<Json | undefined>(childOf, json);
}

/** The value at a place, as written. `undefined`: there is no such place. */
function valueAt(spec: RequestSpec, place: Place): Json | undefined {
  switch (place.in) {
    case "path":
      return pathOf(spec.url)[place.index];
    case "query": {
      const part = queryOf(spec.url)[place.index];
      return part?.slice(queryName(part).length + 1);
    }
    case "headers":
      return Object.hasOwn(spec.headers, place.name) ? spec.headers[place.name] : undefined;
    case "body": {
      const { body } = spec;
      if (body?.type === "json") {
        return under(body.value, place.keys);
      }
      if (body?.type === "form") {
        const index = place.keys.length === 1 ? indexOf(place.keys[0]) : null;
        return index === null ? undefined : body.fields[index]?.[1];
      }
      return place.keys.length === 0 ? body?.text : undefined;
    }
  }
}

function withJson(json: Json, keys: readonly string[], value: Json): Json {
  const [key, ...rest] = keys;
  if (key === undefined) {
    return value;
  }
  const child = withJson(childOf(json, key) ?? null, rest, value);
  return Array.isArray(json) ? (json as readonly Json[]).with(Number(key), child) : { ...(json as JsonObject), [key]: child };
}

/** The request with another value at a place that exists. */
function withValue(spec: RequestSpec, place: Place, value: Json): RequestSpec {
  // Only a JSON body holds anything else than text.
  const written = typeof value === "string" ? value : JSON.stringify(value);
  switch (place.in) {
    case "path":
      return { ...spec, url: withSegment(spec.url, place.index, written) };
    case "query":
      return { ...spec, url: withQuery(spec.url, place.index, written) };
    case "headers":
      return { ...spec, headers: { ...spec.headers, [place.name]: written } };
    case "body": {
      const { body } = spec;
      if (body?.type === "json") {
        return { ...spec, body: { ...body, value: withJson(body.value, place.keys, value) } };
      }
      if (body?.type === "form") {
        const index = Number(place.keys[0]);
        return { ...spec, body: { ...body, fields: body.fields.with(index, [body.fields[index]?.[0] ?? "", written]) } };
      }
      return body === null ? spec : { ...spec, body: { ...body, text: written } };
    }
  }
}

/** The name of the field of the body that a place is, or is in. In a batch, of the operation. */
function bodyNameOf(spec: RequestSpec, keys: readonly string[]): string | null {
  if (spec.body?.type === "form") {
    return spec.body.fields[Number(keys[0])]?.[0] ?? null;
  }
  return (spec.body?.type === "json" && Array.isArray(spec.body.value) ? keys[1] : keys[0]) ?? null;
}

/**
 * Whether a place chooses the operation of a GraphQL request. In any other request, `query` is a
 * search. What is inside a `query` that is an object chooses nothing.
 */
function choosesOperation(spec: RequestSpec, place: Place): boolean {
  let name: string | null | undefined;
  let isInside = false;
  if (place.in === "query") {
    name = [...new URL(spec.url).searchParams.keys()][place.index];
  } else if (place.in === "body") {
    name = bodyNameOf(spec, place.keys);
    isInside = place.keys.length > (spec.body?.type === "json" && Array.isArray(spec.body.value) ? 2 : 1);
  }
  const plain = name?.toLowerCase() ?? "";
  return OPERATION_NAMES.has(plain) && !(plain === "query" && isInside) && operationOf(spec) !== null;
}

function choosesMethod(spec: RequestSpec, place: Place): boolean {
  return place.in === "body" && isMethodOverride(bodyNameOf(spec, place.keys) ?? "");
}

// --- Parsing ---

function refOf(raw: unknown): RequestRef {
  const data = fields(raw, ["ref", "name"]);
  const ref = oneOf(data.ref, REFS, "reference");
  const name = text(data.name);
  if (name === "" || name.length > MAX_REF_NAME_CHARS || /\p{Cc}/u.test(name)) {
    throw new RequestError("A reference has a name that is not valid.");
  }
  if (ref !== "header") {
    return { ref, name };
  }
  // The cookies among them: they would be put where the page's scripts and other servers read them.
  if (!TOKEN.test(name) || isForbiddenHeader(name.toLowerCase())) {
    throw new RequestError("A reference is to a header that cannot be reused.");
  }
  return { ref, name: name.toLowerCase() };
}

function holeOf(raw: unknown, spec: RequestSpec): Hole {
  const isRef = isRecord(raw) && Object.hasOwn(raw, "value");
  const data = fields(raw, isRef ? ["at", "value"] : ["at", "param", "type"]);
  const place = placeOf(text(data.at));
  if (place === null || !isBlank(valueAt(spec, place))) {
    throw new RequestError('A hole must be at a place of the request that holds null or "".');
  }
  // One place is written in one way only.
  const at = place.in === "body" ? pointer("body", ...place.keys) : pointer(place.in, place.in === "headers" ? place.name : place.index);
  if (place.in === "headers" && place.name === "content-type") {
    throw new RequestError("The type of the body must be written out.");
  }
  if (choosesMethod(spec, place)) {
    throw new RequestError("The method must be written out.");
  }
  if (isRef) {
    if (place.in === "path" || place.in === "query") {
      throw new RequestError("A reference must not go in an address.");
    }
    return { at, value: refOf(data.value) };
  }
  if (choosesOperation(spec, place)) {
    throw new RequestError("The GraphQL operation must be written out.");
  }
  const { param } = data;
  if (typeof param !== "string" || !isParamName(param)) {
    throw new RequestError("A parameter has a name that is not valid.");
  }
  return { at, param, type: oneOf(data.type, PARAM_TYPES, "parameter type") };
}

function holesOf(raw: unknown, spec: RequestSpec): Hole[] {
  if (!Array.isArray(raw) || raw.length > MAX_HOLES) {
    throw new RequestError("The holes must be a list of at most 50.");
  }
  const holes = Array.from(raw as readonly unknown[], (item) => holeOf(item, spec));
  if (new Set(holes.map(({ at }) => at)).size < holes.length) {
    throw new RequestError("Two holes are at the same place.");
  }
  return holes;
}

/** Without `headers`, `body` or `holes`, there are none. */
export function parseRequest(raw: unknown): RequestSpec {
  const data = fields(raw, ["method", "url", "headers", "body", "holes"]);
  const spec: RequestSpec = {
    method: oneOf(data.method, METHODS, "method"),
    url: address(data.url),
    headers: headersOf(data.headers ?? {}),
    body: bodyOf(data.body ?? null),
    holes: [],
  };
  if (spec.body !== null && (spec.method === "GET" || spec.method === "HEAD")) {
    throw new RequestError("GET and HEAD cannot have a body.");
  }
  checkType(spec.headers, spec.body);
  const holes = holesOf(data.holes ?? [], spec);
  if ("authorization" in spec.headers && !holes.some((hole) => hole.at === "/headers/authorization" && "value" in hole)) {
    throw new RequestError("The authorization header must be a reference, not a value.");
  }
  return { ...spec, holes };
}

// --- Filling ---

function typed(value: string, type: ParamType): Json {
  if (type === "string") {
    return text(value);
  }
  if (type === "boolean") {
    if (value !== "true" && value !== "false") {
      throw new RequestError("A value must be true or false.");
    }
    return value === "true";
  }
  // Past 15 digits, another number than the one typed could be sent.
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(value) || (value.match(/\d/gu)?.length ?? 0) > 15) {
    throw new RequestError("A value must be a number, of at most 15 digits.");
  }
  return Number(value);
}

/** The request with its parameters replaced. The references stay: they are resolved when it is sent. */
export function fillRequest(spec: RequestSpec, values: Readonly<Record<string, string>>): RequestSpec {
  let result = spec;
  for (const hole of spec.holes) {
    const place = "param" in hole ? placeOf(hole.at) : null;
    if (!("param" in hole) || place === null) {
      continue;
    }
    const value = Object.hasOwn(values, hole.param) ? values[hole.param] : undefined;
    if (value === undefined) {
      throw new RequestError("A parameter has no value.");
    }
    const json = typed(value, hole.type);
    // Outside JSON, a number is sent as it was typed.
    const isJson = place.in === "body" && spec.body?.type === "json";
    result = withValue(result, place, isJson ? json : value);
  }
  // The values are as hostile as the rest: every check applies to the whole again.
  const filled = parseRequest({ ...result, holes: spec.holes.filter((hole) => "value" in hole) });
  const [before, after] = [new URL(spec.url), new URL(filled.url)];
  if (before.origin !== after.origin || pathOf(spec.url).length !== pathOf(filled.url).length || queryOf(spec.url).length !== queryOf(filled.url).length) {
    throw new RequestError("A value would change the address.");
  }
  // A search was approved: its words must not make it an operation.
  const places = spec.holes.flatMap((hole) => ("param" in hole ? [placeOf(hole.at)] : []));
  if (places.some((place) => place !== null && choosesOperation(filled, place))) {
    throw new RequestError("A value would be a GraphQL operation.");
  }
  return filled;
}

/**
 * The request with the whole value at a place, named as by {@link fieldsOf}, made a parameter, and
 * that value as it is typed. The parameter keeps its type: `12` stays a number. Throws when the place
 * has no such value, or when the value would not give back the request as it was.
 */
export function withParam(spec: RequestSpec, at: string, name: string): { readonly spec: RequestSpec; readonly value: string } {
  const place = placeOf(at);
  const found = fieldsOf(spec).find((field) => field.at === at)?.value ?? "";
  if (place === null || typeof found === "object" || found === "" || spec.holes.some((hole) => hole.at === at)) {
    throw new RequestError("Only a whole value of the request can be a parameter.");
  }
  const type: ParamType = typeof found === "string" ? "string" : typeof found === "number" ? "number" : "boolean";
  const value = String(found);
  const made = parseRequest({ ...blanked(spec, place, type), holes: [...spec.holes, { at, param: name, type }] });
  const fields = (one: RequestSpec): string => JSON.stringify(fieldsOf({ ...one, holes: one.holes.filter((hole) => "value" in hole) }));
  const again = fillRequest({ ...made, holes: made.holes.filter((hole) => "value" in hole || hole.at === at) }, { [name]: value });
  if (fields(again) !== fields(spec)) {
    throw new RequestError("This value cannot be a parameter: it would be sent in another way.");
  }
  return { spec: made, value };
}

/** The request with nothing at a place, for a hole. */
function blanked(spec: RequestSpec, place: Place, type: ParamType): RequestSpec {
  if (place.in !== "path") {
    return withValue(spec, place, place.in === "body" && type !== "string" ? null : "");
  }
  // Not through `withSegment`, which refuses an empty one.
  const url = new URL(spec.url);
  url.pathname = `/${pathOf(spec.url).with(place.index, "").join("/")}`;
  return { ...spec, url: url.href };
}

/** The address cut in texts, as it is written, and parameters, by their name. */
export function addressParts(spec: RequestSpec): { readonly text: string; readonly isParam: boolean }[] {
  const names = new Map(spec.holes.flatMap((hole) => ("param" in hole ? [[hole.at, hole.param] as const] : [])));
  const parts: { text: string; isParam: boolean }[] = [];
  const add = (text: string, isParam = false): void => {
    const last = parts.at(-1);
    if (last?.isParam === false && !isParam) {
      last.text += text;
    } else if (text !== "") {
      parts.push({ text, isParam });
    }
  };
  const { origin, search } = new URL(spec.url);
  add(origin);
  pathOf(spec.url).forEach((segment, index) => {
    const name = names.get(pointer("path", index));
    add("/");
    add(name ?? segment, name !== undefined);
  });
  let count = -1;
  search.slice(1).split("&").forEach((part, index) => {
    count += part === "" ? 0 : 1;
    const name = part === "" ? undefined : names.get(pointer("query", count));
    add(search === "" ? "" : index === 0 ? "?" : "&");
    add(name === undefined ? part : `${queryName(part)}=`);
    if (name !== undefined) {
      add(name, true);
    }
  });
  return parts;
}

/** A request as it leaves, its references replaced by their values. It holds secrets: never told, never kept. */
export interface ResolvedRequest {
  readonly method: Method;
  readonly url: string;
  /** With the type of the body. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
}

/** The type a body is sent with when no header tells it. */
export function bodyType(body: NonNullable<RequestBody>): string {
  return body.type === "json" ? "application/json" : body.type === "form" ? FORM : body.contentType;
}

/** `values`: what each hole takes, by its place. They come from the page, and are checked like the rest. */
export function resolveRequest(spec: RequestSpec, values: ReadonlyMap<string, string>): ResolvedRequest {
  let result: RequestSpec = { ...spec, holes: [] };
  for (const hole of spec.holes) {
    const place = placeOf(hole.at);
    const value = values.get(hole.at);
    if (!("value" in hole) || value === undefined || (place?.in !== "headers" && place?.in !== "body")) {
      throw new RequestError("A part of the request has no value.");
    }
    result = withValue(result, place, place.in === "headers" ? headerValue(value) : text(value));
  }
  const headers = headersOf(result.headers);
  const { body } = result;
  const sent = body === null ? null : bodyText(body);
  if (sent !== null && Buffer.byteLength(sent) > MAX_BODY_BYTES) {
    throw new RequestError("The body is larger than 48 KiB.");
  }
  if (body !== null) {
    // Told, or `fetch` would call it plain text.
    headers["content-type"] ??= bodyType(body);
  }
  return { method: spec.method, url: spec.url, headers, body: sent };
}

/** A place as `RequestRecorder.hasSentValue` takes it: a field of a form by its name, as the page may order them otherwise. */
export function sentPlace(spec: RequestSpec, at: string): string {
  const place = placeOf(at);
  const name = spec.body?.type === "form" && place?.in === "body" ? bodyNameOf(spec, place.keys) : null;
  return name === null ? at : pointer("body", name);
}

// --- Fields ---

export interface RequestField {
  readonly at: string;
  /** For a person: the name of the parameter, the header or the field. Data, like the value. */
  readonly label: string;
  readonly value: Json | RequestRef;
}

function leaves(json: Json, keys: readonly string[]): { readonly keys: readonly string[]; readonly value: Json }[] {
  const inside = typeof json === "object" && json !== null ? Object.entries(json) : [];
  // An empty list or object is a value too: nothing that is sent is left out.
  return inside.length === 0 ? [{ keys, value: json }] : inside.flatMap(([key, value]) => leaves(value, [...keys, key]));
}

function bodyFields(body: RequestBody): RequestField[] {
  switch (body?.type) {
    case undefined:
      return [];
    case "json":
      return leaves(body.value, []).map(({ keys, value }) => ({ at: pointer("body", ...keys), label: keys.length === 0 ? "body" : keys.join("."), value }));
    case "form":
      return body.fields.map(([label, value], index) => ({ at: pointer("body", index), label, value }));
    case "text":
      return [{ at: "/body", label: `body (${body.contentType})`, value: body.text }];
  }
}

/**
 * Every part of the request but its method and its host, decoded. An object that is not empty is
 * always a reference. A parameter not filled yet is `null` or `""`, as in the request.
 */
export function fieldsOf(spec: RequestSpec): readonly RequestField[] {
  const refs = new Map(spec.holes.flatMap((hole) => ("value" in hole ? [[hole.at, hole.value] as const] : [])));
  const holes = new Set(spec.holes.map(({ at }) => at));
  const path = pathOf(spec.url)
    .map((part, index) => ({ at: pointer("path", index), label: "path", value: decoded(part) }))
    .filter(({ at, value }) => value !== "" || holes.has(at));
  const query = [...new URL(spec.url).searchParams].map(([label, value], index) => ({ at: pointer("query", index), label, value }));
  const headers = Object.entries(spec.headers).map(([label, value]) => ({ at: pointer("headers", label), label, value }));
  return [...path, ...query, ...headers, ...bodyFields(spec.body)].map((field) => ({ ...field, value: refs.get(field.at) ?? field.value }));
}

/** What the user calls a field. A JSON key with a dot is told by its place, as `a.b` is also `b` in `a`. */
export function labelOf({ at, label }: RequestField, { body }: RequestSpec): string {
  const place = at.replace(/^\/body/u, "");
  const isPlace = body?.type === "json" && at.startsWith("/body/") && label.split(".").length !== place.split("/").length - 1;
  return isPlace ? place : label;
}

// --- Fingerprint ---

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** JSON with the keys of each object in one order. */
function canonical(json: Json): string {
  if (Array.isArray(json)) {
    return `[${(json as readonly Json[]).map(canonical).join(",")}]`;
  }
  if (typeof json === "object" && json !== null) {
    const entries = Object.entries(json as JsonObject).sort(([a], [b]) => compare(a, b));
    return `{${entries.map(([key, value]) => `${JSON.stringify(key)}:${canonical(value)}`).join(",")}}`;
  }
  return JSON.stringify(json);
}

/** Longest place that may be named as variable. A longer one stays fixed. */
export const MAX_POINTER_BYTES = 500;
/** Fields that are looked at: a page or a model decides how many there are. */
const MAX_VARIABLE_FIELDS = 500;

/**
 * The values that the user may let change in an "Always" rule: those of the address's query and of a JSON or form
 * body. Never one that chooses the method or the operation. None when the operation cannot be told, or
 * there are several: any value may then be what chooses it.
 */
export function variableFields(spec: RequestSpec): readonly RequestField[] {
  const operation = operationOf(spec);
  if (operation === "batch" || operation === "opaque") {
    return [];
  }
  const holes = new Set(spec.holes.map(({ at }) => at));
  const roots = spec.body?.type === "text" ? ["query"] : ["query", "body"];
  return fieldsOf(spec)
    .filter(({ at }) => roots.includes(at.split("/", 2)[1] ?? ""))
    .slice(0, MAX_VARIABLE_FIELDS)
    .filter(({ at, value }) => {
      const place = placeOf(at);
      const isValue = value !== null && typeof value !== "object";
      const canBeNamed = Buffer.byteLength(at) <= MAX_POINTER_BYTES && !/\p{Cc}/u.test(at);
      return isValue && canBeNamed && !holes.has(at) && place !== null && !choosesMethod(spec, place) && !choosesOperation(spec, place);
    });
}

/** The address with nothing in place of those of its values that may change. */
export function addressWithout(spec: RequestSpec, variable: readonly string[]): string {
  return variable.reduce((left, at) => {
    const place = placeOf(at);
    return place?.in === "query" ? withValue(left, place, "") : left;
  }, spec).url;
}

/** SHA-256 of a value, the same whatever the order of its keys. */
export function digest(json: Json): string {
  return createHash("sha256").update(canonical(json)).digest("hex");
}

/**
 * SHA-256 of the exact request. The fields in `variable`, as pointers, count by their place and
 * type, as a hole does, not by their value. Only a value of the query, or of a JSON or form body,
 * can vary, and not one that chooses the method or the GraphQL operation: any other pointer has no
 * effect, so what it names stays fixed.
 */
export function fingerprint(spec: RequestSpec, variable: readonly string[] = []): string {
  let fixed: RequestSpec = { ...spec, holes: [] };
  const holes = new Map<string, Json>(
    spec.holes.map((hole) => [hole.at, "value" in hole ? ["ref", hole.value.ref, hole.value.name] : ["value", hole.type]]),
  );
  for (const at of variable) {
    const place = placeOf(at);
    const value = place === null ? undefined : valueAt(spec, place);
    const canVary = place?.in === "query" || (place?.in === "body" && spec.body?.type !== "text");
    if (place === null || !canVary || choosesMethod(spec, place) || choosesOperation(spec, place) || holes.has(at) || value === undefined || value === null || typeof value === "object") {
      continue;
    }
    holes.set(at, ["value", typeof value]);
  }
  for (const at of holes.keys()) {
    const place = placeOf(at);
    // A segment that is a hole is empty already, and cannot be set to that.
    if (place !== null && place.in !== "path") {
      fixed = withValue(fixed, place, "");
    }
  }
  const { method, url, headers, body } = fixed;
  const places = [...holes].sort(([a], [b]) => compare(a, b));
  return digest([1, method, url, headers, body, places]);
}

// --- GraphQL ---

interface Operation {
  readonly type: "query" | "mutation" | "subscription";
  readonly name: string | null;
}

const OPERATIONS = ["query", "mutation", "subscription"] as const;
const IGNORED = /(?:[\ufeff\t\n\r ,]+|#[^\n\r]*)+/uy;
/** One token, by kind. Strings are read apart. */
const GRAPHQL_TOKEN =
  /(?<name>[A-Za-z_]\w*)|(?<number>-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.]))|(?<mark>\.\.\.|[!$&():=@[\]{|}])/uy;

interface Token {
  readonly kind: "name" | "string" | "number" | "mark";
  readonly text: string;
}

/** Where the string that starts at `start` ends. `null`: it does not. */
function stringEnd(source: string, start: number): number | null {
  const isBlock = source.startsWith('"""', start);
  const quote = isBlock ? '"""' : '"';
  for (let at = start + quote.length; at < source.length; at++) {
    if (source.startsWith(quote, at)) {
      return at + quote.length;
    }
    const char = source[at];
    if (!isBlock && (char === "\n" || char === "\r")) {
      return null;
    }
    // In a block, only `\"""` is an escape.
    if (char === "\\" && (!isBlock || source.startsWith('"""', at + 1))) {
      at += quote.length;
    }
  }
  return null;
}

/** `null`: it cannot be read. */
function tokensOf(source: string): Token[] | null {
  const tokens: Token[] = [];
  let at = 0;
  for (;;) {
    IGNORED.lastIndex = at;
    at += IGNORED.exec(source)?.[0].length ?? 0;
    if (at >= source.length) {
      return tokens;
    }
    if (source[at] === '"') {
      const end = stringEnd(source, at);
      if (end === null) {
        return null;
      }
      tokens.push({ kind: "string", text: "" });
      at = end;
      continue;
    }
    GRAPHQL_TOKEN.lastIndex = at;
    const match = GRAPHQL_TOKEN.exec(source);
    const kind = (["name", "number", "mark"] as const).find((name) => match?.groups?.[name] !== undefined);
    if (match === null || kind === undefined) {
      return null;
    }
    tokens.push({ kind, text: match[0] });
    at += match[0].length;
  }
}

const CLOSING: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/** Reads definitions one after the other. Any `false` or `null` says that the text cannot be read. */
class DocumentReader {
  private at = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  /** The operations, fragments left out. */
  operations(): Operation[] | null {
    const found: Operation[] = [];
    while (this.at < this.tokens.length) {
      const definition = this.definition();
      if (definition === null) {
        return null;
      }
      if (definition !== "fragment") {
        found.push(definition);
      }
    }
    return found;
  }

  private definition(): Operation | "fragment" | null {
    if (this.isMark("{")) {
      return this.skipGroup("{") ? { type: "query", name: null } : null;
    }
    if (this.tokens[this.at]?.kind === "string") {
      this.at++; // A description.
    }
    const keyword = this.name();
    if (keyword === "fragment") {
      const isRead = this.name() !== null && this.name() === "on" && this.name() !== null && this.skipDirectives() && this.skipGroup("{");
      return isRead ? "fragment" : null;
    }
    const type = OPERATIONS.find((one) => one === keyword);
    if (type === undefined) {
      return null;
    }
    const name = this.name();
    const isRead = (!this.isMark("(") || this.skipGroup("(")) && this.skipDirectives() && this.skipGroup("{");
    return isRead ? { type, name } : null;
  }

  private isMark(text: string): boolean {
    const token = this.tokens[this.at];
    return token?.kind === "mark" && token.text === text;
  }

  private name(): string | null {
    const token = this.tokens[this.at];
    if (token?.kind !== "name") {
      return null;
    }
    this.at++;
    return token.text;
  }

  private skipDirectives(): boolean {
    while (this.isMark("@")) {
      this.at++;
      if (this.name() === null || (this.isMark("(") && !this.skipGroup("("))) {
        return false;
      }
    }
    return true;
  }

  /** Skips from an opening mark to the one that closes it. */
  private skipGroup(opening: string): boolean {
    if (!this.isMark(opening)) {
      return false;
    }
    const open: string[] = [];
    do {
      const token = this.tokens[this.at++];
      if (token === undefined) {
        return false;
      }
      if (token.kind !== "mark") {
        continue;
      }
      const closing = CLOSING[token.text];
      if (closing !== undefined) {
        open.push(closing);
      } else if (")]}".includes(token.text) && open.pop() !== token.text) {
        return false;
      }
    } while (open.length > 0);
    return true;
  }
}

/** The operation of a document that a server runs, as `operationName` tells. */
function chosenOperation(source: string, name: string | null): Operation | "opaque" {
  const tokens = tokensOf(source);
  const operations = tokens === null ? null : new DocumentReader(tokens).operations();
  const chosen = (operations ?? []).filter((operation) => name === null || operation.name === name);
  return chosen.length === 1 && chosen[0] !== undefined ? chosen[0] : "opaque";
}

/** Names, in lower case as some servers read them, that say a request is GraphQL. */
const STORED = ["documentid", "doc_id", "queryid", "query_id"];
/** Those that choose what is run. */
const OPERATION_NAMES = new Set(["query", "operationname", "extensions"]);
/** Those of any part of a GraphQL request. */
export const GRAPHQL_NAMES: ReadonlySet<string> = new Set(["query", "operationname", "variables", "extensions", ...STORED]);

/** A value that a hole hides. */
const HIDDEN = Symbol("hidden");
type Part = readonly [name: string, value: Json | typeof HIDDEN];

function parsedJson(source: string): Json | undefined {
  try {
    return JSON.parse(source) as Json;
  } catch {
    return undefined; // Not JSON: it is read as the text it is.
  }
}

function bodyParts(spec: RequestSpec, isHole: (at: string) => boolean): Part[] | "batch" | "opaque" {
  const { body } = spec;
  if (body === null) {
    return [];
  }
  if (isHole("/body")) {
    return "opaque";
  }
  if (body.type === "form") {
    return body.fields.map(([name, value], index) => [name, isHole(pointer("body", index)) ? HIDDEN : value]);
  }
  const type = body.type === "text" ? essence(body.contentType) : "";
  if (body.type === "text" && type === "application/graphql") {
    return [["query", body.text]];
  }
  if (body.type === "text" && type === FORM) {
    return [...new URLSearchParams(body.text)];
  }
  const json = body.type === "json" ? body.value : parsedJson(body.text);
  // A form in parts can hold an operation. What should be JSON and is not may still be read by the server.
  if (type.startsWith("multipart/") || (body.type === "text" && json === undefined && (type.includes("json") || /^[{[]/u.test(body.text.trim())))) {
    return "opaque";
  }
  if (Array.isArray(json)) {
    return "batch";
  }
  return isRecord(json) ? Object.entries(json as JsonObject).map(([name, value]) => [name, isHole(pointer("body", name)) ? HIDDEN : value]) : [];
}

/** Whether a field that is alone of its kind runs nothing: `query=red+shoes` is a search. */
function isOrdinary([name, value]: Part): boolean {
  if (value === HIDDEN) {
    return false;
  }
  switch (name) {
    case "query":
      // No operation is without a brace.
      return typeof value !== "string" || !value.includes("{");
    case "operationname":
      return true;
    case "extensions":
      return !/persisted|hash/iu.test(JSON.stringify(value));
    default:
      return false;
  }
}

/** Whether the path or the type of the body says GraphQL. */
function isToldGraphql({ url, headers, body }: RequestSpec): boolean {
  const types = [headers["content-type"] ?? "", body?.type === "text" ? body.contentType : ""];
  return /graphql|gql/iu.test(new URL(url).pathname) || types.some((type) => /graphql/iu.test(essence(type)));
}

/**
 * The GraphQL operation a request runs. `null`: it is not GraphQL. `"opaque"`: it may be, and what
 * it does cannot be told for sure, such as an operation known by its hash alone.
 */
export function operationOf(spec: RequestSpec): Operation | "batch" | "opaque" | null {
  const holes = new Set(spec.holes.map(({ at }) => at));
  const inBody = bodyParts(spec, (at) => holes.has(at));
  if (typeof inBody === "string") {
    return inBody;
  }
  const inAddress = [...new URL(spec.url).searchParams].map(([name, value], index): Part => [name, holes.has(pointer("query", index)) ? HIDDEN : value]);
  const known = (parts: readonly Part[]): Part[] => parts.map(([name, value]): Part => [name.toLowerCase(), value]).filter(([name]) => GRAPHQL_NAMES.has(name));
  const parts = [...known(inAddress), ...known(inBody)];
  const queries = parts.filter(([name]) => name === "query").map(([, value]) => value);
  const [query] = queries;
  if (parts.every(isOrdinary) && parts.length <= 1) {
    return isToldGraphql(spec) ? "opaque" : null;
  }
  // `""` and `null` name nothing. Two names, or two texts: which one the server takes is not known.
  const names = new Set(parts.filter(([name, value]) => name === "operationname" && value !== "" && value !== null).map(([, value]) => value));
  const [name = null] = names;
  const isStored = parts.some(([one]) => STORED.includes(one));
  if (queries.length !== 1 || typeof query !== "string" || names.size > 1 || (name !== null && typeof name !== "string") || isStored) {
    return "opaque";
  }
  return chosenOperation(query, name);
}

/** What a GraphQL document names: all of it for a mutation, whose fields say what is done, or the operations that only read. */
function documentNames(source: string): string[] {
  if (!source.includes("{")) {
    return [];
  }
  const tokens = tokensOf(source);
  const operations = tokens === null ? null : new DocumentReader(tokens).operations();
  if (tokens === null || operations === null) {
    return [source];
  }
  if (operations.some(({ type }) => type === "mutation")) {
    return tokens.filter(({ kind }) => kind === "name").map(({ text: name }) => name);
  }
  return operations.flatMap(({ name }) => (name === null ? [] : [name]));
}

/**
 * The names in the body of a request, at any depth, each with its value when that is a text: keys and fields,
 * those of a JSON kept in a text included, and what a GraphQL document names. A text that has none is given whole.
 */
export function bodyNames({ body }: RequestSpec): readonly (readonly [name: string, value: string | null])[] {
  const found: [string, string | null][] = [];
  const todo: (readonly [name: string, value: Json])[] = [];
  const inside = (json: Json): void => {
    if (typeof json === "object" && json !== null) {
      // The index of an item is no name.
      todo.push(...(Array.isArray(json) ? (json as readonly Json[]).map((item) => ["", item] as const) : Object.entries(json as JsonObject)));
    }
  };
  const inText = (source: string): void => {
    const type = body?.type === "text" ? essence(body.contentType) : "";
    const json = parsedJson(source);
    if (type === "application/graphql") {
      todo.push(["query", source]);
    } else if (type === FORM) {
      todo.push(...new URLSearchParams(source));
    } else if (typeof json === "object" && json !== null) {
      inside(json);
    } else {
      found.push([source, null]);
    }
  };
  if (body?.type === "json") {
    inside(body.value);
  } else if (body?.type === "form") {
    todo.push(...body.fields);
  } else if (body !== null) {
    inText(body.text);
  }
  // Not recursive: a text may hold a very deep JSON.
  for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
    const [name, value] = next;
    if (typeof value !== "string") {
      found.push([name, null]);
      inside(value);
      continue;
    }
    found.push([name, value]);
    const key = name.toLowerCase();
    if (key === "query") {
      found.push(...documentNames(value).map((one): [string, null] => [one, null]));
    } else if (key === "operationname") {
      found.push([value, null]);
    } else {
      inside(parsedJson(value) ?? null);
    }
  }
  return found;
}

// --- Answers ---

/** The value at a path such as `data.orders.0.id`. `undefined`: there is none. */
export function extract(json: Json, path: string): Json | undefined {
  return under(json, path.split("."));
}

/** What an answer is, by what it says and what it holds: a site may call its JSON a page, or a page nothing. */
export function answerTypeOf(contentType: string, text: string): "json" | "html" | "text" {
  const json = parsedJson(text);
  if (json !== undefined && ((typeof json === "object" && json !== null) || /json/iu.test(contentType))) {
    return "json";
  }
  return /html/iu.test(contentType) || /^\s*<(?:!doctype\s+html|html)[\s>]/iu.test(text) ? "html" : "text";
}

/** Whether a page has a field for a password. */
export function asksPassword(html: string): boolean {
  return /<input\b[^>]*\btype\s*=\s*["']?password/iu.test(html);
}

/** Whether a GraphQL server says that it did not do all it was asked: its status does not. */
export function hasGraphqlErrors(spec: RequestSpec, json: Json | undefined): boolean {
  const answers: readonly unknown[] = Array.isArray(json) ? (json as readonly Json[]) : [json];
  return answers.some((one) => isRecord(one) && Array.isArray(one.errors) && one.errors.length > 0) && operationOf(spec) !== null;
}

const SIGN_IN_WORDS = new Set(["login", "logon", "signin", "auth", "authenticate", "oauth", "oauth2", "sso", "saml", "saml2", "adfs", "connexion"]);
const SIGN_IN_ENDS = new Set(["login", "logon", "signin"]);

/** Whether a part of a path is one of a sign-in page: `login`, `sign_in`, `wp-login.php`, `UserLogin`. */
function isSignInPart(part: string): boolean {
  const words = part.replace(/\.\w{1,5}$/u, "").replace(/([a-z])([A-Z])/gu, "$1 $2").toLowerCase().split(/[^a-z0-9]+/u).filter((word) => word !== "");
  return SIGN_IN_WORDS.has(words.join("")) || (words.length === 2 && SIGN_IN_ENDS.has(words[1] ?? ""));
}

/** Whether an address looks like a page to sign in on. A guess: it words a failure, and allows nothing. */
export function isSignInAddress(url: string): boolean {
  if (!URL.canParse(url)) {
    return false;
  }
  const { hostname, pathname, hash } = new URL(url);
  const [host = "", ...domain] = hostname.split(".");
  const parts = [pathname, hash.slice(1)].flatMap((path) => (path.split("?", 1)[0] ?? "").split("/"));
  return (domain.length > 1 && isSignInPart(host)) || parts.some(isSignInPart) || /\/sessions?\/new\/?$/u.test(pathname);
}
