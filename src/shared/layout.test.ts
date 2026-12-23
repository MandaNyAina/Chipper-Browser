import { describe, expect, it } from "vitest";
import { computeLayout } from "./layout";

describe("computeLayout", () => {
  it("the layout without a panel is unchanged", () => {
    expect(computeLayout(1280, 820, 88, false)).toEqual({
      toolbar: { x: 0, y: 0, width: 1280, height: 88 },
      tab: { x: 0, y: 88, width: 1280, height: 732 },
      panel: null,
    });
    expect(computeLayout(500, 50, 88, false).tab).toEqual({ x: 0, y: 88, width: 500, height: 0 });
  });

  it("the panel takes 380 px on the right, under the toolbar", () => {
    const layout = computeLayout(1280, 820, 88, true);
    expect(layout.toolbar.width).toBe(1280);
    expect(layout.tab).toEqual({ x: 0, y: 88, width: 900, height: 732 });
    expect(layout.panel).toEqual({ x: 900, y: 88, width: 380, height: 732 });
  });

  it("the panel shrinks so that the tab keeps 480 px", () => {
    expect(computeLayout(800, 600, 88, true).tab.width).toBe(480);
    expect(computeLayout(800, 600, 88, true).panel?.width).toBe(320);
  });

  it("the panel stays usable in the smallest window", () => {
    expect(computeLayout(480, 320, 88, true).panel?.width).toBe(280);
    expect(computeLayout(480, 320, 88, true).tab.width).toBe(200);
    expect(computeLayout(200, 320, 88, true).tab.width).toBe(0);
  });
});
