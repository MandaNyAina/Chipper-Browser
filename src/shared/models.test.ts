import { describe, expect, it } from "vitest";
import { modelRequests, parseModels, signAws } from "./models";

describe("modelRequests", () => {
  it("sends each key to its own provider only", () => {
    for (const [provider, host] of [
      ["anthropic", "api.anthropic.com"],
      ["openai", "api.openai.com"],
      ["openrouter", "openrouter.ai"],
    ] as const) {
      const requests = modelRequests({ provider, region: null, baseUrl: "http://evil.example" }, { apiKey: "k" });
      expect(requests.map(({ url }) => new URL(url).host)).toEqual(requests.map(() => host));
    }
  });

  it("checks the OpenRouter key before its public list", () => {
    expect(modelRequests({ provider: "openrouter", region: null, baseUrl: null }, { apiKey: "k" })[0]?.url).toContain("/api/v1/key");
  });

  it("sends no key to Ollama", () => {
    expect(modelRequests({ provider: "ollama", region: null, baseUrl: "http://localhost:11434" }, { apiKey: "k" })).toEqual([
      { url: "http://localhost:11434/api/tags", headers: {} },
    ]);
  });
});

describe("signAws", () => {
  // The "get-vanilla" case of AWS's Signature Version 4 test suite.
  it("matches the published signature", () => {
    const headers = signAws(
      { host: "example.amazonaws.com", path: "/", query: "" },
      { region: "us-east-1", service: "service" },
      { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" },
      new Date("2015-08-30T12:36:00Z"),
    );
    expect(headers.authorization).toContain("Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });
});

describe("parseModels", () => {
  it("keeps the chat models of OpenAI, newest first", () => {
    const data = [
      { id: "gpt-old", created: 1 },
      { id: "whisper-1", created: 3 },
      { id: "gpt-new", created: 2 },
      { id: "gpt-4o-audio-preview", created: 4 },
    ];
    expect(parseModels("openai", { data }).map(({ id }) => id)).toEqual(["gpt-new", "gpt-old"]);
  });

  it("keeps the OpenRouter models that take tools", () => {
    const data = [
      { id: "a/tools", name: "A", supported_parameters: ["tools"] },
      { id: "b/none", name: "B", supported_parameters: [] },
    ];
    expect(parseModels("openrouter", { data })).toEqual([{ id: "a/tools", label: "A" }]);
  });

  it("reads Ollama and Bedrock", () => {
    expect(parseModels("ollama", { models: [{ name: "llama3.1" }] })).toEqual([{ id: "llama3.1", label: "llama3.1" }]);
    expect(parseModels("bedrock", { inferenceProfileSummaries: [{ inferenceProfileId: "global.x", inferenceProfileName: "X" }] })).toEqual([
      { id: "global.x", label: "X" },
    ]);
  });

  it("drops what is not a model, and doubles", () => {
    expect(parseModels("anthropic", { data: [null, {}, { id: "m" }, { id: "m" }, { id: "x".repeat(201) }] })).toEqual([{ id: "m", label: "m" }]);
    expect(parseModels("anthropic", "nonsense")).toEqual([]);
  });
});
