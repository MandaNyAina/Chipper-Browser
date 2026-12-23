import { describe, expect, it } from "vitest";
import { isPress, OwnInputs } from "./own-inputs";

const MOUSE = { type: "mousePressed" };
const SEEN = { type: "mouseDown" };

describe("OwnInputs", () => {
  it("claims the agent's click once per event, and only while it is sent", async () => {
    let pressed = 0;
    const own = new OwnInputs(() => pressed++);
    expect(own.claims("input-event", SEEN)).toBe(false);
    await own.during("Input.dispatchMouseEvent", MOUSE, () => {
      expect(own.claims("before-mouse-event", SEEN)).toBe(true);
      expect(own.claims("input-event", SEEN)).toBe(true);
      expect(own.claims("input-event", SEEN)).toBe(false);
      return Promise.resolve();
    });
    expect(own.claims("before-input-event", SEEN)).toBe(false);
    expect(pressed).toBe(1);
  });

  it("leaves the user's input to the user while the agent sends its own", async () => {
    const own = new OwnInputs(() => undefined);
    await own.during("Input.dispatchMouseEvent", MOUSE, () => {
      expect([own.claims("before-mouse-event", SEEN), own.claims("before-mouse-event", SEEN)]).toEqual([true, false]);
      expect(own.claims("input-event", { type: "keyDown", key: "a" })).toBe(false);
      return Promise.resolve();
    });
    await own.during("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab" }, () => {
      expect(own.claims("input-event", { type: "rawKeyDown", key: "Enter" })).toBe(false);
      expect(own.claims("before-input-event", { type: "keyDown", key: "Tab" })).toBe(true);
      return Promise.resolve();
    });
  });

  it("forgets a command that failed, and does not count what is not a press", async () => {
    let pressed = 0;
    const own = new OwnInputs(() => pressed++);
    await expect(own.during("Input.dispatchMouseEvent", MOUSE, () => Promise.reject(new Error("gone")))).rejects.toThrow("gone");
    expect(own.claims("input-event", SEEN)).toBe(false);
    await own.during("Input.dispatchMouseEvent", { ...MOUSE, type: "mouseReleased" }, () => Promise.resolve());
    await own.during("Page.enable", {}, () => Promise.resolve());
    expect(pressed).toBe(1);
  });

  it("a pointer that moves and a lone modifier key are not presses", () => {
    expect(isPress(SEEN)).toBe(true);
    expect(isPress({ type: "rawKeyDown", key: "a" })).toBe(true);
    expect(isPress({ type: "rawKeyDown", key: "Meta" })).toBe(false);
    expect(isPress({ type: "mouseMove" })).toBe(false);
    expect(isPress({ type: "keyUp", key: "a" })).toBe(false);
  });
});
