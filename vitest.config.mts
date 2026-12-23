import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    // The pure modules under src/shared never import Electron, so a plain Node run is enough.
    environment: "node",
  },
});
