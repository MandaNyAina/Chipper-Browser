/**
 * May a page's `window.open` or `target=_blank` open a tab? Pure: time and the count of real
 * input events are passed in, so the rules are unit tested exactly.
 *
 * Ported from `chipper-app::handlers::popup_policy`. Rules, in order:
 *  1. the target must pass `decideOpen` (http(s) only, not on the user's blocklist);
 *  2. the target must not be an ad for the ad engine's popup rules;
 *  3. the page needs a user gesture;
 *  4. one popup per real input event. A click keeps its transient activation for about five
 *     seconds, so every `window.open` of that click handler (immediate or delayed by a timer)
 *     looks like a gesture. `input` counts the real mouse-downs and key-downs the application
 *     received: a page cannot raise it. A user who clicks three links in a second makes three
 *     inputs and gets three tabs; a script that opens ten windows gets one.
 *
 * Refusals for rules 3 and 4 ask for at most one notice per source per `NOTICE_INTERVAL_MS`.
 */

import { decideOpen } from "./popups";

/** Shortest time between two notices for the same page, in milliseconds. */
export const NOTICE_INTERVAL_MS = 5000;

/** What is known about one popup request (the caller computes every fact). */
export interface PopupFacts {
  /** The tab whose page asked. */
  readonly source: number;
  /** The page had a user gesture recently. */
  readonly userGesture: boolean;
  /** The requested URL. */
  readonly targetUrl: string;
  /** The user's live blocklist, as a predicate (compiled once, never rebuilt per request). */
  readonly isBlocked: (url: URL) => boolean;
  /** The ad engine's popup rules list the target. */
  readonly adBlocked: boolean;
  /** Real mouse-downs and key-downs received so far. */
  readonly input: number;
}

/** The answer for one request. `notify` asks the caller to tell the user (refusals 3 and 4). */
export type PopupVerdict =
  | { readonly kind: "allow" }
  | { readonly kind: "deny-target" | "deny-ad" }
  | { readonly kind: "deny-no-gesture" | "deny-one-at-a-time"; readonly notify: boolean };

interface SourceState {
  /** The `input` value of the last allowed popup. */
  lastInput: number | null;
  lastNoticeAt: number | null;
}

/** Per-tab popup state. */
export class PopupPolicy {
  private readonly sources = new Map<number, SourceState>();

  /** The verdict for one popup request, at `now` (milliseconds). */
  decide(facts: PopupFacts, now: number): PopupVerdict {
    if (decideOpen(facts.targetUrl, facts.isBlocked) === "deny") {
      return { kind: "deny-target" };
    }
    if (facts.adBlocked) {
      return { kind: "deny-ad" };
    }
    const state = this.state(facts.source);
    if (!facts.userGesture) {
      return { kind: "deny-no-gesture", notify: this.notify(state, now) };
    }
    if (state.lastInput === facts.input) {
      return { kind: "deny-one-at-a-time", notify: this.notify(state, now) };
    }
    state.lastInput = facts.input;
    return { kind: "allow" };
  }

  /** Drops the state of a closed tab. */
  forget(source: number): void {
    this.sources.delete(source);
  }

  private state(source: number): SourceState {
    let state = this.sources.get(source);
    if (state === undefined) {
      state = { lastInput: null, lastNoticeAt: null };
      this.sources.set(source, state);
    }
    return state;
  }

  private notify(state: SourceState, now: number): boolean {
    const due = state.lastNoticeAt === null || now - state.lastNoticeAt >= NOTICE_INTERVAL_MS;
    if (due) {
      state.lastNoticeAt = now;
    }
    return due;
  }
}
