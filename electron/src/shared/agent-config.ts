/**
 * Settings of the Ask agent: which model provider is used, what it needs before it can run, and
 * which sites hold the user's accounts.
 *
 * Fail closed: anything not understood is refused, and a field a provider does not use is
 * dropped, so a stored or injected address can never receive another provider's API key.
 */

export type ProviderId = "anthropic" | "openai" | "bedrock" | "openrouter" | "ollama";

/** The provider in use. `region` is for Bedrock only, `baseUrl` for Ollama only. */
export interface ProviderSettings {
  readonly provider: ProviderId;
  readonly model: string;
  readonly region: string | null;
  readonly baseUrl: string | null;
}

/** The credentials of a provider. Never sent to a page, never logged. */
export interface ProviderSecrets {
  readonly apiKey?: string;
  readonly accessKeyId?: string;
  readonly secretAccessKey?: string;
}

/** The model used when the user typed none. */
export const DEFAULT_MODELS: Readonly<Record<ProviderId, string>> = {
  anthropic: "claude-sonnet-5-6",
  openai: "gpt-5.6-terra",
  bedrock: "global.anthropic.claude-sonnet-5-6",
  openrouter: "anthropic/claude-sonnet-5.6",
  ollama: "llama3.1",
};

const DEFAULT_OLLAMA_URL = "http://localhost:11434";
const MAX_MODEL_CHARS = 200;
const MAX_URL_CHARS = 2048;
const MAX_HOST_CHARS = 253;

/** Settings that were refused. `message` is shown to the user. */
export class ConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConfigError";
  }
}

function isProviderId(value: unknown): value is ProviderId {
  // `hasOwn`, not `in`: "toString" is not a provider.
  return typeof value === "string" && Object.hasOwn(DEFAULT_MODELS, value);
}

/** A trimmed one-line value; `""` when absent. */
function textField(value: unknown, name: string, max: number): string {
  if (value === undefined || value === null) {
    return "";
  }
  const text = typeof value === "string" ? value.trim() : null;
  if (text === null || text.length > max || /\p{Cc}/u.test(text)) {
    throw new ConfigError(`The ${name} is not valid.`);
  }
  return text;
}

function parseRegion(value: unknown): string {
  const region = textField(value, "AWS region", 40);
  // The region ends up inside the endpoint's host name.
  if (!/^[a-z]{2,}(-[a-z0-9]+)+$/u.test(region)) {
    throw new ConfigError("Enter an AWS region such as us-east-1.");
  }
  return region;
}

function parseBaseUrl(value: unknown): string {
  const text = textField(value, "server address", MAX_URL_CHARS) || DEFAULT_OLLAMA_URL;
  let url: URL | null = null;
  try {
    url = new URL(text);
  } catch {
    // Handled below with every other unusable address.
  }
  if (url === null || (url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") {
    throw new ConfigError("Enter an http or https server address.");
  }
  const href = url.href.replace(/\/+$/u, "");
  // Encoding can make it longer: what is stored must pass this check again at the next start.
  if (href.length > MAX_URL_CHARS) {
    throw new ConfigError("The server address is too long.");
  }
  return href;
}

/** Validates settings read from disk or sent by the settings page. Throws {@link ConfigError}. */
export function parseProviderSettings(raw: unknown): ProviderSettings {
  if (typeof raw !== "object" || raw === null) {
    throw new ConfigError("Choose a provider.");
  }
  const { provider, model, region, baseUrl } = raw as Record<string, unknown>;
  if (!isProviderId(provider)) {
    throw new ConfigError("Choose a provider.");
  }
  return {
    provider,
    model: textField(model, "model name", MAX_MODEL_CHARS) || DEFAULT_MODELS[provider],
    region: provider === "bedrock" ? parseRegion(region) : null,
    baseUrl: provider === "ollama" ? parseBaseUrl(baseUrl) : null,
  };
}

function has(secret: string | undefined): boolean {
  return secret !== undefined && secret.trim() !== "";
}

/** Whether the provider has everything it needs to be called. */
export function isProviderReady(s: ProviderSettings, secrets: ProviderSecrets): boolean {
  switch (s.provider) {
    case "ollama":
      return s.baseUrl !== null;
    case "bedrock":
      return s.region !== null && has(secrets.accessKeyId) && has(secrets.secretAccessKey);
    case "anthropic":
    case "openai":
    case "openrouter":
      return has(secrets.apiKey);
  }
}

/** Whether screenshots are offered to the model. Local models often cannot read images. */
export function supportsVision(s: ProviderSettings): boolean {
  return s.provider !== "ollama";
}

function cleanHost(host: string): string {
  return host.toLowerCase().replace(/\.$/u, "");
}

/**
 * The host of a site typed as a URL or a host name, or `null`. A bare suffix such as `com` is
 * refused: it would make every site under it an account.
 */
export function normalizeAccount(input: string): string | null {
  const text = input.trim();
  let url: URL;
  try {
    url = new URL(text.includes("://") ? text : `https://${text}`);
  } catch {
    return null;
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username !== "" || url.password !== "") {
    return null;
  }
  const host = cleanHost(url.hostname);
  if (host.length > MAX_HOST_CHARS) {
    return null;
  }
  const named = /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/u.test(host);
  return named || host === "localhost" || host.startsWith("[") ? host : null;
}

/** Whether `host` is one of the listed accounts or a subdomain of one. */
export function isAccountHost(host: string, accounts: readonly string[]): boolean {
  const name = cleanHost(host);
  return accounts.some((account) => name === account || name.endsWith(`.${account}`));
}
