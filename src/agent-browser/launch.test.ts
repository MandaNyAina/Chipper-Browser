import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LaunchError } from "../shared/preview-launch";
import { readLaunch } from "./launch";

let work = "";
let users = "";
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "chipper-launch-")));
  users = join(work, "Support", "Chipper");
  mkdirSync(users, { recursive: true });
  mkdirSync(join(work, "tests"));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function read(changes: object = {}, forbidden = [users]): ReturnType<typeof readLaunch> {
  const file = join(work, "launch.json");
  writeFileSync(file, JSON.stringify({ version: 1, title: "t", profile: join(work, "profile"), preview: "http://127.0.0.1:4173", resources: [], exports: join(work, "tests"), ...changes }));
  return readLaunch([file], forbidden);
}

describe("readLaunch", () => {
  it("makes the profile, for the user alone", () => {
    expect(read().profile).toBe(join(work, "profile"));
    expect(statSync(join(work, "profile")).mode & 0o777).toBe(0o700);
  });

  it.each([[[]], [["a", "b"]], [["--flag"]], [["/missing.json"]]])("refuses the arguments %j", (args) => {
    expect(() => readLaunch(args, [])).toThrow(LaunchError);
  });

  it("refuses a folder and a file that is too large", () => {
    expect(() => readLaunch([work], [])).toThrow(LaunchError);
    writeFileSync(join(work, "large.json"), " ".repeat(70_000));
    expect(() => readLaunch([join(work, "large.json")], [])).toThrow("too large");
  });

  it("refuses the user's profile, what holds it and what is in it, and makes nothing there", () => {
    symlinkSync(users, join(work, "link"));
    for (const profile of [users, join(users, "a", "b"), join(work, "Support"), join(work, "link"), join(work, "link", "a")]) {
      expect(() => read({ profile }), profile).toThrow("profile of Chipper Browser");
    }
    expect(existsSync(join(users, "a"))).toBe(false);
  });

  it("refuses the user's profile before it exists", () => {
    const later = join(work, "Support", "Chipper Browser");
    expect(() => read({ profile: later }, [later])).toThrow(LaunchError);
    expect(existsSync(later)).toBe(false);
  });

  it("refuses an export folder that is missing, a file, or a link", () => {
    symlinkSync(join(work, "tests"), join(work, "linked"));
    for (const name of ["missing", "launch.json", "linked"]) {
      expect(() => read({ exports: join(work, name) }), name).toThrow(LaunchError);
    }
  });
});
