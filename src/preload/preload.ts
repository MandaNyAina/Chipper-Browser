/**
 * Gives our own `chipper://` pages their bridge to the main process, as `window.cefQuery`
 * (the same shape the pages already use). Runs in the sandbox, so it imports nothing but
 * Electron.
 *
 * The bridge is exposed only when the page is a `chipper:` page, so a tab that later navigates
 * to a website never sees it; the main process checks the sender again on every message.
 *
 * On Google's sign-in pages, also makes `navigator.userAgent` say what the requests say there (see
 * `shared/user-agent`). Electron's own way, `setUserAgent`, stops a page that is loading.
 */

import { contextBridge, ipcRenderer } from "electron";

interface Query {
  readonly request: string;
  readonly onSuccess: (response: string) => void;
  readonly onFailure: (code: number, message: string) => void;
}

/** Longest message sent (the main process enforces 64 KiB; a UTF-16 length over it is over in bytes too). */
const MAX_REQUEST_CHARS = 64 * 1024;

type Reply = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

if (location.protocol === "chipper:") {
  contextBridge.exposeInMainWorld("cefQuery", (query: Query): void => {
    // Never send what is not a message of a sane size: the main process caps it again, this
    // keeps a runaway string from crossing the process boundary at all.
    if (typeof query.request !== "string" || query.request.length > MAX_REQUEST_CHARS) {
      query.onFailure(1, "message too large");
      return;
    }
    ipcRenderer.invoke("chipper:bridge", query.request).then(
      (reply: Reply) => {
        if (reply.ok) {
          query.onSuccess(reply.value);
        } else {
          query.onFailure(1, reply.message);
        }
      },
      () => {
        query.onFailure(2, "bridge unavailable");
      },
    );
  });
}

/** As in `shared/user-agent`: a sandboxed preload cannot import it. */
const OPEN_AGENT_ARGUMENT = "--chipper-open-agent=";
const openAgent = process.argv.find((argument) => argument.startsWith(OPEN_AGENT_ARGUMENT));

if (location.protocol === "https:" && openAgent !== undefined) {
  const { hosts, userAgent } = JSON.parse(decodeURIComponent(openAgent.slice(OPEN_AGENT_ARGUMENT.length))) as { hosts: string[]; userAgent: string };
  if (hosts.includes(location.hostname)) {
    contextBridge.executeInMainWorld({
      func: (value: string) => {
        Object.defineProperties(Navigator.prototype, {
          userAgent: { get: () => value, configurable: true, enumerable: true },
          appVersion: { get: () => value.replace(/^Mozilla\//u, ""), configurable: true, enumerable: true },
        });
      },
      args: [userAgent],
    });
  }
}
