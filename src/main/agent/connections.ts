/**
 * Makes the browser open new connections. When one that was used before is lost with no answer, Chromium
 * sends the request again by itself, a POST included, and DevTools does not see the second one. On a new
 * connection it does not.
 */

import type { Session } from "electron";

/** Two that Chromium never offers (no encryption at all): refusing one or the other changes nothing. */
const NEVER_OFFERED = [0x0001, 0x0002] as const;
const refused = new WeakMap<Session, number>();

/**
 * From when it settles, no idle connection is used again. Those in use end what they do. Any change of the TLS
 * settings does it, while `closeAllConnections` would also cut what the user's other tabs are sending.
 */
export async function renewConnections(session: Session): Promise<void> {
  // Another value than the last one, or nothing would change.
  const next = refused.get(session) === NEVER_OFFERED[0] ? NEVER_OFFERED[1] : NEVER_OFFERED[0];
  refused.set(session, next);
  session.setSSLConfig({ disabledCipherSuites: [next] });
  // An answer of the network process: it has taken the settings by then.
  await session.cookies.get({ name: "chipper" });
}
