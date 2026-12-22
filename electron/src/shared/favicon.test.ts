import { describe, expect, it } from "vitest";
import { MAX_ICON_CANDIDATES, MAX_ICON_PNG_BYTES, MAX_ICON_URL_BYTES, iconCandidates, pngDataUrl } from "./favicon";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const none = (): boolean => false;

describe("iconCandidates", () => {
  it("the https icons are listed in the page's order", () => {
    const urls = ["http://a.com/i.ico", "https://a.com/i.png", "https://a.com/j.png"];
    expect(iconCandidates(urls, none)).toEqual(["https://a.com/i.png", "https://a.com/j.png"]);
  });

  it("plain http, data: and userinfo icons are refused", () => {
    const urls = ["http://a.com/i.ico", "data:image/png;base64,AAAA", "https://u:p@a.com/i.png"];
    expect(iconCandidates(urls, none)).toEqual([]);
  });

  it("an icon of a listed site is not fetched", () => {
    const listed = (url: string): boolean => url.includes("ads.example");
    expect(iconCandidates(["https://ads.example/i.png", "https://ok.example/i.png"], listed)).toEqual(["https://ok.example/i.png"]);
  });

  it("an oversized icon URL is refused", () => {
    expect(iconCandidates([`https://a.com/${"x".repeat(MAX_ICON_URL_BYTES)}`], none)).toEqual([]);
  });

  it("something that is not a URL is skipped, not thrown on", () => {
    expect(iconCandidates(["not a url", "https://a.com/i.png"], none)).toEqual(["https://a.com/i.png"]);
  });

  it("no more than the cap are returned", () => {
    const urls = Array.from({ length: 10 }, (_, i) => `https://a.com/${String(i)}.png`);
    expect(iconCandidates(urls, none)).toHaveLength(MAX_ICON_CANDIDATES);
  });
});

describe("pngDataUrl", () => {
  it("a PNG becomes a base64 data URL, with padding for every remainder", () => {
    // 8 magic bytes + (extra + 1) zeros = 9, 10 and 11 bytes: remainders 0, 1 and 2 mod 3.
    for (const [extra, tail] of [
      [0, ""],
      [1, "=="],
      [2, "="],
    ] as const) {
      const png = Uint8Array.of(...PNG_MAGIC, ...new Array<number>(extra + 1).fill(0));
      const url = pngDataUrl(png);
      expect(url).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
      expect(url?.endsWith(tail)).toBe(true);
    }
    expect(pngDataUrl(Uint8Array.from(PNG_MAGIC))).toBe("data:image/png;base64,iVBORw0KGgo=");
  });

  it("something that is not a PNG, or is too big, is refused", () => {
    expect(pngDataUrl(new TextEncoder().encode("GIF89a"))).toBeNull();
    const big = new Uint8Array(MAX_ICON_PNG_BYTES + 1);
    big.set(PNG_MAGIC);
    expect(pngDataUrl(big)).toBeNull();
  });
});
