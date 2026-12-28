import { describe, expect, it, vi } from "vitest";
import { nudger } from "./nudge";

function make(isFocused = false) {
  const stop = vi.fn();
  const call = vi.fn(() => stop);
  return { nudge: nudger({ isFocused: () => isFocused, call }), call, stop };
}

describe("nudger", () => {
  it("calls once for what is waited for, and stops once it is answered", () => {
    const { nudge, call, stop } = make();
    nudge("a");
    nudge("a");
    expect(call).toHaveBeenCalledTimes(1);
    nudge(null);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("calls again for the next thing asked", () => {
    const { nudge, call, stop } = make();
    nudge("a");
    nudge("b");
    expect(call).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("stays quiet while the window has the focus", () => {
    const { nudge, call } = make(true);
    nudge("a");
    expect(call).not.toHaveBeenCalled();
  });
});
