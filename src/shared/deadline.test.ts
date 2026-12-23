import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settledWithin } from "./deadline";

describe("settledWithin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up on work that hangs, once the time is over", async () => {
    let settled = false;
    const waited = settledWithin(new Promise(() => undefined), 3000).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waited;
    expect(settled).toBe(true);
  });

  it("does not wait longer than the work, and leaves no timer behind", async () => {
    await settledWithin(Promise.resolve("done"), 3000);
    await settledWithin(Promise.reject(new Error("failed")), 3000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
