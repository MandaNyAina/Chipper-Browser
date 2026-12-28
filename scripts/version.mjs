// The version of the next release: `node scripts/version.mjs` prints it, or nothing when this commit
// already has one. It is the higher of package.json's (raise it by hand for a new major) and the last
// tag's raised by what was merged since: a `feat` raises the minor, anything else the patch.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const parse = (text) => /^v?(\d+)\.(\d+)\.(\d+)$/u.exec(text)?.slice(1).map(Number);
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** `subjects`: the first line of every commit since the last tag. */
export function nextVersion(tags, floor, subjects) {
  const lowest = parse(floor);
  if (lowest === undefined) {
    throw new Error(`package.json has no plain version: ${floor}`);
  }
  const last = tags.map(parse).filter((version) => version !== undefined).sort(compare).at(-1);
  if (last === undefined) {
    return lowest.join(".");
  }
  const [major, minor, patch] = last;
  const raised = subjects.some((subject) => /^feat(\([^)]*\))?!?:/iu.test(subject)) ? [major, minor + 1, 0] : [major, minor, patch + 1];
  return (compare(lowest, raised) > 0 ? lowest : raised).join(".");
}

if (process.argv[1] === import.meta.filename) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).split("\n").filter((line) => line !== "");
  const isRelease = (tag) => parse(tag) !== undefined && tag.startsWith("v");
  if (!git("tag", "--points-at", "HEAD").some(isRelease)) {
    const tags = git("tag", "--list", "v*").filter(isRelease);
    const last = [...tags].sort((a, b) => compare(parse(a), parse(b))).at(-1);
    const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8"));
    console.log(nextVersion(tags, version, last === undefined ? [] : git("log", "--format=%s", `${last}..HEAD`)));
  }
}
