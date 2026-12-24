import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeExport } from "./export";

let work: string;
let profile: string;
let folder: string;

beforeEach(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), "chipper-export-")));
  profile = join(work, "profile");
  folder = join(work, "tests");
  await mkdir(join(profile, "library", "exports"), { recursive: true });
  await mkdir(folder);
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const write = (to: string, code = "code"): Promise<string> => writeExport(to, "cart", code, profile);

describe("writeExport", () => {
  it("writes a private .spec.ts file, and nothing else", async () => {
    const path = await write(folder);
    expect(path).toBe(join(folder, "cart.spec.ts"));
    expect(await readFile(path, "utf8")).toBe("code");
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(folder)).toEqual(["cart.spec.ts"]);
  });

  it("never overwrites, a dangling link included", async () => {
    await writeFile(join(folder, "cart.spec.ts"), "mine");
    await symlink(join(work, "nowhere"), join(folder, "cart-2.spec.ts"));
    expect(await write(folder)).toBe(join(folder, "cart-3.spec.ts"));
    expect(await readFile(join(folder, "cart.spec.ts"), "utf8")).toBe("mine");
    await expect(readFile(join(work, "nowhere"))).rejects.toThrow();
  });

  it("refuses a folder that is missing, a file, or reached through a link", async () => {
    await writeFile(join(work, "file"), "");
    await symlink(folder, join(work, "link"));
    await mkdir(join(folder, "sub"));
    await expect(write(join(work, "absent"))).rejects.toThrow("does not exist");
    await expect(write(join(work, "file"))).rejects.toThrow("not a folder");
    await expect(write(join(work, "link"))).rejects.toThrow("link");
    await expect(write(join(work, "link", "sub"))).rejects.toThrow("link");
    await expect(write("relative")).rejects.toThrow("full path");
    await expect(write(`${folder}/../profile`)).rejects.toThrow("full path");
  });

  it("refuses the profile and everything in it, however it is spelled", async () => {
    for (const inside of [profile, join(profile, "library", "exports")]) {
      await expect(write(inside)).rejects.toThrow("profile");
    }
    // The disk of macOS does not tell capitals apart: the same folder under another spelling.
    const other = join(work, "PROFILE");
    if ((await lstat(other).catch(() => null)) !== null) {
      await expect(write(other)).rejects.toThrow();
    }
    expect(await readdir(join(profile, "library", "exports"))).toEqual([]);
  });
});
