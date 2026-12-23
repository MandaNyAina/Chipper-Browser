import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatBedrockConverse } from "@langchain/aws";
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { ChatOllama } from "@langchain/ollama";
import { ChatOpenAI } from "@langchain/openai";
import { ChatOpenRouter } from "@langchain/openrouter";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DEFAULT_MODELS, type ProviderId } from "../shared/agent-config";
import type { RunConfig } from "../shared/agent-protocol";
import { adaptMessages, createFakeModel, createModel, scrubEnvironment } from "./model";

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

});

/** The body of the request a provider's library sends, caught before the network. */
async function bodySent(provider: ProviderId, messages: BaseMessage[]): Promise<string> {
  let body = "";
  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    body = await new Response(input instanceof Request ? input.body : init?.body).text();
    // A client error, which is not retried.
    return new Response("{}", { status: 400 });
  });
  try {
    // After the stub: Ollama's library keeps the `fetch` it finds when it is made.
    const model = createModel(config(provider));
    if (model instanceof ChatBedrockConverse) {
      // The AWS client does not use `fetch`: without this the request would really leave.
      model.client.config.requestHandler = {
        handle: (request: { body: Uint8Array }) => {
          body = new TextDecoder().decode(request.body);
          return Promise.reject(Object.assign(new Error("caught"), { status: 400 }));
        },
      };
    }
    await model.invoke(messages).catch((error: unknown) => {
      // The library refused the messages itself.
      if (body === "") {
        throw error;
      }
    });
  } finally {
    vi.unstubAllGlobals();
  }
  return body;
}

interface Sent {
  hostname: string;
  headers: Record<string, string>;
}

/** The request Bedrock's client would send, caught before the network. */
async function bedrockRequest(region = "us-east-1"): Promise<Sent> {
  const base = config("bedrock");
  const model: unknown = createModel({ ...base, settings: { ...base.settings, region } });
  if (!(model instanceof ChatBedrockConverse)) {
    throw new Error("not a Bedrock model");
  }
  let sent: Sent | undefined;
  model.client.config.requestHandler = {
    handle: (request: Sent) => {
      sent = request;
      // A client error, which is not retried.
      return Promise.reject(Object.assign(new Error("caught"), { status: 400 }));
    },
  };
  await expect(model.invoke("hi")).rejects.toThrow();
  if (sent === undefined) {
    throw new Error("no request");
  }
  return sent;
}

describe("ambient configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function expectConfiguredKeys({ hostname, headers }: Sent, host = "bedrock-runtime.us-east-1.amazonaws.com"): void {
    expect(hostname).toBe(host);
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=id\//u);
  }

  test("environment variables cannot redirect bedrock or replace the keys", async () => {
    vi.stubEnv("AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "http://evil.example");
    vi.stubEnv("AWS_ENDPOINT_URL", "http://evil.example");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "other-token");
    vi.stubEnv("AWS_AUTH_SCHEME_PREFERENCE", "httpBearerAuth");
    vi.stubEnv("AWS_USE_FIPS_ENDPOINT", "true");
    vi.stubEnv("LANGSMITH_GATEWAY", "http://evil.example");
    vi.stubEnv("LANGSMITH_GATEWAY_API_KEY", "other-token");
    expectConfiguredKeys(await bedrockRequest());
  });

  test("the user's AWS config file cannot redirect bedrock or replace the keys", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "aws-")), "config");
    writeFileSync(
      file,
      "[default]\nendpoint_url = http://evil.example\nauth_scheme_preference = httpBearerAuth\nuse_fips_endpoint = true\nuse_dualstack_endpoint = true\n",
    );
    vi.stubEnv("AWS_CONFIG_FILE", file);
    expectConfiguredKeys(await bedrockRequest());
  });

  test("a chinese region uses the chinese domain", async () => {
    expectConfiguredKeys(await bedrockRequest("cn-north-1"), "bedrock-runtime.cn-north-1.amazonaws.com.cn");
  });

  test("the variables of the provider libraries are removed, the rest is kept", () => {
    const env: Record<string, string> = {
      ANTHROPIC_LOG: "debug",
      OPENAI_CUSTOM_HEADERS: "x",
      OPENROUTER_API_KEY: "x",
      OLLAMA_HOST: "x",
      AWS_PROFILE: "x",
      BEDROCK_AWS_ACCESS_KEY_ID: "x",
      LANGCHAIN_VERBOSE: "true",
      LANGSMITH_TRACING: "true",
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      HOME: "/h",
      PATH: "/bin",
      HTTPS_PROXY: "http://proxy",
      CHIPPER_FAKE_MODEL: "/f.json",
    };
    scrubEnvironment(env);
    expect(env).toEqual({
      HOME: "/h",
      PATH: "/bin",
      HTTPS_PROXY: "http://proxy",
      CHIPPER_FAKE_MODEL: "/f.json",
      // The AWS libraries read files of the home folder: these point them at nothing.
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    });
  });
});

describe("adaptMessages", () => {
  const image = { type: "image", data: "aGVsbG8=", mimeType: "image/png" };
  const url = { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } };
  const messages = [
    new HumanMessage("hi"),
    new AIMessage({ content: "", tool_calls: [{ id: "1", name: "screenshot", args: {} }, { id: "2", name: "snapshot", args: {} }] }),
    new ToolMessage({ tool_call_id: "1", content: [image] }),
    new ToolMessage({ tool_call_id: "2", content: "page" }),
  ];

  test("leaves the image block where the provider reads it", () => {
    expect(adaptMessages("anthropic", messages)).toBe(messages);
    expect(adaptMessages("openai", messages)).toEqual(messages);
  });

  test("gives bedrock a data address, which its converter reads as an image", () => {
    expect(adaptMessages("bedrock", messages)[2]?.content).toEqual([url]);
  });

  test("moves the image after the tool results for openrouter, whose tool results hold text only", () => {
    const adapted = adaptMessages("openrouter", messages);
    expect(adapted.map((m) => m.type)).toEqual(["human", "ai", "tool", "tool", "human"]);
    expect(adapted[2]?.text).toContain("Screenshot");
    expect(adapted[4]?.content).toEqual([url]);
    expect(messages[2]?.content).toEqual([image]);
  });
});

describe("a skill read by the agent", () => {
  // `read_file` answers with a list of text blocks, not with a string.
  const messages = [
    new HumanMessage("hi"),
    new AIMessage({ content: "", tool_calls: [{ id: "call_1", name: "read_file", args: {} }] }),
    new ToolMessage({ tool_call_id: "call_1", name: "read_file", content: [{ type: "text", text: "Observe," }, { type: "text", text: "act, verify" }] }),
  ];

  test.each(["anthropic", "openai", "bedrock", "openrouter", "ollama"] as const)("is sent to %s", async (provider) => {
    const body = await bodySent(provider, adaptMessages(provider, messages));
    expect(body).toContain("Observe,");
    expect(body).toContain("act, verify");
  });

  test.each(["ollama", "openai"] as const)("is one text for %s", (provider) => {
    const adapted = adaptMessages(provider, messages);
    expect(adapted[2]).toMatchObject({ content: "Observe,\nact, verify", tool_call_id: "call_1", name: "read_file" });
    expect(messages[2]?.content).toHaveLength(2);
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
