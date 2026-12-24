/**
 * Keeps a tab of the agent, once a listed account was read, from being taken to another site by
 * anything but an action that was let through: a server redirect, a meta refresh, a script. The
 * approval policy only sees the address an action names, and an open redirect on the account's own
 * site would otherwise carry what was read away unasked. Pure.
 */

import { isOwnSite } from "./site";

export interface NavigationAttempt {
  readonly url: string;
  readonly method: string;
  readonly isMainFrame: boolean;
  /** For a redirect hop, the address that answered with it. */
  readonly redirectedFrom: string | null;
}

export interface StoppedNavigation {
  readonly url: string;
  readonly method: string;
}

function originOf(url: string): string | null {
  return URL.canParse(url) ? new URL(url).origin : null;
}

export class NavigationFence {
  /** The conversation's own list: what is read later counts at once. */
  private tainted: readonly string[] = [];
  private allowed: ReadonlySet<string> = new Set();
  /** Those of `allowed` the user said yes to, for this action. */
  private approved: readonly string[] = [];
  private stopped: StoppedNavigation | null = null;
  private isLifted = false;

  /** To be called for each action of the agent, with the sites it was let through to. */
  arm(tainted: readonly string[], allowed: readonly string[], approved: readonly string[] = []): void {
    this.approved = approved;
    this.tainted = tainted;
    this.allowed = new Set(allowed);
    this.isLifted = false;
  }

  /** The agent goes on in the tab without acting. */
  raise(): void {
    this.isLifted = false;
  }

  /** The user acts in the tab: where it goes from now on is their doing. */
  lift(): void {
    this.isLifted = true;
    this.stopped = null;
  }

  /** Whether the request may leave. A main frame that is held back is remembered, to ask about. */
  passes({ url, method, isMainFrame, redirectedFrom }: NavigationAttempt): boolean {
    if (this.isLifted || this.tainted.length === 0) {
      return true;
    }
    const origin = originOf(url);
    if (origin !== null && (this.tainted.includes(origin) || this.allowed.has(origin))) {
      return true;
    }
    // A site that was just approved may send on to another of its own hosts, such as `www.`.
    if (redirectedFrom !== null && this.approved.some((site) => isOwnSite(site, url) && isOwnSite(site, redirectedFrom))) {
      return true;
    }
    if (!isMainFrame) {
      // What a page embeds is its own business; a redirect that leaves the account is not.
      return redirectedFrom === null || !this.tainted.includes(originOf(redirectedFrom) ?? "");
    }
    this.stopped = { url, method };
    return false;
  }

  /** Where the tab was last kept from going, once. */
  takeStopped(): StoppedNavigation | null {
    const { stopped } = this;
    this.stopped = null;
    return stopped;
  }
}
