import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchIcon, MAX_FAVICON_BYTES } from "./favicon-fetch";

const fetched = vi.hoisted(() => vi.fn<(url: string, init: unknown) => Promise<Response>>());
const image = vi.hoisted(() => ({ isEmpty: false }));

vi.mock("electron", () => ({
  net: { fetch: fetched },
  nativeImage: { createFromBuffer: () => ({ isEmpty: () => image.isEmpty, resize: () => ({ toPNG: () => Buffer.from("89504e470d0a1a0a00", "hex") }) }) },
}));

beforeEach(() => {
  image.isEmpty = false;
  fetched.mockReset().mockImplementation(() => Promise.resolve(new Response("icon")));
});

describe("a page's icon", () => {
  it("is downloaded without credentials and returned as a PNG data URL", async () => {
    expect(await fetchIcon("https://a.test/i.ico")).toBe(`data:image/png;base64,${Buffer.from("89504e470d0a1a0a00", "hex").toString("base64")}`);
    expect(fetched.mock.calls[0]?.[1]).toMatchObject({ credentials: "omit" });
  });

  it("is none when it is too large, is no image, or cannot be had", async () => {
    fetched.mockImplementation(() => Promise.resolve(new Response("x".repeat(MAX_FAVICON_BYTES + 1))));
    expect(await fetchIcon("https://a.test/i.ico")).toBeNull();
    fetched.mockImplementation(() => Promise.resolve(new Response("no", { status: 404 })));
    expect(await fetchIcon("https://a.test/i.ico")).toBeNull();
    fetched.mockImplementation(() => Promise.resolve(new Response("text")));
    image.isEmpty = true;
    expect(await fetchIcon("https://a.test/i.ico")).toBeNull();
  });
});
