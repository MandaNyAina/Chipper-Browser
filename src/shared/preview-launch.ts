/**
 * What Chipper Agent Browser is launched with: one JSON file, written by the program that launches it
 * and read once. Every field is needed and none is guessed: anything else ends the launch. Pure.
 */

import { isAbsolute, normalize } from "node:path";

export interface PreviewLaunch {
  /** Shown to the user, such as "Client / project". */
  readonly title: string;
  readonly profile: string;
  /** The one origin the agent may go to. */
  readonly preview: string;
  /** Origins the pages may load files from, and nothing more. */
  readonly resources: readonly string[];
  readonly exports: string;
}

/** The launch cannot go on. `message` is for whoever wrote the file: it repeats nothing of it. */
export class LaunchError extends Error {}

export const MAX_LAUNCH_BYTES = 64 * 1024;
const FIELDS = ["version", "title", "profile", "preview", "resources", "exports"] as const;
const MAX_TITLE_CHARS = 200;
const MAX_RESOURCES = 20;
const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/u;

function refuse(field: (typeof FIELDS)[number], what: string): never {
  throw new LaunchError(`launch file: \`${field}\` ${what}`);
}

function pathOf(raw: unknown, field: "profile" | "exports"): string {
  if (typeof raw !== "string" || !isAbsolute(raw) || normalize(raw) !== raw || raw.includes("\0") || raw === "/" || raw.endsWith("/")) {
    refuse(field, "must be a full path, without `..` nor a final `/`");
  }
  return raw;
}

function previewOf(raw: unknown): string {
  const match = typeof raw === "string" ? /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/u.exec(raw) : null;
  // Port 80 is not written in an origin, so it could never be compared.
  if (match === null || Number(match[1]) > 65_535 || Number(match[1]) === 80) {
    refuse("preview", "must be http://127.0.0.1:<port>, and nothing more");
  }
  return match[0];
}

function resourceOf(raw: unknown): string {
  const url = typeof raw === "string" && URL.canParse(raw) ? new URL(raw) : null;
  // A name with a dot, never an address: a number would reach this computer or its network.
  if (url?.protocol !== "https:" || url.origin !== raw || !HOST.test(url.hostname) || /\.\d+$/u.test(url.hostname) || /\.(?:local|localhost|internal|lan|home|arpa)$/u.test(url.hostname)) {
    refuse("resources", "must be a list of public https origins, such as https://fonts.gstatic.com");
  }
  return url.origin;
}

export function parseLaunch(text: string): PreviewLaunch {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new LaunchError("launch file: not JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.keys(raw).some((key) => !(FIELDS as readonly string[]).includes(key))) {
    throw new LaunchError(`launch file: must be an object with only ${FIELDS.join(", ")}`);
  }
  const { version, title, profile, preview, resources, exports } = raw as Record<string, unknown>;
  if (version !== 1) {
    refuse("version", "must be 1");
  }
  if (typeof title !== "string" || title.trim() === "" || title.length > MAX_TITLE_CHARS || /[\p{Cc}\p{Bidi_Control}]/u.test(title)) {
    refuse("title", "must be a short text on one line");
  }
  if (!Array.isArray(resources) || resources.length > MAX_RESOURCES) {
    refuse("resources", "must be a list, empty when the pages need no other site");
  }
  return {
    title,
    profile: pathOf(profile, "profile"),
    preview: previewOf(preview),
    resources: [...new Set((resources as readonly unknown[]).map(resourceOf))],
    exports: pathOf(exports, "exports"),
  };
}
