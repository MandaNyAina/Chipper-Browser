import { describe, expect, it, vi } from "vitest";
import type { FetchFunction } from "./capped-fetch";
import { listModels } from "./model-list";

const answer = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));
const anthropic = { provider: "anthropic", region: null, baseUrl: null } as const;

describe("listModels", () => {
  it("sends the key in a header and follows no redirect", async () => {
    const fetch = vi.fn<FetchFunction>(() => answer({ data: [{ id: "m" }] }));
    expect(await listModels(fetch, anthropic, { apiKey: "sk-secret" })).toEqual([{ id: "m", label: "m" }]);
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", headers: { "x-api-key": "sk-secret" } });
    expect(fetch.mock.calls[0]?.[0]).not.toContain("sk-secret");
  });

  it("tells a refused key without quoting it", async () => {
    await expect(listModels(() => answer({}, 401), anthropic, { apiKey: "sk-secret" })).rejects.toThrow("The provider refused this key.");
  });

  it("stops at the key check of OpenRouter", async () => {
    const fetch = vi.fn<FetchFunction>(() => answer({}, 401));
    await expect(listModels(fetch, { provider: "openrouter", region: null, baseUrl: null }, { apiKey: "k" })).rejects.toThrow("refused");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not call a Bedrock key refused when it only cannot list", async () => {
    const bedrock = { provider: "bedrock", region: "us-east-1", baseUrl: null } as const;
    await expect(listModels(() => answer({}, 403), bedrock, {})).rejects.toThrow("cannot list the models");
  });
});
