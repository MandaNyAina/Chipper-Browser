/**
 * The user agent websites see.
 *
 * Electron adds its own token (`Electron/x`) and the app's name and version
 * (`ChipperBrowser/0.1.0`) to Chromium's user agent. Streaming sites use such tokens, which
 * no mainstream browser sends, to refuse or degrade a player, so both are removed. The Chrome
 * version is also reduced to `major.0.0.0`, the shape Chrome itself sends (UA reduction), which
 * is also the least identifying one.
 */

/**
 * Tokens Electron and the app add: `Electron/45.8.2`, and the app's name taken from
 * `package.json` (`chipper-browser/0.1.0`; the spelling depends on how the app is started).
 */
const EXTRA_TOKENS = /\s(?:Electron|chipper-?browser)\/\S+/giu;
/** `Chrome/156.0.8078.159`: a full four-part version. */
const FULL_CHROME_VERSION = /Chrome\/(\d+)\.\d+\.\d+\.\d+/u;

/** Turns Electron's default user agent into the one Chrome would send. */
export function browserUserAgent(electronUserAgent: string): string {
  return electronUserAgent.replace(EXTRA_TOKENS, "").replace(FULL_CHROME_VERSION, "Chrome/$1.0.0.0");
}
