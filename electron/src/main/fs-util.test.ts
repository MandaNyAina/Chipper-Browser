import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileTooLargeError,
  InvalidTextError,
  backUp,
  copyBackUp,
  describeError,
  errorCode,
  readCapped,
  readCappedBuffer,
  writeAtomic,
} from "./fs-util";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "chipper-fs-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("writeAtomic", () => {
  it("writes the file with mode 0600 and creates its folder with mode 0700", async () => {
    const file = join(dir, "sub", "data.json");
    await writeAtomic(file, "hello");
    expect(await readFile(file, "utf8")).toBe("hello");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "sub"))).mode & 0o777).toBe(0o700);
  });

  it("writes raw bytes unchanged", async () => {
    const file = join(dir, "cache.bin");
    const bytes = Uint8Array.of(0, 255, 1, 254);
    await writeAtomic(file, bytes);
    expect(new Uint8Array(await readFile(file))).toEqual(bytes);
  });

  it("replaces an existing file and leaves no temporary file", async () => {
    const file = join(dir, "data.json");
    await writeFile(file, "old");
    await writeAtomic(file, "new");
    expect(await readFile(file, "utf8")).toBe("new");
    expect(await readdir(dir)).toEqual(["data.json"]);
  });

  it("removes its temporary file when the rename fails", async () => {
    const target = join(dir, "target");
    await mkdir(target);
    await expect(writeAtomic(target, "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["target"]);
  });
});

describe("readCapped", () => {
  it("returns null for a missing file", async () => {
    expect(await readCapped(join(dir, "none"), 10)).toBeNull();
    expect(await readCappedBuffer(join(dir, "none"), 10)).toBeNull();
  });

  it("reads a file at the cap and refuses one over it", async () => {
    const file = join(dir, "f");
    await writeFile(file, "12345");
    expect(await readCapped(file, 5)).toBe("12345");
    await expect(readCapped(file, 4)).rejects.toBeInstanceOf(FileTooLargeError);
  });

  it("does not put a path in the error message", async () => {
    const file = join(dir, "f");
    await writeFile(file, "12345");
    await expect(readCapped(file, 1)).rejects.toThrow(/^file is larger than 1 bytes$/u);
  });

  it("refuses invalid UTF-8 instead of decoding it lossily", async () => {
    const file = join(dir, "f");
    await writeFile(file, Buffer.from([0x61, 0xff, 0x62]));
    await expect(readCapped(file, 10)).rejects.toBeInstanceOf(InvalidTextError);
    expect((await readCappedBuffer(file, 10))?.length).toBe(3);
  });

  it("throws for a path that is not a file", async () => {
    await expect(readCapped(dir, 10)).rejects.toThrow();
  });
});

describe("backUp", () => {
  it("moves the file to .bak, then .bak.1, never replacing a backup", async () => {
    const file = join(dir, "f");
    await writeFile(file, "one");
    expect(await backUp(file)).toBe(`${file}.bak`);
    await writeFile(file, "two");
    expect(await backUp(file)).toBe(`${file}.bak.1`);
    expect(await readFile(`${file}.bak`, "utf8")).toBe("one");
    expect(await readFile(`${file}.bak.1`, "utf8")).toBe("two");
    expect(await readdir(dir)).not.toContain("f");
  });

  it("copyBackUp keeps the original in place", async () => {
    const file = join(dir, "f");
    await writeFile(file, "one");
    await copyBackUp(file);
    expect(await readFile(file, "utf8")).toBe("one");
    expect(await readFile(`${file}.bak`, "utf8")).toBe("one");
  });
});

describe("error descriptions for the log", () => {
  it("errorCode gives the system code, else the class name", () => {
    expect(errorCode(Object.assign(new Error("x"), { code: "EACCES" }))).toBe("EACCES");
    expect(errorCode(new TypeError("x"))).toBe("TypeError");
    expect(errorCode("text")).toBe("unknown");
  });

  it("describeError hides paths and URLs", () => {
    const error = Object.assign(new Error("EACCES: permission denied, open '/Users/jane/Library/x.json' at https://a.example/p"), {
      code: "EACCES",
    });
    const text = describeError(error);
    expect(text).toContain("EACCES");
    expect(text).not.toContain("jane");
    expect(text).not.toContain("a.example");
  });
});
