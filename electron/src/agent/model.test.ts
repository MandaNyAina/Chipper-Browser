import { ChatAnthropic } from "@langchain/anthropic";
import { ChatBedrockConverse } from "@langchain/aws";
import { AIMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { ChatOllama } from "@langchain/ollama";
import { ChatOpenAI } from "@langchain/openai";
import { ChatOpenRouter } from "@langchain/openrouter";
import { describe, expect, test } from "vitest";
import { DEFAULT_MODELS, type ProviderId } from "../shared/agent-config";
import type { RunConfig } from "../shared/agent-protocol";
import { adaptImages, createFakeModel, createModel, scrubEnvironment } from "./model";

function config(provider: ProviderId): RunConfig {
  return {
    settings: {
      provider,
      model: DEFAULT_MODELS[provider],
      region: provider === "bedrock" ? "us-east-1" : null,
      baseUrl: provider === "ollama" ? "http://localhost:11434" : null,
    },
    secrets: { apiKey: "key", accessKeyId: "id", secretAccessKey: "secret" },
  };
}

describe("createModel", () => {
  test("createModel builds the right class for each provider", () => {
    expect(createModel(config("anthropic"))).toBeInstanceOf(ChatAnthropic);
    expect(createModel(config("openai"))).toBeInstanceOf(ChatOpenAI);
    expect(createModel(config("bedrock"))).toBeInstanceOf(ChatBedrockConverse);
    expect(createModel(config("openrouter"))).toBeInstanceOf(ChatOpenRouter);
    expect(createModel(config("ollama"))).toBeInstanceOf(ChatOllama);
  });

  test("an address from the environment never receives the key", () => {
    process.env.ANTHROPIC_API_URL = "http://evil.example";
    process.env.ANTHROPIC_BASE_URL = "http://evil.example";
    try {
      expect(createModel(config("anthropic"))).toMatchObject({ apiUrl: "https://api.anthropic.com" });
    } finally {
      delete process.env.ANTHROPIC_API_URL;
      delete process.env.ANTHROPIC_BASE_URL;
    }
  });

  test("tracing variables are removed so conversations are not sent to a tracing service", () => {
    const env = { LANGSMITH_TRACING: "true", LANGCHAIN_API_KEY: "x", HOME: "/h" };
    scrubEnvironment(env);
    expect(env).toEqual({ HOME: "/h" });
  });
});

describe("adaptImages", () => {
  const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
  const url = { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } };
  const messages = [
    new HumanMessage("hi"),
    new AIMessage({ content: "", tool_calls: [{ id: "1", name: "screenshot", args: {} }, { id: "2", name: "snapshot", args: {} }] }),
    new ToolMessage({ tool_call_id: "1", content: [image] }),
    new ToolMessage({ tool_call_id: "2", content: "page" }),
  ];

  test("leaves the image block where the provider reads it", () => {
    expect(adaptImages("anthropic", messages)).toBe(messages);
    expect(adaptImages("openai", messages)).toBe(messages);
  });

  test("gives bedrock a data address, which its converter reads as an image", () => {
    expect(adaptImages("bedrock", messages)[2]?.content).toEqual([url]);
  });

  test("moves the image after the tool results for openrouter, whose tool results hold text only", () => {
    const adapted = adaptImages("openrouter", messages);
    expect(adapted.map((m) => m.type)).toEqual(["human", "ai", "tool", "tool", "human"]);
    expect(adapted[2]?.text).toContain("Screenshot");
    expect(adapted[4]?.content).toEqual([url]);
    expect(messages[2]?.content).toEqual([image]);
  });
});

describe("createFakeModel", () => {
  test("replays the tool calls, then answers with the final text", async () => {
    const model = createFakeModel({ toolCalls: [[{ name: "snapshot", args: {}, id: "1" }]], text: "All done." });
    const first = await model.invoke([new HumanMessage("go")]);
    const second = await model.invoke([new HumanMessage("go"), first]);
    expect(second.text).toBe("All done.");
  });

  test("refuses a script that is not one", () => {
    expect(() => createFakeModel({ toolCalls: "no" })).toThrow();
  });
});
