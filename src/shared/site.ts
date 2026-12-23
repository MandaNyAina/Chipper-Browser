/** Whether two origins are of one site, as a person would say: `shop.example.com` and `api.example.com`. Pure. */

import { parse } from "tldts";

/** The domain somebody registered. `null`: an IP address, a name of this network, or a suffix that is not known. */
function registeredDomain(host: string): string | null {
  // With the private suffixes: each host of `github.io` is somebody else's.
  const { domain, isIcann, isPrivate } = parse(host, { allowPrivateDomains: true });
  return isIcann === true || isPrivate === true ? domain : null;
}

/** Whether a value of the origin `from` may be said to stay on its own site at `to`. */
export function isOwnSite(from: string, to: string): boolean {
  if (!URL.canParse(from) || !URL.canParse(to)) {
    return false;
  }
  const [source, destination] = [new URL(from), new URL(to)];
  if (source.origin === destination.origin) {
    return source.origin !== "null";
  }
  const domain = registeredDomain(source.hostname);
  // Without encryption anybody on the way could read it.
  return destination.protocol === "https:" && domain !== null && domain === registeredDomain(destination.hostname);
}
