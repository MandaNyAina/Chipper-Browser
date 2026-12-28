/** Asks a provider which models it offers. A failure is told without the key or the address. */

import { ConfigError, type ProviderSecrets } from "../shared/agent-config";
import { type ModelChoice, type ModelSource, modelRequests, parseModels } from "../shared/models";
import { DownloadError, fetchCapped, type FetchFunction } from "./capped-fetch";

const LIMITS = { maxBytes: 4 * 1024 * 1024, timeoutMs: 15_000 };

export async function listModels(fetchImpl: FetchFunction, source: ModelSource, secrets: ProviderSecrets): Promise<readonly ModelChoice[]> {
  let body: unknown = null;
  try {
    for (const { url, headers } of modelRequests(source, secrets)) {
      // No redirect: it would take the key's header to another host.
      const data = await fetchCapped(fetchImpl, url, { ...LIMITS, headers, redirect: "error" });
      body = JSON.parse(data.toString("utf8"));
    }
  } catch (error) {
    const status = error instanceof DownloadError ? error.status : undefined;
    if (status === 403 && source.provider === "bedrock") {
      // Allowed to call models is not allowed to list them.
      throw new ConfigError("This key cannot list the models (bedrock:ListInferenceProfiles).");
    }
    if (status === 401 || status === 403) {
      throw new ConfigError("The provider refused this key.");
    }
    throw new ConfigError(source.provider === "ollama" ? "Ollama does not answer at this address." : "The list of models could not be read.");
  }
  const models = parseModels(source.provider, body);
  if (models.length === 0) {
    throw new ConfigError("The provider listed no model the agent can use.");
  }
  return models;
}
