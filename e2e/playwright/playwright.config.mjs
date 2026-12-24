// Runs the Playwright tests exported from Chipper (`npm run e2e:playwright`). Not part of `npm test`: it
// needs a browser (`npx playwright install chromium`).
//
// An export holds no typed value: it reads environment variables. Those of the committed examples are
// set here, as test values. Never write a real password, card number or personal value in this file.

import { defineConfig } from "@playwright/test";

/** The port the pages of the examples were recorded on. */
const PORT = 4173;

// add-to-the-cart.spec.ts
process.env.CHIPPER_TEXT_2 ??= "M";
// see-an-order.spec.ts
process.env.CHIPPER_URL_1_1 ??= "paid";
process.env.CHIPPER_PARAM_NOTE ??= "Hello";
process.env.CHIPPER_PARAM_ORDER ??= "#1002";

export default defineConfig({
  testDir: "tests",
  outputDir: "test-results",
  reporter: "list",
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: { actionTimeout: 15_000 },
  webServer: { command: `node serve.mjs ${PORT}`, port: PORT, reuseExistingServer: false },
});
