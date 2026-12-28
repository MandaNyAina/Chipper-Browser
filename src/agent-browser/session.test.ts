import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({}));

import { LibraryStore } from "../main/stores/library-store";
import { FIRST_SIZE, Notes, type PreviewDeps, PreviewSession } from "./session";

function setUp() {
  const notes = new Notes();
  const resize = vi.fn(() => Promise.resolve());
  const open = vi.fn(() => {
    throw new Error("no page in this test");
  });
  const deps: PreviewDeps = {
    launch: { title: "t", profile: "/nowhere", preview: "http://127.0.0.1:4173", resources: [], exports: "/nowhere/tests" },
    accounts: new Map([["client.password", "hunter22"]]),
    library: new LibraryStore("/nowhere", { forPreview: true }),
    notes,
    tabs: { open, resize },
    changed: vi.fn(),
  };
  return { notes, resize, session: new PreviewSession(deps) };
}

describe("PreviewSession", () => {
  it("resizes the page only when the size changes", async () => {
    const { session, resize } = setUp();
    await session.call(1, { kind: "set_viewport", size: FIRST_SIZE });
    expect(resize).not.toHaveBeenCalled();
    const { ok, content } = await session.call(2, { kind: "set_viewport", size: { width: 390, height: 844 } });
    expect(ok).toBe(true);
    expect(content).toContain("390 wide and 844 high");
    expect(resize).toHaveBeenCalledExactlyOnceWith({ width: 390, height: 844 });
  });

  it("refuses an account that was not given", async () => {
    const { ok, content } = await setUp().session.call(1, { kind: "fill_account", ref: "e1", name: "admin.password" });
    expect(ok).toBe(false);
    expect(content).toContain("no value");
  });

  it("tells what the pages did with the next answer, once, without a value of an account", async () => {
    const { session, notes } = setUp();
    notes.dialog({ type: "confirm", message: "Is it hunter22?" });
    const first = await session.call(1, { kind: "set_viewport", size: FIRST_SIZE });
    expect(first.content).toContain('dialog (confirm), which was accepted: "Is it [account: client.password]?"');
    expect((await session.call(2, { kind: "set_viewport", size: FIRST_SIZE })).content).not.toContain("dialog");
  });
});

describe("Notes", () => {
  it("only names the site of a request, does not repeat itself, and has an end", () => {
    const notes = new Notes();
    notes.refused("https://a.example/path?token=x", false);
    notes.refused("https://a.example/other", false);
    expect(notes.take()).toEqual(["The page asked https://a.example for something, which this browser does not reach: it was refused."]);
    for (let index = 0; index < 13; index++) {
      notes.add(String(index));
    }
    expect(notes.take()).toHaveLength(11);
    expect(notes.take()).toEqual([]);
  });

  it("says that a prompt was refused", () => {
    const notes = new Notes();
    notes.dialog({ type: "prompt", message: "Name?" });
    expect(notes.take()[0]).toContain("refused");
  });
});
