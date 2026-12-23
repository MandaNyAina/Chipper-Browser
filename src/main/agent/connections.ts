/**
 * Makes the browser open new connections. When one that was used before is lost with no answer, Chromium
 * sends the request again by itself, a POST included, and DevTools does not see the second one. On a new
 * connection it does not.
 */

import type { Session } from "electron";

/** Two without encryption, which Chromium is not known to offer: refusing one or the other should change nothing. */
const NEVER_OFFERED = [0x0001, 0x0002] as const;
const refused = new WeakMap<Session, number>();

/**
 * Asks that no idle connection be used again. Those in use end what they do. Any change of the TLS settings does
 * it, while `closeAllConnections` would also cut what the user's other tabs are sending.
 *
 * Seen to work, not promised by Electron or Chromium: run `npm run e2e:requests` at each upgrade of Electron,
 * whose probe 24 counts what reaches the site. The caller keeps the requests of its page back meanwhile
 * (`request-sender`); those of other tabs and of workers may still open a connection in between.
 */
export async function renewConnections(session: Session): Promise<void> {
  // Another value than the last one, or nothing would change.
  const next = refused.get(session) === NEVER_OFFERED[0] ? NEVER_OFFERED[1] : NEVER_OFFERED[0];
  refused.set(session, next);
  session.setSSLConfig({ disabledCipherSuites: [next] });
  // The network process answers this: in practice it has taken the settings by then, though they come by another way.
  await session.cookies.get({ name: "chipper" });
}
