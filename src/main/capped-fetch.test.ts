import { describe, expect, it } from "vitest";
import { DownloadError, fetchCapped, type FetchFunction } from "./capped-fetch";

const limits = { maxBytes: 10, timeoutMs: 200 };

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

const answer =
  (make: () => Response): FetchFunction =>
  () =>
    Promise.resolve(make());

describe("fetchCapped", () => {
  it("returns the body of an answer within the cap", async () => {
    const body = await fetchCapped(answer(() => new Response("hello")), "https://a.example/", limits);
    expect(body.toString("utf8")).toBe("hello");
  });

  it("refuses a declared length over the cap without reading the body", async () => {
    let read = false;
    const response = new Response(
      new ReadableStream(
        {
          pull() {
            read = true;
          },
        },
        { highWaterMark: 0 },
      ),
      { headers: { "content-length": "11" } },
    );
    await expect(fetchCapped(answer(() => response), "https://a.example/", limits)).rejects.toBeInstanceOf(DownloadError);
    expect(read).toBe(false);
  });

  it("stops reading a body that is bigger than it declared (or declared nothing)", async () => {
    const big = (): Response => new Response(streamOf(new Uint8Array(6), new Uint8Array(6)));
    await expect(fetchCapped(answer(big), "https://a.example/", limits)).rejects.toThrow("too large");
  });

  it("refuses an error status", async () => {
    await expect(fetchCapped(answer(() => new Response("no", { status: 503 })), "https://a.example/", limits)).rejects.toThrow("503");
  });

  it("gives up on a server that never answers, and the message has no URL", async () => {
    const hang: FetchFunction = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted https://secret.example/"));
        });
      });
    const failure = await fetchCapped(hang, "https://secret.example/", { maxBytes: 10, timeoutMs: 20 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DownloadError);
    expect((failure as Error).message).not.toContain("secret.example");
  });
});

describe("fetchCapped privacy and redirects", () => {
  it("sends no credentials and no referrer", async () => {
    let init: Parameters<FetchFunction>[1];
    await fetchCapped(
      (_url, options) => {
        init = options;
        return Promise.resolve(new Response("x"));
      },
      "https://a.example/",
      limits,
    );
    expect(init).toMatchObject({ credentials: "omit", referrerPolicy: "no-referrer" });
  });

  it("drops an answer that came from a place the caller does not accept (a redirect)", async () => {
    const redirected = (): Response => {
      const response = new Response("secret");
      Object.defineProperty(response, "url", { value: "http://192.168.0.1/admin" });
      return response;
    };
    await expect(
      fetchCapped(answer(redirected), "https://a.example/", { ...limits, acceptFinalUrl: (url) => url.startsWith("https://") }),
    ).rejects.toThrow("redirected");
  });
});
