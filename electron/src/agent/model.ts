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
import type { ProviderId } from "../shared/agent-config";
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
      return new ChatBedrockConverse({
        ...common,
        region: settings.region ?? "",
        credentials: { accessKeyId: secrets.accessKeyId ?? "", secretAccessKey: secrets.secretAccessKey ?? "" },
      });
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

/**
 * The messages with screenshots in the shape the provider's library turns into an image. Bedrock's
 * sends the standard block as base64 text; OpenRouter only takes images in a user message.
 */
export function adaptImages(provider: ProviderId, messages: BaseMessage[]): BaseMessage[] {
  if (provider !== "bedrock" && provider !== "openrouter") {
    return messages;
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
    out.push(new ToolMessage({ content, tool_call_id: message.tool_call_id, ...(message.name === undefined ? {} : { name: message.name }) }));
  }
  flush();
  return out;
}

/** Removes the variables that make LangChain send every conversation to a tracing service. */
export function scrubEnvironment(env: Record<string, string | undefined>): void {
  for (const name of Object.keys(env)) {
    if (/^(LANGSMITH|LANGCHAIN)_/u.test(name)) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- `process.env` cannot be rebuilt.
      delete env[name];
    }
  }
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
