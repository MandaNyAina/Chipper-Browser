/**
 * The network of Chipper Agent Browser: closed, but for the preview, and for files of the origins it
 * was given. Three barriers, each on its own: names that do not resolve, a filter on every request,
 * and a proxy that does not exist for all the rest, which WebRTC over TCP does not get around. Pure.
 */

import type { PreviewLaunch } from "./preview-launch";

type Open = Pick<PreviewLaunch, "preview" | "resources">;

export interface PreviewRequest {
  readonly url: string;
  readonly method: string;
  /** As Electron names it, such as `mainFrame`, `xhr` or `webSocket`. */
  readonly resourceType: string;
}

const DOCUMENTS: ReadonlySet<string> = new Set(["mainFrame", "subFrame", "object"]);
/** What never leaves the page. */
const INSIDE: ReadonlySet<string> = new Set(["data:", "blob:", "about:"]);

/** Whether a request may leave. On doubt it may not. */
export function mayLeave({ url, method, resourceType }: PreviewRequest, { preview, resources }: Open): boolean {
  if (!URL.canParse(url)) {
    return false;
  }
  const { protocol, host, origin, username, password } = new URL(url);
  if (INSIDE.has(protocol)) {
    return true;
  }
  if (username !== "" || password !== "") {
    return false;
  }
  if (origin === preview || (protocol === "ws:" && `http://${host}` === preview)) {
    return true;
  }
  return resources.includes(origin) && (method === "GET" || method === "HEAD") && !DOCUMENTS.has(resourceType);
}

/** For `host-resolver-rules`: names and addresses alike. */
export function resolverRules({ resources }: Open): string {
  const hosts = ["127.0.0.1", ...resources.map((one) => new URL(one).hostname)];
  return ["MAP * ~NOTFOUND", ...new Set(hosts.map((host) => `EXCLUDE ${host}`))].join(" , ");
}

/** A proxy on a port where nothing listens, for all but what is open. `<-loopback>`: this computer too. */
export function deadProxy({ preview, resources }: Open): { readonly proxyRules: string; readonly proxyBypassRules: string } {
  const open = [new URL(preview).host, ...resources.map((one) => `${new URL(one).hostname}:${new URL(one).port || "443"}`)];
  return { proxyRules: "http://127.0.0.1:1", proxyBypassRules: ["<-loopback>", ...open].join(";") };
}
