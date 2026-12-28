/**
 * Looks for a newer release, and installs it when the user asks: download, check against the signed
 * description, prepare, quit. Until the app quits nothing of it has changed, so every failure ends
 * the same way: a notice, and the button is back.
 */

import { createHash } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileAddress, manifestAddress, MAX_MANIFEST_BYTES, readRelease, UpdateError, updateFor, type UpdateFile, type UpdateSource, type UpdateView } from "../shared/update";
import { fetchCapped, type FetchFunction } from "./capped-fetch";
import type { Apply, Installer } from "./update-installer";

export interface UpdaterDeps {
  readonly source: UpdateSource;
  readonly version: string;
  /** `<platform>-<arch>`. */
  readonly target: string;
  /** A folder of its own: it is emptied. */
  readonly dir: string;
  readonly fetch: FetchFunction;
  readonly installer: Installer;
  readonly changed: (view: UpdateView) => void;
  /** Tells the user. */
  readonly notify: (text: string) => void;
  /** Keeps what must be there after the restart. */
  readonly beforeQuit: () => Promise<void>;
  readonly quit: () => void;
  /** Logs a message that carries no user data. */
  readonly log: (message: string) => void;
}

const FIRST_CHECK_MS = 10_000;
const CHECK_EVERY_MS = 4 * 60 * 60 * 1000;
const MANIFEST_MS = 30_000;
/** A download is given up when nothing comes for this long: it has no limit as a whole. */
export const STALL_MS = 60_000;

export class Updater {
  private current: UpdateView = { phase: "none" };
  private found: { readonly version: string; readonly file: UpdateFile } | null = null;
  private isInstalling = false;
  private apply: Apply | null = null;
  /** The end of the clean-up of the start: an install must not have its own download removed by it. */
  private cleaned: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: UpdaterDeps) {}

  get view(): UpdateView {
    return this.current;
  }

  /** Clears what an earlier update left, then looks for releases from time to time. */
  start(): void {
    void this.deps.installer.cleanUp();
    // Again for 10 s: on Windows the installer opens this version before it has ended, and holds its file.
    this.cleaned = rm(this.deps.dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 1000 }).catch(() => undefined);
    setTimeout(() => void this.check(), FIRST_CHECK_MS).unref();
    setInterval(() => void this.check(), CHECK_EVERY_MS).unref();
  }

  /** Never rejects: a check nobody asked for tells nobody that it failed. */
  async check(): Promise<void> {
    if (this.isInstalling) {
      return;
    }
    const { source, version, target } = this.deps;
    try {
      const body = await fetchCapped(this.deps.fetch, manifestAddress(source.feed), { maxBytes: MAX_MANIFEST_BYTES, timeoutMs: MANIFEST_MS, acceptFinalUrl: (url) => this.isAllowed(url) });
      const release = readRelease(body.toString("utf8"), source.publicKey);
      const file = updateFor(release, version, target);
      // Asked again: an install may have begun while this was on its way.
      if (file !== null && !this.hasBegun()) {
        this.found = { version: release.version, file };
        this.show({ phase: "available", version: release.version });
      }
    } catch (error) {
      this.deps.log(`update: the check failed (${error instanceof Error ? error.name : "unknown"})`);
    }
  }

  /** The button. A click while an update is on its way changes nothing. */
  async install(): Promise<void> {
    const { found } = this;
    if (found === null || this.isInstalling) {
      return;
    }
    const problem = this.deps.installer.problem();
    if (problem !== null) {
      this.deps.notify(problem);
      return;
    }
    this.isInstalling = true;
    try {
      this.show({ phase: "downloading", version: found.version, percent: 0 });
      await this.cleaned;
      const path = await this.download(found.version, found.file);
      this.show({ phase: "installing", version: found.version });
      const apply = await this.deps.installer.prepare(path, found.version);
      await this.deps.beforeQuit();
      this.apply = apply;
      this.deps.quit();
    } catch (error) {
      this.isInstalling = false;
      this.deps.log(`update: not installed (${error instanceof Error ? error.name : "unknown"})`);
      this.deps.notify(`The update was not installed: ${error instanceof UpdateError ? error.message : "something went wrong"}. Try again later.`);
      this.show({ phase: "available", version: found.version });
    }
  }

  /** Once everything is saved and the windows are gone. */
  finish(): void {
    const { apply } = this;
    this.apply = null;
    apply?.();
  }

  private hasBegun(): boolean {
    return this.isInstalling;
  }

  private show(view: UpdateView): void {
    this.current = view;
    this.deps.changed(view);
  }

  /** GitHub sends to its file servers. Never from https to http. */
  private isAllowed(url: string): boolean {
    return URL.canParse(url) && (new URL(url).protocol === "https:" || new URL(url).protocol === new URL(this.deps.source.feed).protocol);
  }

  private async download(version: string, file: UpdateFile): Promise<string> {
    await rm(this.deps.dir, { recursive: true, force: true });
    await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
    const path = join(this.deps.dir, file.name);
    const controller = new AbortController();
    let timer = setTimeout(() => { controller.abort(); }, STALL_MS);
    const alive = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => { controller.abort(); }, STALL_MS);
    };
    // Raced: not every body ends when its request is aborted.
    const stalled = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => { reject(new UpdateError("the download stopped")); });
    });
    stalled.catch(() => undefined);
    try {
      const response = await Promise.race([
        this.deps.fetch(fileAddress(this.deps.source.feed, version, file.name), { credentials: "omit", referrerPolicy: "no-referrer", signal: controller.signal }).catch(() => {
          throw new UpdateError("the download failed");
        }),
        stalled,
      ]);
      if (!response.ok || response.body === null || (response.url !== "" && !this.isAllowed(response.url))) {
        throw new UpdateError("the download failed");
      }
      await this.save(response.body.getReader(), path, file, version, { alive, stalled });
      return path;
    } catch (error) {
      controller.abort();
      await rm(this.deps.dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async save(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    path: string,
    { size, sha256 }: UpdateFile,
    version: string,
    { alive, stalled }: { readonly alive: () => void; readonly stalled: Promise<never> },
  ): Promise<void> {
    const hash = createHash("sha256");
    const handle = await open(path, "wx", 0o600);
    let total = 0;
    let shown = 0;
    try {
      for (;;) {
        const { done, value } = await Promise.race([
          reader.read().catch(() => {
            throw new UpdateError("the download failed");
          }),
          stalled,
        ]);
        if (done) {
          break;
        }
        alive();
        total += value.length;
        if (total > size) {
          throw new UpdateError("the file is not the one announced");
        }
        hash.update(value);
        await handle.writeFile(value);
        const percent = Math.floor((total / size) * 100);
        if (percent !== shown) {
          shown = percent;
          this.show({ phase: "downloading", version, percent });
        }
      }
      if (total !== size || hash.digest("hex") !== sha256) {
        throw new UpdateError("the file is not the one announced");
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
