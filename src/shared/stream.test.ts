import { describe, expect, it } from "vitest";
import { endOf, type StreamState } from "./stream";

const START = 1_000_000;
const options = { timeoutMs: 60_000, endMarker: "[DONE]" };
const open: StreamState = { startedAt: START, lastChunkAt: START + 500, isClosed: false, tail: "data: one" };

describe("endOf", () => {
  it("is over once the site closes it", () => {
    expect(endOf({ ...open, isClosed: true }, options, START + 600)).toBe("closed");
    expect(endOf({ ...open, isClosed: true, lastChunkAt: null, tail: "" }, options, START + 600)).toBe("closed");
  });

  it("is over at its marker, one that came in two chunks too", () => {
    const chunks = ["data: one\n\ndata: [DO", "NE]\n\n"];
    expect(endOf({ ...open, tail: chunks[0] ?? "" }, options, START + 600)).toBeNull();
    expect(endOf({ ...open, tail: chunks.join("") }, options, START + 600)).toBe("marker");
    expect(endOf({ ...open, tail: chunks.join("") }, { ...options, endMarker: null }, START + 600)).toBeNull();
  });

  it("is silent 3 seconds after the last chunk, and not before", () => {
    expect(endOf(open, options, START + 500 + 2999)).toBeNull();
    expect(endOf(open, options, START + 500 + 3000)).toBe("silent");
  });

  it("is not silent before the first chunk: a chat may think for a while", () => {
    expect(endOf({ ...open, lastChunkAt: null, tail: "" }, options, START + 10_000)).toBeNull();
  });

  it("ends at its time, with or without a chunk", () => {
    const late = { ...open, lastChunkAt: START + 59_000 };
    expect(endOf(late, options, START + 59_999)).toBeNull();
    expect(endOf(late, options, START + 60_000)).toBe("timeout");
    expect(endOf({ ...open, lastChunkAt: null }, options, START + 60_000)).toBe("timeout");
  });

  it("what is whole is never told as a part", () => {
    expect(endOf({ ...open, isClosed: true }, options, START + 90_000)).toBe("closed");
    expect(endOf({ ...open, tail: "[DONE]" }, options, START + 90_000)).toBe("marker");
  });
});
