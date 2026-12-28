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

/**
 * Google's sign-in pages. They refuse a browser that says it is Chrome without being it ("This browser
 * or app may not be secure") and take one that says what it is; Google also asks for that. The other
 * sites keep Chrome's user agent: some, such as WhatsApp Web, refuse Electron's.
 */
export const OPEN_AGENT_HOSTS: readonly string[] = ["accounts.google.com", "accounts.youtube.com"];

/** Whether a request to `url` says that this is Chipper on Electron. Exact hosts, https only. */
export function wantsOpenAgent(url: string): boolean {
  if (!URL.canParse(url)) {
    return false;
  }
  const { protocol, hostname } = new URL(url);
  return protocol === "https:" && OPEN_AGENT_HOSTS.includes(hostname);
}

/** The start of the argument that tells the preload what `navigator.userAgent` must say on those hosts. */
export const OPEN_AGENT_ARGUMENT = "--chipper-open-agent=";

export function openAgentArgument(userAgent: string): string {
  return OPEN_AGENT_ARGUMENT + encodeURIComponent(JSON.stringify({ hosts: OPEN_AGENT_HOSTS, userAgent }));
}
