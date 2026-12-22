/**
 * Name resolution settings.
 *
 * Some resolvers (a home router, an ISP) fail to resolve domains that other resolvers answer
 * fine, and then a streaming player's own host or its CDN host "does not exist" for this
 * browser while it plays in another one. Chromium can ask a DNS-over-HTTPS server instead, and
 * fall back to the system resolver when that server cannot be reached.
 *
 * Trade-off, stated here so it is a decision and not a surprise: with this on, the host names
 * of the sites you visit are sent (encrypted) to the DNS-over-HTTPS provider instead of only to
 * your system resolver. Page content, history and bookmarks are never sent.
 */

/** The DNS-over-HTTPS server used when none is configured. */
export const DEFAULT_DOH_TEMPLATE = "https://cloudflare-dns.com/dns-query";

/** What `app.configureHostResolver` takes. */
export interface HostResolverOptions {
  readonly enableBuiltInResolver: boolean;
  readonly secureDnsMode: "automatic" | "secure" | "off";
  readonly secureDnsServers: readonly string[];
}

/** Whether `template` is a usable DNS-over-HTTPS URL template: HTTPS only, with a host. */
export function isDohTemplate(template: string): boolean {
  try {
    const url = new URL(template);
    return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "";
  } catch {
    return false;
  }
}

/**
 * The resolver options. `automatic` asks the DNS-over-HTTPS server first and uses the system
 * resolver when that server is unreachable, so a network that blocks it still browses.
 * An unusable template is ignored (the default is used), never passed on.
 */
export function secureDnsOptions(template: string = DEFAULT_DOH_TEMPLATE): HostResolverOptions {
  return {
    enableBuiltInResolver: true,
    secureDnsMode: "automatic",
    secureDnsServers: [isDohTemplate(template) ? template : DEFAULT_DOH_TEMPLATE],
  };
}
