import { describe, expect, it } from "vitest";
import { viewPreferences } from "./web-preferences";

describe("viewPreferences", () => {
  it("turns on every isolation setting and turns off every escape hatch", () => {
    expect(viewPreferences({ preload: "/p.js", devTools: false })).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      experimentalFeatures: false,
      enableBlinkFeatures: "",
      plugins: false,
    });
  });

  it("keeps DevTools out of a packaged build and passes the preload through", () => {
    expect(viewPreferences({ preload: "/p.js", devTools: false })).toMatchObject({ devTools: false, preload: "/p.js" });
    expect(viewPreferences({ preload: "/p.js", devTools: true }).devTools).toBe(true);
  });
});
