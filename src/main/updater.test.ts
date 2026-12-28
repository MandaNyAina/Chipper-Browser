import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UpdateView } from "../shared/update";
import type { FetchFunction } from "./capped-fetch";
import { STALL_MS, Updater } from "./updater";

const FEED = "https://github.com/o/r/releases";
const keys = generateKeyPairSync("ed25519");
const publicKey = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const content = Buffer.from("the new application");

function manifest(version: string, key = keys.privateKey): string {
  const file = { name: "app.zip", size: content.length, sha256: createHash("sha256").update(content).digest("hex") };
  const payload = Buffer.from(JSON.stringify({ version, files: { "darwin-arm64": file } }));
  return JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, key).toString("base64") });
}

interface Options {
  body?: () => BodyInit | null;
  description?: string;
  problem?: string | null;
  prepare?: () => Promise<() => void>;
}

function setup({ body = () => content, description = manifest("1.1.0"), problem = null, prepare }: Options = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), "chipper-updater-")), "update");
  const views: UpdateView[] = [];
  const notices: string[] = [];
  const calls: string[] = [];
  const asked: string[] = [];
  const fetch: FetchFunction = (url) => {
    asked.push(url);
    return Promise.resolve(new Response(url.endsWith("latest.json") ? description : body()));
  };
  let prepared = "";
  const updater = new Updater({
    source: { feed: FEED, publicKey },
    version: "1.0.0",
    target: "darwin-arm64",
    dir,
    fetch,
    installer: {
      problem: () => problem,
      prepare: prepare ?? ((file) => {
        prepared = readFileSync(file, "utf8");
        return Promise.resolve(() => void calls.push("apply"));
      }),
      cleanUp: () => Promise.resolve(),
    },
    changed: (view) => void views.push(view),
    notify: (text) => void notices.push(text),
    beforeQuit: () => {
      calls.push("save");
      return Promise.resolve();
    },
    quit: () => void calls.push("quit"),
    log: () => undefined,
  });
  return { updater, views, notices, calls, asked, dir, prepared: () => prepared };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a check", () => {
  it("shows a newer signed release", async () => {
    const { updater, asked } = setup();
    await updater.check();
    expect(updater.view).toEqual({ phase: "available", version: "1.1.0" });
    expect(asked).toEqual([`${FEED}/latest/download/latest.json`]);
  });

  it.each([
    ["the same version", manifest("1.0.0")],
    ["an older one", manifest("0.9.0")],
    ["another key", manifest("1.1.0", generateKeyPairSync("ed25519").privateKey)],
    ["a page of an error", "<html>"],
  ])("shows nothing for %s, and nothing can be installed", async (_name, description) => {
    const { updater, views, notices, asked } = setup({ description });
    await updater.check();
    await updater.install();
    expect(views).toEqual([]);
    expect(notices).toEqual([]);
    expect(asked).toHaveLength(1);
  });
});

describe("an install", () => {
  it("downloads, prepares, saves, quits, and only then replaces the app", async () => {
    const { updater, views, calls, prepared, asked } = setup();
    await updater.check();
    await updater.install();
    expect(asked[1]).toBe(`${FEED}/download/v1.1.0/app.zip`);
    expect(prepared()).toBe("the new application");
    expect(views.map(({ phase }) => phase)).toEqual(["available", "downloading", "downloading", "installing"]);
    expect(calls).toEqual(["save", "quit"]);
    updater.finish();
    updater.finish();
    expect(calls).toEqual(["save", "quit", "apply"]);
  });

  it("a second click, and a check, change nothing while it is on its way", async () => {
    const { updater, asked } = setup();
    await updater.check();
    await Promise.all([updater.install(), updater.install(), updater.check()]);
    expect(asked).toHaveLength(2);
  });

  it.each([
    ["changed", () => "the bad application"],
    ["cut short", () => "the new"],
    ["too long", () => "the new application and more"],
  ])("refuses a file that is %s, and the button comes back", async (_name, body) => {
    const { updater, notices, calls, dir } = setup({ body });
    await updater.check();
    await updater.install();
    expect(notices).toEqual([expect.stringContaining("not the one announced")]);
    expect(updater.view).toEqual({ phase: "available", version: "1.1.0" });
    expect(existsSync(dir)).toBe(false);
    updater.finish();
    expect(calls).toEqual([]);
  });

  it("says why, before any download, when the app cannot be replaced", async () => {
    const { updater, notices, asked } = setup({ problem: "Move it." });
    await updater.check();
    await updater.install();
    expect(notices).toEqual(["Move it."]);
    expect(asked).toHaveLength(1);
  });

  it("a failed preparation keeps the app, tells no path, and can be tried again", async () => {
    const { updater, notices, calls } = setup({ prepare: () => Promise.reject(new Error("ENOSPC /Users/someone")) });
    await updater.check();
    await updater.install();
    expect(notices).toEqual(["The update was not installed: something went wrong. Try again later."]);
    expect(calls).toEqual([]);
    expect(updater.view.phase).toBe("available");
  });

  it("gives up a download that stalls", async () => {
    const { updater, notices } = setup({ body: () => new ReadableStream({ start: (stream) => { stream.enqueue(content.subarray(0, 3)); } }) });
    await updater.check();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const installed = updater.install();
    await vi.waitFor(() => { expect(updater.view).toMatchObject({ phase: "downloading", percent: 15 }); });
    await vi.advanceTimersByTimeAsync(STALL_MS + 1);
    await installed;
    expect(notices).toEqual([expect.stringContaining("the download stopped")]);
  });
});
