// Builds the program that talks to a phone for a passkey (`passkey-helper/`), and writes the licences of
// what is linked into it: `node scripts/passkey-helper.mjs`, or runs its tests with `test`. Needs Rust; macOS
// only, as the feature.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const folder = join(import.meta.dirname, "..", "passkey-helper");
const target = join(folder, "target", "release");
/** Texts that are in the repository of a work, but not in what it publishes. */
const ELSEWHERE = { "https://github.com/madsmtm/objc2": join(folder, "LICENSE-objc2") };
const LICENCE_FILE = /^(?:licen[sc]e|copying|copyright|notice|unlicense)/iu;

/** rustup may not have been told to change the PATH. */
function cargo(...args) {
  const own = join(homedir(), ".cargo", "bin", "cargo");
  return execFileSync(existsSync(own) ? own : "cargo", args, { cwd: folder, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 });
}

/** What is linked in, from the program down: not what only builds or tests it. */
function linked() {
  const host = `${process.arch === "arm64" ? "aarch64" : "x86_64"}-apple-darwin`;
  const { packages, resolve } = JSON.parse(cargo("metadata", "--format-version", "1", "--locked", "--filter-platform", host));
  const nodes = new Map(resolve.nodes.map((node) => [node.id, node]));
  const seen = new Set([resolve.root]);
  for (const id of seen) {
    for (const dep of nodes.get(id).deps) {
      if (dep.dep_kinds.some(({ kind }) => kind === null)) seen.add(dep.pkg);
    }
  }
  return packages.filter(({ id }) => seen.has(id));
}

function licences() {
  const release = process.env.CHIPPER_VERSION ? `v${process.env.CHIPPER_VERSION}` : "main";
  /** Many share a text word for word: it is written once. */
  const texts = new Map();
  const list = linked().map(({ name, version, license, repository, manifest_path: manifest }) => {
    if (!license) {
      throw new Error(`${name} names no licence`);
    }
    const from = dirname(manifest);
    const own = readdirSync(from).filter((entry) => LICENCE_FILE.test(entry)).map((file) => join(from, file));
    const files = own.length > 0 ? own : [ELSEWHERE[repository]];
    if (files[0] === undefined) {
      throw new Error(`${name} comes without the text of its licence`);
    }
    for (const file of files) {
      const text = readFileSync(file, "utf8").trim();
      texts.set(text, [...(texts.get(text) ?? []), name]);
    }
    return `${name} ${version} (${license}) ${repository ?? ""}`.trim();
  });
  return [
    "chipper-passkey, the program Chipper Browser uses for passkeys on a phone, holds the works below.",
    `Its source, theirs as changed, and how to build it again: https://github.com/MandaNyAina/Chipper-Browser/tree/${release}/passkey-helper`,
    "Public Suffix List (MPL-2.0) https://publicsuffix.org/list/",
    ...list,
    ...[...texts].map(([text, names]) => `${"-".repeat(80)}\n${names.join(", ")}\n\n${text}`),
  ].join("\n\n");
}

/** The two files the app ships. */
export function buildHelper() {
  cargo("build", "--release", "--locked");
  const program = join(target, "chipper-passkey");
  const notices = join(target, "chipper-passkey-LICENSES.txt");
  writeFileSync(notices, `${licences()}\n`);
  return [program, notices];
}

/** Throws unless `program` starts and answers. Nothing is asked of Bluetooth. */
export function checkHelper(program) {
  const answer = execFileSync(program, { input: "{}\n", env: {}, encoding: "utf8", timeout: 10_000 });
  if (JSON.parse(answer).reason !== "invalid") {
    throw new Error("the passkey helper does not answer");
  }
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  if (process.argv[2] === "test") {
    process.stdout.write(cargo("test", "--locked"));
  } else {
    const [program] = buildHelper();
    checkHelper(program);
    console.log(program);
  }
}
