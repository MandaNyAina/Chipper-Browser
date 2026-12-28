/**
 * Which models a provider offers: what to ask it, and how to read the answer. Pure: the request
 * is sent by the main process (`main/model-list.ts`).
 *
 * The addresses are fixed per provider, so a key never goes anywhere else.
 */

import { createHash, createHmac } from "node:crypto";
import type { ProviderId, ProviderSecrets } from "./agent-config";

export interface ModelChoice {
  readonly id: string;
  /** A name for people; the id when the provider gives none. */
  readonly label: string;
}

export interface ModelRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ModelSource {
  readonly provider: ProviderId;
  readonly region: string | null;
  readonly baseUrl: string | null;
}

const MAX_MODELS = 1000;
const MAX_ID_CHARS = 200;

/** The DNS suffix of the region's partition. The isolated (`us-iso*`) ones are not served: they fail closed. */
export function awsDomain(region: string): string {
  if (region.startsWith("cn-")) {
    return "amazonaws.com.cn";
  }
  return region.startsWith("eusc-") ? "amazonaws.eu" : "amazonaws.com";
}

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data).digest();

/** AWS Signature Version 4 of a GET without a body. `query` is already in canonical order. */
export function signAws(
  { host, path, query }: { readonly host: string; readonly path: string; readonly query: string },
  { region, service }: { readonly region: string; readonly service: string },
  { accessKeyId, secretAccessKey }: { readonly accessKeyId: string; readonly secretAccessKey: string },
  now: Date,
): Record<string, string> {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/gu, "");
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const canonical = ["GET", path, query, `host:${host}`, `x-amz-date:${amzDate}`, "", "host;x-amz-date", sha256("")].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = [day, region, service, "aws4_request"].reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
  const signature = hmac(key, toSign).toString("hex");
  return {
    "x-amz-date": amzDate,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=host;x-amz-date, Signature=${signature}`,
  };
}

/** The requests to make, in order: all must succeed, and the last one gives the list. */
export function modelRequests({ provider, region, baseUrl }: ModelSource, secrets: ProviderSecrets, now = new Date()): readonly ModelRequest[] {
  const apiKey = secrets.apiKey?.trim() ?? "";
  const bearer = { authorization: `Bearer ${apiKey}` };
  switch (provider) {
    case "anthropic":
      return [{ url: "https://api.anthropic.com/v1/models?limit=1000", headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" } }];
    case "openai":
      return [{ url: "https://api.openai.com/v1/models", headers: bearer }];
    case "openrouter":
      // The list is public: only the first request tells whether the key is good.
      return [
        { url: "https://openrouter.ai/api/v1/key", headers: bearer },
        { url: "https://openrouter.ai/api/v1/models", headers: bearer },
      ];
    case "ollama":
      return [{ url: `${baseUrl ?? ""}/api/tags`, headers: {} }];
    case "bedrock": {
      const host = `bedrock.${region ?? ""}.${awsDomain(region ?? "")}`;
      const path = "/inference-profiles";
      const query = "maxResults=1000";
      const keys = { accessKeyId: secrets.accessKeyId?.trim() ?? "", secretAccessKey: secrets.secretAccessKey?.trim() ?? "" };
      return [{ url: `https://${host}${path}?${query}`, headers: signAws({ host, path, query }, { region: region ?? "", service: "bedrock" }, keys, now) }];
    }
  }
}

/** OpenAI lists everything it serves; only those that can chat are offered. */
const isOpenAiChat = (id: string): boolean =>
  /^(gpt-|o\d|chatgpt-)/u.test(id) && !/audio|realtime|tts|transcribe|image|embedding|moderation|search|instruct/u.test(id);

type Item = Record<string, unknown>;

const items = (value: unknown): readonly Item[] =>
  Array.isArray(value) ? value.filter((one): one is Item => typeof one === "object" && one !== null) : [];

/** A name from the network, on one line and of a sane length, or `""`. */
const clean = (value: unknown): string =>
  typeof value === "string" && value.length <= MAX_ID_CHARS ? value.replace(/\p{C}/gu, "").trim() : "";

export function parseModels(provider: ProviderId, body: unknown): readonly ModelChoice[] {
  const source = (typeof body === "object" && body !== null ? body : {}) as Item;
  const choice = (id: unknown, label: unknown): ModelChoice => ({ id: clean(id), label: clean(label) || clean(id) });
  const found = ((): readonly ModelChoice[] => {
    switch (provider) {
      case "anthropic":
        return items(source.data).map((one) => choice(one.id, one.display_name));
      case "openai":
        return items(source.data)
          .filter((one) => isOpenAiChat(clean(one.id)))
          .sort((a, b) => Number(b.created ?? 0) - Number(a.created ?? 0))
          .map((one) => choice(one.id, one.id));
      case "openrouter":
        // The agent works through tools: a model without them cannot run it.
        return items(source.data)
          .filter((one) => Array.isArray(one.supported_parameters) && one.supported_parameters.includes("tools"))
          .map((one) => choice(one.id, one.name));
      case "ollama":
        return items(source.models).map((one) => choice(one.name, one.name));
      case "bedrock":
        return items(source.inferenceProfileSummaries).map((one) => choice(one.inferenceProfileId, one.inferenceProfileName));
    }
  })();
  const seen = new Set<string>();
  return found
    .filter(({ id }) => {
      const isNew = id !== "" && !seen.has(id);
      seen.add(id);
      return isNew;
    })
    .slice(0, MAX_MODELS);
}
