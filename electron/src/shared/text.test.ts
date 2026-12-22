import { describe, expect, it } from "vitest";
import { clipText, plainWords } from "./text";

describe("clipText", () => {
  it("leaves a short text alone and cuts a long one", () => {
    expect(clipText("abc", 5)).toBe("abc");
    expect(clipText("abcdef", 3)).toBe("abc");
  });

  it("never cuts an emoji in half", () => {
    expect(clipText("a😀😀", 2)).toBe("a😀");
  });

  it("bounds what a page can push to the toolbar as its title", () => {
    expect(clipText("x".repeat(5_000_000), 500)).toHaveLength(500);
  });
});

describe("plainWords", () => {
  it("sees through accents, case, width and invisible characters", () => {
    expect(plainWords("Se D\u00e9sabonner_2")).toEqual(["se", "desabonner", "2"]);
    expect(plainWords("D\u200bel\u00adete \uff22\uff35\uff39")).toEqual(["delete", "buy"]);
    expect(plainWords(" - ")).toEqual([]);
  });
});
