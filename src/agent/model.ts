/** The chat model of a run, built from the user's settings. */

import { ChatAnthropic } from "@langchain/anthropic";
import { ChatBedrockConverse } from "@langchain/aws";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { ChatOllama } from "@langchain/ollama";
import { ChatOpenAI } from "@langchain/openai";
import { ChatOpenRouter } from "@langchain/openrouter";
import { FakeToolCallingModel } from "langchain";
import { z } from "zod";
import type { ProviderSecrets, ProviderId } from "../shared/agent-config";
import type { RunConfig } from "../shared/agent-protocol";

/** Few enough that an unreachable server is reported within seconds. */
const MAX_RETRIES = 2;

/**
 * The model of the configured provider. Every address and credential is given explicitly: the
 * provider libraries otherwise read them from the environment, which could send a key elsewhere.
 */
export function createModel({ settings, secrets }: RunConfig): BaseChatModel {
  const { provider, model } = settings;
  const apiKey = secrets.apiKey ?? "";
  const common = { model, maxRetries: MAX_RETRIES };
  switch (provider) {
    case "anthropic":
      return new ChatAnthropic({ ...common, apiKey, anthropicApiUrl: "https://api.anthropic.com" });
    case "openai":
      // The responses API: the completions one cannot carry a screenshot in a tool result.
      return new ChatOpenAI({ ...common, apiKey, useResponsesApi: true, configuration: { baseURL: "https://api.openai.com/v1" } });
    case "openrouter":
      return new ChatOpenRouter({ ...common, apiKey, baseURL: "https://openrouter.ai/api/v1" });
    case "bedrock":
      return bedrockModel(common, settings.region ?? "", secrets);
    case "ollama":
      return new ChatOllama({ ...common, baseUrl: settings.baseUrl ?? "" });
  }
}

interface Image {
  type: "image";
  data: string;
  mimeType: string;
}

const isImage = (block: unknown): block is Image =>
  typeof block === "object" && block !== null && "type" in block && block.type === "image" && "data" in block && "mimeType" in block;

const dataUrl = ({ data, mimeType }: Image): { type: "image_url"; image_url: { url: string } } => ({
  type: "image_url",
  image_url: { url: `data:${mimeType};base64,${data}` },
});

const isText = (block: unknown): block is { text: string } =>
  typeof block === "object" && block !== null && "text" in block && typeof block.text === "string";

/**
 * The messages with tool results in the shape the provider's library reads. Bedrock's sends the
 * standard image block as base64 text; OpenRouter only takes images in a user message; Ollama's
 * refuses a list of blocks, which is what `read_file` gives for a skill. OpenAI's reads one text as
 * well as a list: it gets the plain form too.
 */
export function adaptMessages(provider: ProviderId, messages: BaseMessage[]): BaseMessage[] {
  if (provider === "anthropic") {
    return messages;
  }
  if (provider === "ollama" || provider === "openai") {
    return messages.map((message) => {
      const blocks: unknown = ToolMessage.isInstance(message) ? message.content : null;
      // Ollama gets no screenshot, so nothing but text is lost there.
      return ToolMessage.isInstance(message) && Array.isArray(blocks) && (provider === "ollama" || blocks.every(isText))
        ? withContent(message, textOf(blocks))
        : message;
    });
  }
  const out: BaseMessage[] = [];
  let moved: ReturnType<typeof dataUrl>[] = [];
  const flush = (): void => {
    if (moved.length > 0) {
      out.push(new HumanMessage({ content: moved }));
      moved = [];
    }
  };
  for (const message of messages) {
    if (!ToolMessage.isInstance(message)) {
      flush();
      out.push(message);
      continue;
    }
    const images = Array.isArray(message.content) ? (message.content as unknown[]).filter(isImage) : [];
    if (images.length === 0) {
      out.push(message);
      continue;
    }
    let content: ToolMessage["content"] = images.map(dataUrl);
    if (provider === "openrouter") {
      moved.push(...images.map(dataUrl));
      content = "Screenshot attached below.";
    }
    out.push(withContent(message, content));
  }
  flush();
  return out;
}

const textOf = (blocks: readonly unknown[]): string =>
  blocks
    .filter(isText)
    .map(({ text }) => text)
    .join("\n");

function withContent({ tool_call_id, name }: ToolMessage, content: ToolMessage["content"]): ToolMessage {
  return new ToolMessage({ content, tool_call_id, ...(name === undefined ? {} : { name }) });
}

/** The DNS suffix of the region's partition. The isolated (`us-iso*`) ones are not served: they fail closed. */
function awsDomain(region: string): string {
  if (region.startsWith("cn-")) {
    return "amazonaws.com.cn";
  }
  return region.startsWith("eusc-") ? "amazonaws.eu" : "amazonaws.com";
}

/**
 * Bedrock's library and the AWS SDK read endpoints, a bearer token and the signing method from the
 * environment and from `~/.aws/config`. Each is pinned here, so that only the configured keys are
 * used, against AWS.
 */
function bedrockModel(common: { model: string; maxRetries: number }, region: string, secrets: ProviderSecrets): ChatBedrockConverse {
  return new ChatBedrockConverse({
    ...common,
    region,
    endpointHost: `bedrock-runtime.${region}.${awsDomain(region)}`,
    credentials: { accessKeyId: secrets.accessKeyId ?? "", secretAccessKey: secrets.secretAccessKey ?? "" },
    // Empty, not absent: absent is read from AWS_BEARER_TOKEN_BEDROCK and replaces the keys.
    bedrockBearerToken: "",
    clientOptions: { authSchemePreference: ["sigv4"], useFipsEndpoint: false, useDualstackEndpoint: false },
  });
}

/**
 * Removes the variables through which the provider libraries would take an address, a credential,
 * extra headers or debug logging of the conversations. Proxy variables are kept: they are the
 * user's network setup, and TLS still protects the request.
 */
export function scrubEnvironment(env: Record<string, string | undefined>): void {
  for (const name of Object.keys(env)) {
    if (/^(ANTHROPIC|OPENAI|OPENROUTER|OLLAMA|AWS|BEDROCK|LANGCHAIN|LANGSMITH)_/u.test(name) || name === "NODE_TLS_REJECT_UNAUTHORIZED") {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- `process.env` cannot be rebuilt.
      delete env[name];
    }
  }
  // The AWS SDK also reads these two files of the home folder.
  env.AWS_CONFIG_FILE = "/dev/null";
  env.AWS_SHARED_CREDENTIALS_FILE = "/dev/null";
}

const SCRIPT = z.object({
  toolCalls: z.array(z.array(z.object({ name: z.string(), args: z.record(z.string(), z.unknown()), id: z.string() }))),
  text: z.string(),
});

/** Replays scripted tool calls, then answers with the scripted text. */
class ScriptedModel extends FakeToolCallingModel {
  private turn = 0;

  constructor(private readonly script: z.infer<typeof SCRIPT>) {
    super({});
  }

  override bindTools(): this {
    return this;
  }

  override _generate(): Promise<ChatResult> {
    const calls = this.script.toolCalls[this.turn++];
    const content = calls === undefined ? this.script.text : "";
    const message = new AIMessage({ content, tool_calls: calls ?? [] });
    return Promise.resolve({ generations: [{ text: content, message }] });
  }
}

/** The model of the end-to-end tests (`CHIPPER_FAKE_MODEL`). Throws on a malformed script. */
export function createFakeModel(script: unknown): BaseChatModel {
  return new ScriptedModel(SCRIPT.parse(script));
}
