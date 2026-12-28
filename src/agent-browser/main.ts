/**
 * Chipper Agent Browser's entry point: a second application, for the agents of another program. Which
 * application this is was decided when it was packaged, by the entry point of the bundle; no argument
 * nor variable turns one into the other. It has one window, one session, and only the preview to go to.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { app, Menu, session } from "electron";
import { settledWithin } from "../shared/deadline";
import { masker } from "../shared/preview-accounts";
import { LaunchError, type PreviewLaunch } from "../shared/preview-launch";
import { parsePreviewCall, PREVIEW_GUIDES, PREVIEW_INSTRUCTIONS, previewTools } from "../shared/preview-mcp";
import { resolverRules } from "../shared/preview-network";
import { browserUserAgent } from "../shared/user-agent";
import { describeError } from "../main/fs-util";
import { denyPermissions, type PolicySession, refuseCertificates } from "../main/permissions";
import { registerChipperScheme, serveChipperScheme } from "../main/protocol";
import { LibraryStore } from "../main/stores/library-store";
import { guardContents } from "../main/web-contents-policy";
import { readLaunch } from "./launch";
import { Notes, PreviewSession } from "./session";
import { Stdio } from "./stdio";
import { PreviewTabs } from "./tabs";
import { PreviewWindow } from "./window";

/** All that is waited for when it quits; with the last resort, well under the 5 s that are promised. */
const CLOSE_MS = 3000;
const LAST_RESORT_MS = 4500;
const MAX_SCREENSHOT = { width: 2560, chars: 24_000_000 };
const STOPPED = "The user stopped this browser session. Do not start it again unless the user asks.";
const LAUNCH_FAILED = 2;

const log = (message: string): void => {
  process.stderr.write(`[chipper-agent] ${message}\n`);
};

function refuseLaunch(message: string): never {
  log(message);
  process.exit(LAUNCH_FAILED);
}

// Electron would show a dialog that nobody answers.
process.on("uncaughtException", (error) => {
  log(`unexpected error (${describeError(error)})`);
  app.exit(1);
});

function launchOf(): PreviewLaunch {
  const profiles = ["Chipper", "Chipper Browser"].map((name) => join(app.getPath("appData"), name));
  try {
    // Unpackaged (tests), what comes before this file is for Electron.
    return readLaunch(process.argv.slice(app.isPackaged ? 1 : process.argv.indexOf(__filename) + 1), profiles);
  } catch (error) {
    return refuseLaunch(error instanceof LaunchError ? error.message : "the launch file could not be read");
  }
}

const launch = launchOf();

app.setName("Chipper Agent Browser");
app.setPath("userData", launch.profile);
app.enableSandbox();
registerChipperScheme();
refuseCertificates(app);
app.userAgentFallback = browserUserAgent(app.userAgentFallback);
// The keychain is the user's.
app.commandLine.appendSwitch("use-mock-keychain");
app.commandLine.appendSwitch("host-resolver-rules", resolverRules(launch));
app.commandLine.appendSwitch("disable-quic");
app.commandLine.appendSwitch("disable-background-networking");

let coverId: number | null = null;
app.on("web-contents-created", (_event, contents) => {
  guardContents(contents, (id) => id === coverId);
  // Over UDP, WebRTC asks neither the filter nor the resolver. Over TCP it goes to the dead proxy.
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
});

/** Replaced once there is something to close. */
let quit: (reason: string | null) => void = () => {
  app.exit(0);
};

const stdio = new Stdio({
  input: process.stdin,
  output: process.stdout,
  ended: () => {
    quit(null);
  },
  failed: (error) => {
    refuseLaunch(error.message);
  },
});

async function main(): Promise<void> {
  // One process for a profile: two would write over each other.
  if (!app.requestSingleInstanceLock()) {
    refuseLaunch("this profile is already in use by another session");
  }
  await app.whenReady();
  app.configureHostResolver({ enableBuiltInResolver: false, secureDnsMode: "off" });
  // That of our own page only: those of the preview have others (`tabs`).
  denyPermissions(session.defaultSession as unknown as PolicySession);
  session.defaultSession.webRequest.onBeforeRequest(({ url }, respond) => {
    respond({ cancel: !url.startsWith("chipper://agent-window/") });
  });
  await serveChipperScheme(join(__dirname, "..", "..", "ui"));
  const accounts = await stdio.accounts;
  const mask = masker(accounts);

  const stopByUser = (): void => {
    quit(STOPPED);
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: app.name, submenu: [{ role: "hide" }, { type: "separator" }, { label: "Stop the Agent and Quit", accelerator: "Cmd+Q", click: stopByUser }] }]));
  const window = new PreviewWindow(`Agent · ${launch.title}`, stopByUser);
  coverId = window.coverId;

  let agent: PreviewSession | null = null;
  const changed = (): void => {
    const shown = tabs.shown();
    window.tell({
      address: mask(shown === null || shown.url === "" || shown.url === "about:blank" ? launch.preview : shown.url).replace(/^http:\/\//u, ""),
      size: shown === null ? "" : `${String(shown.size.width)} × ${String(shown.size.height)}`,
      last: agent?.lastDone ?? "",
    });
  };
  const notes = new Notes();
  const tabs = new PreviewTabs({
    launch,
    driver: {
      onDialog: (dialog) => {
        notes.dialog(dialog);
      },
      screenshot: MAX_SCREENSHOT,
    },
    show: (view, size) => {
      window.show(view, size);
    },
    hide: (view) => {
      window.hide(view);
    },
    refused: (url, isPage) => {
      notes.refused(url, isPage);
    },
    notify: (text) => {
      notes.add(text);
    },
    changed: () => {
      changed();
    },
  });
  const library = new LibraryStore(launch.profile, { forPreview: true });

  let isQuitting = false;
  quit = (reason) => {
    if (isQuitting) {
      return;
    }
    isQuitting = true;
    setTimeout(() => {
      app.exit(0);
    }, LAST_RESORT_MS);
    stdio.close(reason);
    agent?.stop(reason ?? undefined);
    void settledWithin(Promise.allSettled([tabs.close(), stdio.flushed()]), CLOSE_MS).finally(() => {
      app.exit(0);
    });
  };
  app.on("before-quit", (event) => {
    event.preventDefault();
    quit(STOPPED);
  });

  stdio.open({
    name: "chipper-agent-browser",
    version: app.getVersion(),
    instructions: `${PREVIEW_INSTRUCTIONS}\n\nThe preview is at ${launch.preview}`,
    tools: () => previewTools([...accounts.keys()]),
    parse: parsePreviewCall,
    guide: async (topic) => (topic === "testing" ? PREVIEW_GUIDES.testing : `Written for another agent: here there is nobody to ask, and only the preview can be reached.\n\n${await readFile(join(__dirname, "..", "..", "skills", "xhr-request-scrap", "SKILL.md"), "utf8")}`),
    session: () => (agent = new PreviewSession({ launch, accounts, library, notes, tabs, changed })),
    asksInProgram: () => false,
    isSingle: true,
  });
  changed();
}

main().catch((error: unknown) => {
  log(`startup failed (${describeError(error)})`);
  app.exit(1);
});
