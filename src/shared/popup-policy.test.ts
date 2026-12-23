import { describe, expect, it } from "vitest";
import { PatternIndex } from "./blocklist";
import { NOTICE_INTERVAL_MS, PopupPolicy, type PopupFacts } from "./popup-policy";

const listed = PatternIndex.build(["example.com"]);

const facts = (overrides: Partial<PopupFacts> = {}): PopupFacts => ({
  source: 1,
  userGesture: true,
  targetUrl: "https://example.com/page",
  isBlocked: () => false,
  adBlocked: false,
  input: 1,
  ...overrides,
});

describe("PopupPolicy", () => {
  it("allows a popup the user just asked for", () => {
    expect(new PopupPolicy().decide(facts(), 0)).toEqual({ kind: "allow" });
  });

  it("refuses a target that is not a web page, silently", () => {
    const policy = new PopupPolicy();
    for (const targetUrl of ["", "about:blank", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"]) {
      expect(policy.decide(facts({ targetUrl }), 0)).toEqual({ kind: "deny-target" });
    }
  });

  it("refuses a target on the user's blocklist, silently", () => {
    expect(new PopupPolicy().decide(facts({ isBlocked: (url) => listed.isBlocked(url) }), 0)).toEqual({ kind: "deny-target" });
  });

  it("refuses an ad popup even with a gesture, silently", () => {
    expect(new PopupPolicy().decide(facts({ adBlocked: true }), 0)).toEqual({ kind: "deny-ad" });
  });

  it("refuses a popup without a gesture and asks for one notice", () => {
    expect(new PopupPolicy().decide(facts({ userGesture: false }), 0)).toEqual({ kind: "deny-no-gesture", notify: true });
  });

  it("allows one popup per real input and refuses the rest of the same click", () => {
    const policy = new PopupPolicy();
    expect(policy.decide(facts({ input: 5 }), 0).kind).toBe("allow");
    expect(policy.decide(facts({ input: 5 }), 100)).toEqual({ kind: "deny-one-at-a-time", notify: true });
    expect(policy.decide(facts({ input: 5 }), 200)).toEqual({ kind: "deny-one-at-a-time", notify: false });
  });

  it("gives three tabs to three clicks", () => {
    const policy = new PopupPolicy();
    expect([1, 2, 3].map((input) => policy.decide(facts({ input }), input).kind)).toEqual(["allow", "allow", "allow"]);
  });

  it("a refused popup does not use up the allowance of its click", () => {
    const policy = new PopupPolicy();
    expect(policy.decide(facts({ input: 7, adBlocked: true }), 0).kind).toBe("deny-ad");
    expect(policy.decide(facts({ input: 7 }), 1).kind).toBe("allow");
  });

  it("asks for a notice again once the interval has passed", () => {
    const policy = new PopupPolicy();
    const refused = facts({ userGesture: false });
    expect(policy.decide(refused, 0)).toEqual({ kind: "deny-no-gesture", notify: true });
    expect(policy.decide(refused, NOTICE_INTERVAL_MS - 1)).toEqual({ kind: "deny-no-gesture", notify: false });
    expect(policy.decide(refused, NOTICE_INTERVAL_MS)).toEqual({ kind: "deny-no-gesture", notify: true });
  });

  it("keeps each tab's state apart, and forgets a closed tab", () => {
    const policy = new PopupPolicy();
    expect(policy.decide(facts({ source: 1, input: 9 }), 0).kind).toBe("allow");
    expect(policy.decide(facts({ source: 2, input: 9 }), 0).kind).toBe("allow");
    policy.forget(1);
    expect(policy.decide(facts({ source: 1, input: 9 }), 0).kind).toBe("allow");
  });
});
