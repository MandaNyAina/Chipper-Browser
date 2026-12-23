import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApprovalRule } from "../../shared/agent-types";
import { ApprovalError, ApprovalStore } from "./approval-store";

const save: ApprovalRule = {
  id: "1",
  kind: "click",
  reason: "write",
  origin: "https://admin.shopify.com",
  path: "/products/1",
  role: "button",
  name: "Save",
  maxAmount: null,
  accounts: [],
  pin: null,
  covers: "",
  request: null,
  createdAt: "2026-12-22T10:00:00.000Z",
};
const buy: ApprovalRule = { ...save, id: "2", reason: "purchase", name: "Buy", maxAmount: { value: 50, currency: "EUR" } };

const HASH = "0123456789abcdef".repeat(4);
const send: ApprovalRule = {
  ...save, id: "4", kind: "request", path: "", role: "", name: "",
  request: { method: "POST", address: "https://api.shopify.com/a?b=", operation: "mutation A", variable: ["/query/0", "/body/note"], labels: ["b", "note"], unseen: [HASH], fingerprint: HASH },
};
const typed: ApprovalRule = { ...save, id: "5", kind: "type", role: "textbox", name: "City", pin: HASH, covers: "Typing" };
const leave: ApprovalRule = { ...save, id: "6", kind: "open_url", reason: "leaves-account", role: "", name: "", accounts: ["https://a.example"] };
const note: ApprovalRule = { ...save, id: "7", kind: "remember", reason: "memory", origin: "", path: "", role: "", name: "", pin: HASH };

let root: string;
let dir: string;
let file: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "chipper-approvals-"));
  dir = join(root, "agent");
  file = join(dir, "approvals.json");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function open(): Promise<ApprovalStore> {
  const store = new ApprovalStore(dir);
  await store.load();
  return store;
}

async function seed(content: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFile(file, content);
}

describe("ApprovalStore", () => {
  it("a request rule from before allows no secret the page was not seen sending", async () => {
    const request = { ...send.request, unseen: undefined }; // Not written at all.
    await seed(JSON.stringify([{ ...send, request }]));
    expect((await open()).list()).toEqual([{ ...send, request: { ...send.request, unseen: [] } }]);
    for (const wrong of [{ ...send, path: "a" }, { ...send, request: { ...send.request, unseen: ["/body/a"] } }]) {
      await seed(JSON.stringify([wrong]));
      expect((await open()).lockedReason).not.toBeNull();
    }
  });

  it("keeps rules across a restart, in a private file", async () => {
    const store = await open();
    expect(store.list()).toEqual([]);
    await Promise.all([store.add(save), store.add(buy)]);
    expect((await open()).list()).toEqual([save, buy]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });

  it("keeps a rule of every kind, a purchase without a maximum included", async () => {
    const store = await open();
    const all = [send, { ...send, id: "8", path: "/a?b=1", pin: HASH }, typed, leave, note, { ...buy, maxAmount: null }];
    for (const rule of all) {
      await store.add(rule);
    }
    expect((await open()).list()).toEqual(all);
  });

  it("an old file, which knows nothing of requests, still loads", async () => {
    const { id, kind, reason, origin, path, role, name, maxAmount, createdAt } = save;
    await seed(JSON.stringify([{ id, kind, reason, origin, path, role, name, maxAmount, createdAt }]));
    const store = await open();
    expect(store.lockedReason).toBeNull();
    expect(store.list()).toEqual([save]);
  });

  it("the same request with other fields that may change is another rule", async () => {
    const store = await open();
    await store.add(send);
    await store.add({ ...send, id: "8" });
    await store.add({ ...send, id: "9", request: send.request && { ...send.request, variable: [], labels: [], fingerprint: HASH.replaceAll("0", "1") } });
    expect(store.list().map(({ id }) => id)).toEqual(["8", "9"]);
  });

  it("revokes a rule", async () => {
    const store = await open();
    await store.add(save);
    await store.add(buy);
    await store.remove("1");
    await store.remove("unknown");
    expect(store.list()).toEqual([buy]);
    expect((await open()).list()).toEqual([buy]);
  });

  it("a new maximum replaces the old one instead of adding to it", async () => {
    const store = await open();
    await store.add(buy);
    const lower = { ...buy, id: "3", maxAmount: { value: 5, currency: "EUR" } };
    await store.add(lower);
    expect(store.list()).toEqual([lower]);
  });

  it("refuses edits before it is loaded", async () => {
    await expect(new ApprovalStore(dir).add(save)).rejects.toThrow(ApprovalError);
  });

  it.each([
    ["broken JSON", "{"],
    ["another shape", "{}"],
    ["a rule that lifts the leak protection for no account", JSON.stringify([{ ...save, reason: "leaves-account" }])],
    ["accounts for another reason", JSON.stringify([{ ...save, accounts: ["https://a.example"] }])],
    ["a composed address rule", JSON.stringify([{ ...save, reason: "composed-url" }])],
    ["a memory rule", JSON.stringify([{ ...save, kind: "remember" }])],
    ["a typing rule", JSON.stringify([{ ...save, kind: "type" }])],
    ["a drop-down rule", JSON.stringify([{ ...save, kind: "select" }])],
    ["a purchase that does not tell its maximum", JSON.stringify([{ ...buy, maxAmount: undefined }])],
    ["a note without its hash", JSON.stringify([{ ...note, pin: null }])],
    ["a hash that is none", JSON.stringify([{ ...typed, pin: "0" }])],
    ["a request without its part", JSON.stringify([{ ...send, request: null }])],
    ["a request part on a click", JSON.stringify([{ ...save, request: send.request }])],
    ["a request with an unknown method", JSON.stringify([{ ...send, request: { ...send.request, method: "TRACE" } }])],
    ["a request without its fingerprint", JSON.stringify([{ ...send, request: { ...send.request, fingerprint: undefined } }])],
    ["a header that may change", JSON.stringify([{ ...send, request: { ...send.request, variable: ["/headers/x", "/body/a"] } }])],
    ["fields that are not all named", JSON.stringify([{ ...send, request: { ...send.request, labels: [] } }])],
    ["a request reason on a click", JSON.stringify([{ ...save, reason: "unseen-request" }])],
    ["a purchase with a text maximum", JSON.stringify([{ ...buy, maxAmount: { value: "50", currency: "EUR" } }])],
    ["an origin with a path", JSON.stringify([{ ...save, origin: "https://a.com/x" }])],
    ["an inherited name as a kind", JSON.stringify([{ ...save, kind: "toString" }])],
    ["one bad rule among good ones", JSON.stringify([save, { ...buy, name: 1 }])],
    ["two rules with one id", JSON.stringify([save, { ...buy, id: "1" }])],
    ["a file over the limit", `[]${" ".repeat(1024 * 1024)}`],
  ])("locks on %s, allows nothing and leaves the file alone", async (_name, content) => {
    await seed(content);
    const store = await open();
    expect(store.list()).toEqual([]);
    expect(store.lockedReason).not.toBeNull();
    await expect(store.add(save)).rejects.toThrow(ApprovalError);
    await expect(store.remove("1")).rejects.toThrow(ApprovalError);
    expect(await readFile(file, "utf8")).toBe(content);
  });

  it("refuses a rule it could not read back", async () => {
    const store = await open();
    await expect(store.add({ ...save, reason: "leaves-account" })).rejects.toThrow(ApprovalError);
    await expect(store.add({ ...save, name: "x".repeat(5000) })).rejects.toThrow(ApprovalError);
    expect(store.list()).toEqual([]);
  });

  it("stops at the file's size limit and still loads", async () => {
    const rules = Array.from({ length: 500 }, (_, i) => ({ ...save, id: String(i), path: `/${String(i)}` }));
    await seed(JSON.stringify(rules));
    const store = await open();
    expect(store.list()).toHaveLength(500);
    await expect(store.add({ ...save, id: "new" })).rejects.toThrow("too many");
    expect((await open()).list()).toHaveLength(500);
  });

  it("a failed write changes nothing", async () => {
    const store = await open();
    await writeFile(dir, "a file where the folder should be");
    await expect(store.add(save)).rejects.toThrow(ApprovalError);
    expect(store.list()).toEqual([]);
  });

  it("keeps its own copy of a rule", async () => {
    const store = await open();
    const mutable = { ...buy, maxAmount: { value: 50, currency: "EUR" } };
    await store.add(mutable);
    mutable.maxAmount.value = 9999;
    expect(store.list()[0]?.maxAmount?.value).toBe(50);
  });
});
