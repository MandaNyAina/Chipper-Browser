/**
 * Entry point of the agent process (an Electron utility process). Only wiring: see `run.ts`.
 */

/// <reference types="electron" />

import { readFileSync } from "node:fs";
import { createFakeModel, createModel, scrubEnvironment } from "./model";
import { serveAgent } from "./run";
import type { MainToAgent } from "../shared/agent-protocol";

scrubEnvironment(process.env);

/** Set by the main process for end-to-end tests, never in a packaged app. */
const fakeModel = process.env.CHIPPER_FAKE_MODEL;

serveAgent(
  {
    post: (message) => {
      process.parentPort.postMessage(message);
    },
    onMessage: (listener) => {
      // The main process is trusted: its messages are not checked again.
      process.parentPort.on("message", (event) => {
        listener(event.data as MainToAgent);
      });
    },
  },
  {
    createModel:
      fakeModel === undefined ? createModel : () => createFakeModel(JSON.parse(readFileSync(fakeModel, "utf8")) as unknown),
  },
);
