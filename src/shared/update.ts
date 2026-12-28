/**
 * Updates of the everyday browser: which release is newer, whether it is really ours, and which file
 * of it fits this computer. Pure: no Electron, no network.
 *
 * The macOS app is only signed ad hoc and the Windows one not at all, so the system cannot tell our
 * files from others. The release manifest is signed with a key of ours instead, and holds the hash of
 * every file. Anything unexpected is an {@link UpdateError}: nothing is then installed.
 */

import { createPublicKey, verify } from "node:crypto";

/** Where updates come from. Written in the app's archive when it is packaged. */
export interface UpdateSource {
  /** The releases page, without a slash at its end. */
  readonly feed: string;
  /** Ed25519, DER (SPKI) in base64. */
  readonly publicKey: string;
}

export interface UpdateFile {
  readonly name: string;
  readonly size: number;
  /** In lower-case hexadecimal. */
  readonly sha256: string;
}

export interface Release {
  readonly version: string;
  /** By target: `darwin-arm64`, `win32-x64`, `linux-x64`. */
  readonly files: Readonly<Record<string, UpdateFile>>;
}

/** What the toolbar's button shows. */
export type UpdateView =
  | { readonly phase: "none" }
  | { readonly phase: "available" | "installing"; readonly version: string }
  | { readonly phase: "downloading"; readonly version: string; readonly percent: number };

/** Why an update is refused. The message can be shown and logged: it holds no address. */
export class UpdateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpdateError";
  }
}

export const MANIFEST = "latest.json";
export const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_TABS = 100;
const MAX_URL_CHARS = 8192;

const VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/u;
/** One plain file name: it becomes a part of an address and of a path. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** Whether `candidate` comes after `current`. `false` when either is not a plain `x.y.z`. */
export function isNewer(candidate: string, current: string): boolean {
  const a = VERSION.exec(candidate)?.slice(1).map(Number);
  const b = VERSION.exec(current)?.slice(1).map(Number);
  if (a === undefined || b === undefined) {
    return false;
  }
  for (const [index, part] of a.entries()) {
    const other = b[index] ?? 0;
    if (part !== other) {
      return part > other;
    }
  }
  return false;
}

function asObject(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UpdateError("the release description is not valid");
  }
  return value as Readonly<Record<string, unknown>>;
}

function parseJson(text: string): Readonly<Record<string, unknown>> {
  try {
    return asObject(JSON.parse(text));
  } catch {
    throw new UpdateError("the release description is not valid");
  }
}

function parseFile(raw: unknown): UpdateFile {
  const { name, size, sha256 } = asObject(raw);
  const isValid =
    typeof name === "string" && FILE_NAME.test(name) &&
    typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= MAX_FILE_BYTES &&
    typeof sha256 === "string" && /^[0-9a-f]{64}$/u.test(sha256);
  if (!isValid) {
    throw new UpdateError("the release description is not valid");
  }
  return { name, size, sha256 };
}

function isSigned(payload: Buffer, signature: string, publicKey: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ed25519" && verify(null, payload, key, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

/** Reads a manifest, `{payload, signature}`. Nothing of the payload is looked at before its signature. */
export function readRelease(text: string, publicKey: string): Release {
  const { payload, signature } = parseJson(text);
  if (typeof payload !== "string" || typeof signature !== "string") {
    throw new UpdateError("the release description is not valid");
  }
  const bytes = Buffer.from(payload, "base64");
  if (!isSigned(bytes, signature, publicKey)) {
    throw new UpdateError("the release is not signed by Chipper");
  }
  const { version, files } = parseJson(bytes.toString("utf8"));
  if (typeof version !== "string" || !VERSION.test(version)) {
    throw new UpdateError("the release description is not valid");
  }
  return { version, files: Object.fromEntries(Object.entries(asObject(files)).map(([target, file]) => [target, parseFile(file)])) };
}

/** The file to install, or `null`: not newer (an old signed manifest may be served again), or not made for this computer. */
export function updateFor(release: Release, current: string, target: string): UpdateFile | null {
  if (!isNewer(release.version, current) || !Object.hasOwn(release.files, target)) {
    return null;
  }
  return release.files[target] ?? null;
}

export function manifestAddress(feed: string): string {
  return `${feed}/latest/download/${MANIFEST}`;
}

export function fileAddress(feed: string, version: string, name: string): string {
  return `${feed}/download/v${version}/${name}`;
}

/** The source written in the app's `package.json`, or `null` when it has none: no updates then. */
export function parseSource(raw: unknown): UpdateSource | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const { feed, publicKey } = raw as Readonly<Record<string, unknown>>;
  if (typeof feed !== "string" || typeof publicKey !== "string" || !/^https?:\/\/[^\s]+[^/\s]$/u.test(feed)) {
    return null;
  }
  return { feed, publicKey };
}

/** The addresses to open again after an update: web pages only, whatever the file holds. */
export function restorableTabs(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw
    .filter((url): url is string => typeof url === "string" && url.length <= MAX_URL_CHARS && URL.canParse(url) && /^https?:$/u.test(new URL(url).protocol))
    .slice(0, MAX_TABS);
}
