/**
 * Downloads with a time limit and a size limit, shared by the favicon fetch and the ad lists.
 *
 * The size is enforced twice: `Content-Length` is checked before the body is read, and the
 * body stream is counted while it is read and aborted at the cap (a server can lie about, or
 * omit, the length).
 */

/** Raised when a download is refused or fails. The message never contains the URL. */
export class DownloadError extends Error {
  /** The HTTP status that was refused, when it was one. */
  readonly status?: number;

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options);
    if (options?.status !== undefined) {
      this.status = options.status;
    }
    this.name = "DownloadError";
  }
}

/** The part of `fetch` we use (also what `electron.net.fetch` provides). */
export type FetchFunction = (url: string, init?: { signal?: AbortSignal; credentials?: "omit"; referrerPolicy?: "no-referrer"; headers?: Record<string, string>; redirect?: "error" }) => Promise<Response>;

/** Limits of one download. */
export interface DownloadLimits {
  /** Most body bytes accepted. */
  readonly maxBytes: number;
  /** Sent with the request, such as the key of the API asked. */
  readonly headers?: Readonly<Record<string, string>>;
  /** `"error"`: a redirect fails, so the headers never go to another host. */
  readonly redirect?: "error";
  /** Time allowed for the whole download (headers and body), in milliseconds. */
  readonly timeoutMs: number;
  /**
   * Whether the URL the answer finally came from is acceptable. A redirect is followed by the
   * fetch itself, so this is how a hop to `http:` or to a local address is noticed: the body
   * is then dropped unread.
   */
  readonly acceptFinalUrl?: (url: string) => boolean;
}

/** Downloads `url` (no credentials) and returns the body, or throws {@link DownloadError}. */
export async function fetchCapped(fetchImpl: FetchFunction, url: string, limits: DownloadLimits): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, limits.timeoutMs);
  try {
    // No cookies and no Referer: a download (a list, an icon) says nothing about the user.
    const response = await fetchImpl(url, { credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal,
      ...(limits.headers === undefined ? {} : { headers: { ...limits.headers } }),
      ...(limits.redirect === undefined ? {} : { redirect: limits.redirect }),
    });
    if (response.url !== "" && limits.acceptFinalUrl?.(response.url) === false) {
      await response.body?.cancel().catch(() => undefined);
      throw new DownloadError("the download was redirected somewhere not allowed");
    }
    if (!response.ok) {
      throw new DownloadError(`the server answered ${String(response.status)}`, { status: response.status });
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > limits.maxBytes) {
      throw new DownloadError("the download is too large");
    }
    return await readBody(response, limits.maxBytes, controller);
  } catch (error) {
    if (error instanceof DownloadError) {
      throw error;
    }
    throw new DownloadError(controller.signal.aborted ? "the download timed out or was aborted" : "the download failed", {
      cause: error,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function readBody(response: Response, maxBytes: number, controller: AbortController): Promise<Buffer> {
  if (response.body === null) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      return Buffer.concat(chunks, total);
    }
    total += value.length;
    if (total > maxBytes) {
      controller.abort();
      await reader.cancel().catch(() => undefined);
      throw new DownloadError("the download is too large");
    }
    chunks.push(value);
  }
}
