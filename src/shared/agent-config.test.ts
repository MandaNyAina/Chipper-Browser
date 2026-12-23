import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_MODELS,
  isAccountHost,
  isProviderReady,
  normalizeAccount,
  parseProviderSettings,
  supportsVision,
} from "./agent-config";

const bedrockKeys = { accessKeyId: "AKIA_TEST", secretAccessKey: "secret" };

describe("parseProviderSettings", () => {
  it("rejects an unknown provider", () => {
    for (const raw of [{ provider: "gemini" }, { provider: "toString" }, {}, null, "anthropic", []]) {
      expect(() => parseProviderSettings(raw)).toThrow(ConfigError);
    }
  });

  it("replicate is not a provider", () => {
    expect(() => parseProviderSettings({ provider: "replicate", model: "x" })).toThrow(ConfigError);
  });

  it("fills in the default model and drops fields the provider does not use", () => {
    expect(parseProviderSettings({ provider: "anthropic", model: "  ", region: "x", baseUrl: "http://evil.test" })).toEqual({
      provider: "anthropic",
      model: DEFAULT_MODELS.anthropic,
      region: null,
      baseUrl: null,
    });
  });

  it("has the planned default models", () => {
    expect(DEFAULT_MODELS).toEqual({
      anthropic: "claude-sonnet-5-6",
      openai: "gpt-5.6-terra",
      bedrock: "global.anthropic.claude-sonnet-5-6",
      openrouter: "anthropic/claude-sonnet-5.6",
      ollama: "llama3.1",
    });
  });

  it("refuses a model that is not a short line of text", () => {
    for (const model of [5, "a\nb", "a".repeat(201)]) {
      expect(() => parseProviderSettings({ provider: "openai", model })).toThrow(ConfigError);
    }
  });

  it("bedrock needs a region and both keys", () => {
    for (const region of [undefined, null, "", "not a region", "us-east-1.evil.test/"]) {
      expect(() => parseProviderSettings({ provider: "bedrock", region })).toThrow(ConfigError);
    }
    const settings = parseProviderSettings({ provider: "bedrock", region: " eu-west-3 " });
    expect(settings.region).toBe("eu-west-3");
    expect(isProviderReady(settings, {})).toBe(false);
    expect(isProviderReady(settings, { accessKeyId: "AKIA_TEST" })).toBe(false);
    expect(isProviderReady(settings, { secretAccessKey: "secret" })).toBe(false);
    expect(isProviderReady(settings, { apiKey: "k" })).toBe(false);
    expect(isProviderReady(settings, bedrockKeys)).toBe(true);
    expect(isProviderReady({ ...settings, region: null }, bedrockKeys)).toBe(false);
  });

  it("ollama is ready without a secret and only accepts http(s) addresses", () => {
    const settings = parseProviderSettings({ provider: "ollama" });
    expect(settings.baseUrl).toBe("http://localhost:11434");
    expect(isProviderReady(settings, {})).toBe(true);
    expect(parseProviderSettings({ provider: "ollama", baseUrl: "https://box.lan:1234/" }).baseUrl).toBe(
      "https://box.lan:1234",
    );
    for (const baseUrl of ["file:///etc/passwd", "ftp://a.test", "localhost:11434", "nonsense", "http://u:p@a.test"]) {
      expect(() => parseProviderSettings({ provider: "ollama", baseUrl })).toThrow(ConfigError);
    }
  });

  it("refuses a server address that grows too long once encoded", () => {
    const baseUrl = `http://a.test/${"é".repeat(1000)}`;
    expect(() => parseProviderSettings({ provider: "ollama", baseUrl })).toThrow(ConfigError);
  });

  it("the other providers need a non-blank API key", () => {
    for (const provider of ["anthropic", "openai", "openrouter"]) {
      const settings = parseProviderSettings({ provider });
      expect(isProviderReady(settings, {})).toBe(false);
      expect(isProviderReady(settings, { apiKey: "  " })).toBe(false);
      expect(isProviderReady(settings, { apiKey: "k" })).toBe(true);
    }
  });

  it("only ollama is without vision", () => {
    expect(supportsVision(parseProviderSettings({ provider: "ollama" }))).toBe(false);
    expect(supportsVision(parseProviderSettings({ provider: "anthropic" }))).toBe(true);
  });
});

describe("accounts", () => {
  it("normalizes a URL or a host to a lower-case host", () => {
    expect(normalizeAccount(" https://Admin.Shopify.com/store/x?a=1 ")).toBe("admin.shopify.com");
    expect(normalizeAccount("Shopify.COM.")).toBe("shopify.com");
    expect(normalizeAccount("shopify.com:443/path")).toBe("shopify.com");
    expect(normalizeAccount("localhost")).toBe("localhost");
  });

  it("refuses what is not a web site", () => {
    for (const input of ["", "  ", "com", "not a host", "file:///x", "chipper://history", "javascript:alert(1)", "a@b.com", "*.shopify.com", ".com"]) {
      expect(normalizeAccount(input), input).toBeNull();
    }
  });

  it("refuses a host longer than a host name can be", () => {
    const label = "a".repeat(62);
    const longest = `${label}.${label}.${label}.${"b".repeat(60)}.com`;
    expect(longest).toHaveLength(253);
    expect(normalizeAccount(longest)).toBe(longest);
    expect(normalizeAccount(`b${longest}`)).toBeNull();
  });

  it("a subdomain of a listed account is an account, evil-shopify.com is not shopify.com", () => {
    expect(isAccountHost("shopify.com", ["shopify.com"])).toBe(true);
    expect(isAccountHost("Admin.Shopify.com.", ["shopify.com"])).toBe(true);
    expect(isAccountHost("evil-shopify.com", ["shopify.com"])).toBe(false);
    expect(isAccountHost("shopify.com.evil.test", ["shopify.com"])).toBe(false);
    expect(isAccountHost("shopify.com", ["admin.shopify.com"])).toBe(false);
    expect(isAccountHost("shopify.com", [])).toBe(false);
  });
});
