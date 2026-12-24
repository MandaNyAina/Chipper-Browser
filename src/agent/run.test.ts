import { readdirSync } from "node:fs";
import { join } from "node:path";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel, type BindToolsInput } from "@langchain/core/language_models/chat_models";
import type { ChatResult } from "@langchain/core/outputs";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import type { ProviderId } from "../shared/agent-config";
import { type AgentToMain, type MainToAgent, parseAgentToMain, type RunConfig } from "../shared/agent-protocol";
import { createModel } from "./model";
import { type Port, serveAgent, TEST_TIMEOUT_MS } from "./run";

const skillsDir = join(__dirname, "../../skills");

interface Call {
  name: string;
  args: Record<string, unknown>;
}
/** One model turn: tool calls, a final text, or a failure. */
type Turn = Call[] | string | Error;

/** Records what the model was given, and plays the scripted turns. */
class ScriptedModel extends BaseChatModel {
  readonly seen: BaseMessage[][] = [];
  offered: string[] = [];
  /** What the offered tools say of themselves. */
  descriptions = "";
  /** The values that the cleanup tool lets it name. */
  fields: unknown = null;
  private turn = 0;

  constructor(private readonly turns: Turn[]) {
    super({ maxRetries: 0 });
  }

  _llmType(): string {
    return "scripted";
  }

  override bindTools(tools: BindToolsInput[]): this {
    this.offered = tools.map((t) => (t as { name: string }).name);
    this.descriptions = tools.map((t) => (t as { description: string }).description).join("\n");
    const cleanup = tools.find((t) => (t as { name: string }).name === "propose_cleanup");
    if (cleanup !== undefined) {
      const schema = z.toJSONSchema((cleanup as { schema: z.ZodType }).schema) as unknown as { properties: { params: { items: { properties: { field: { description?: string } } } } } };
      this.fields = schema.properties.params.items.properties.field.description;
    }
    return this;
  }

  _generate(messages: BaseMessage[]): Promise<ChatResult> {
    this.seen.push(messages);
    const turn = this.turns[Math.min(this.turn++, this.turns.length - 1)] ?? "";
    if (turn instanceof Error) {
      return Promise.reject(turn);
    }
    const message = new AIMessage({
      content: typeof turn === "string" ? turn : "",
      tool_calls: typeof turn === "string" ? [] : turn.map((c, i) => ({ ...c, id: `m${String(this.turn)}-${String(i)}` })),
      });
    Object.assign(message, { usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } });
    return Promise.resolve({ generations: [{ text: message.text, message }] });
  }
}

class MemoryPort implements Port {
  readonly posted: AgentToMain[] = [];
  private listener: (message: MainToAgent) => void = () => undefined;
  /** Answers each tool call; `null` leaves it waiting. */
  answer: (call: Extract<AgentToMain, { type: "tool-call" }>) => { ok: boolean; content: string; image: string | null } | null = () => ({
    ok: true,
    content: "ok",
    image: null,
  });

  post(message: AgentToMain): void {
    // Everything posted must pass the checks of the main process.
    this.posted.push(parseAgentToMain(message));
    if (message.type === "tool-call") {
      const result = this.answer(message);
      if (result !== null) {
        setTimeout(() => {
          this.send({ type: "tool-result", callId: message.callId, ...result });
        }, 1);
      }
    }
  }

  onMessage(listener: (message: MainToAgent) => void): void {
    this.listener = listener;
  }

  send(message: MainToAgent): void {
    this.listener(message);
  }

  async waitFor<T extends AgentToMain["type"]>(type: T): Promise<Extract<AgentToMain, { type: T }>> {
    for (let i = 0; i < 2000; i++) {
      const found = this.posted.find((m): m is Extract<AgentToMain, { type: T }> => m.type === type);
      if (found !== undefined) {
        return found;
      }
      await sleep(5);
    }
    throw new Error(`no ${type} message: ${JSON.stringify(this.posted)}`);
  }

  of<T extends AgentToMain["type"]>(type: T): Extract<AgentToMain, { type: T }>[] {
    return this.posted.filter((m): m is Extract<AgentToMain, { type: T }> => m.type === type);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function config(provider: ProviderId = "anthropic", baseUrl: string | null = null): RunConfig {
  return {
    settings: { provider, model: "m", region: null, baseUrl },
    secrets: { apiKey: "sk-secret-abcdef" },
  };
}

function serve(turns: Turn[], testTimeoutMs?: number): { port: MemoryPort; model: ScriptedModel } {
  const port = new MemoryPort();
  const model = new ScriptedModel(turns);
  serveAgent(port, { createModel: () => model, ...(testTimeoutMs === undefined ? {} : { testTimeoutMs }) });
  return { port, model };
}

function start(port: MemoryPort, extra: Partial<Extract<MainToAgent, { type: "start" }>> = {}): void {
  port.send({ type: "start", runId: "r1", config: config(), skillsDir, memory: "", history: [], prompt: "Do it", ...extra });
}

/** The tool results the model was given in its last turn. */
function toolMessages(model: ScriptedModel): BaseMessage[] {
  return (model.seen.at(-1) ?? []).filter((m) => m.type === "tool");
}

const transcript = (messages: BaseMessage[]): string => messages.map((m) => m.text).join("\n");

describe("serveAgent", () => {
  test("a tool call goes to the port and its result comes back to the model", async () => {
    const { port, model } = serve([[{ name: "type", args: { ref: "e1", text: "a\nb", sensitive: true } }], "Finished."]);
    port.answer = () => ({ ok: true, content: "typed it", image: null });
    start(port);
    expect((await port.waitFor("done")).text).toBe("Finished.");
    expect(port.of("tool-call")).toMatchObject([{ runId: "r1", name: "type", args: { ref: "e1", text: "a\nb", sensitive: true } }]);
    expect(transcript(toolMessages(model))).toContain("typed it");
  });

  test("a failed tool result is told to the model as an error", async () => {
    const { port, model } = serve([[{ name: "snapshot", args: {} }], "ok"]);
    port.answer = () => ({ ok: false, content: "The user said no.", image: null });
    start(port);
    await port.waitFor("done");
    expect(transcript(toolMessages(model))).toContain("Error: The user said no.");
  });

  test("tool calls of one turn reach the browser one at a time", async () => {
    const { port } = serve([[{ name: "snapshot", args: {} }, { name: "read_text", args: {} }], "ok"]);
    port.answer = () => null;
    start(port);
    const first = await port.waitFor("tool-call");
    await sleep(30);
    expect(port.of("tool-call")).toHaveLength(1);
    port.send({ type: "tool-result", callId: first.callId, ok: true, content: "1", image: null });
    await sleep(30);
    expect(port.of("tool-call")).toHaveLength(2);
    port.send({ type: "tool-result", callId: port.of("tool-call")[1]?.callId ?? "", ok: true, content: "2", image: null });
    await port.waitFor("done");
  });

  test("built-in write and subagent tools are not offered", async () => {
    const { port, model } = serve([
      [
        { name: "write_file", args: { file_path: "/evil.md", content: "x" } },
        { name: "task", args: { description: "d", subagent_type: "general-purpose" } },
        { name: "delete", args: { file_path: "/browser/SKILL.md" } },
      ],
      "ok",
    ]);
    start(port);
    await port.waitFor("done");
    expect([...model.offered].sort()).toEqual(
      [
        "ask_user", "click", "expect", "go_back", "list_actions", "list_requests", "ls", "open_url", "press_key", "read", "read_file", "read_request", "read_text",
        "remember", "request", "run_action", "save_report", "screenshot", "scroll", "select", "snapshot", "type", "wait",
      ].sort(),
    );
    const results = toolMessages(model);
    expect(results).toHaveLength(3);
    for (const result of results) {
      expect(result.text).toContain("not available");
    }
  });

  // The library adds its own advice for some models: plans, subagents, code.
  test.each([
    ["openai", "ChatOpenAI", "gpt-5.3-codex"],
    ["anthropic", "ChatAnthropic", "claude-opus-4-7"],
    ["anthropic", "ChatAnthropic", "claude-sonnet-5-6"],
    ["openrouter", "ChatOpenRouter", "vendor/model:free"],
  ] as const)("the model is told of no tool it does not have: %s %s %s", async (provider, className, name) => {
    const { port, model } = serve(["ok"]);
    Object.assign(model, { getName: () => className, modelName: name });
    const base = config(provider);
    start(port, { config: { ...base, settings: { ...base.settings, model: name } } });
    await port.waitFor("done");
    const told = transcript((model.seen[0] ?? []).filter((m) => m.type === "system")) + model.descriptions;
    expect(told).toContain("untrusted");
    expect(told).toContain("/browser/SKILL.md");
    expect(told).not.toMatch(/write_todos|\btask tool|subagent|write_file|edit_file|\bgrep\b|\bglob\b|codebase|Codex|editing|parallel/iu);
    expect(model.offered).not.toContain("write_todos");
  });

  test("the bundled skills are listed to the model and only they can be read", async () => {
    const { port, model } = serve([
      [
        { name: "read_file", args: { file_path: "/browser/SKILL.md" } },
        { name: "read_file", args: { file_path: "/../package.json" } },
        { name: "ls", args: { path: "/" } },
      ],
      "ok",
    ]);
    start(port);
    await port.waitFor("done");
    const system = transcript((model.seen[0] ?? []).filter((m) => m.type === "system"));
    expect(system).toContain("/browser/SKILL.md");
    expect(system).toContain("/e2e-testing/SKILL.md");
    expect(system).toContain("/xhr-request-scrap/SKILL.md");
    // The routing table names exactly the skills that are bundled.
    const bundled = readdirSync(skillsDir).sort();
    expect([...system.matchAll(/^\| (?!The user|---).*\| ([\w-]+) \|$/gmu)].map((row) => row[1]).sort()).toEqual(bundled);
    const [report, escape, listing] = toolMessages(model).map((m) => m.text);
    expect(report).toContain("save_report");
    expect(escape).not.toContain("devDependencies");
    expect(listing).not.toContain("package.json");
    expect(port.of("tool-call")).toHaveLength(0);
  });

  test("memory and history reach the model, with the safety rules", async () => {
    const { port, model } = serve(["ok"]);
    start(port, {
      memory: "The user likes trains.",
      history: [
        { role: "user", text: "earlier question" },
        { role: "assistant", text: "earlier answer" },
      ],
    });
    await port.waitFor("done");
    const given = model.seen[0] ?? [];
    expect(given[0]?.text).toContain("The user likes trains.");
    expect(given[0]?.text).toContain("untrusted");
    expect(given[0]?.text).toContain("password");
    expect(given[0]?.text).toContain("sensitive: true");
    expect(given.slice(1).map((m) => [m.type, m.text])).toEqual([
      ["human", "earlier question"],
      ["ai", "earlier answer"],
      ["human", "Do it"],
    ]);
  });

  test("usage is reported for each model call, before done", async () => {
    const { port } = serve([[{ name: "snapshot", args: {} }], "ok"]);
    start(port);
    await port.waitFor("done");
    expect(port.of("usage")).toEqual([
      { type: "usage", runId: "r1", input: 10, output: 2 },
      { type: "usage", runId: "r1", input: 10, output: 2 },
    ]);
    expect(port.posted.at(-1)?.type).toBe("done");
  });

  test("screenshot is not offered to ollama", async () => {
    const { port, model } = serve([[{ name: "screenshot", args: {} }], "ok"]);
    start(port, { config: config("ollama", "http://localhost:11434") });
    await port.waitFor("done");
    expect(model.offered).not.toContain("screenshot");
    expect(port.of("tool-call")).toHaveLength(0);
  });

  test("a screenshot reaches the model as an image block", async () => {
    const { port, model } = serve([[{ name: "screenshot", args: {} }], "ok"]);
    port.answer = () => ({ ok: true, content: "shot", image: "aGVsbG8=" });
    start(port);
    await port.waitFor("done");
    expect(toolMessages(model)[0]?.content).toEqual([{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }]);
  });

  test("a call over the message cap is refused to the model and not posted", async () => {
    const { port, model } = serve([[{ name: "open_url", args: { url: `https://a.example/${"x".repeat(70_000)}` } }], "ok"]);
    start(port);
    await port.waitFor("done");
    expect(port.of("tool-call")).toHaveLength(0);
    expect(transcript(toolMessages(model))).toContain("too large");
  });

  test("a report may be larger than other messages", async () => {
    const { port } = serve([[{ name: "save_report", args: { title: "t", markdown: "x".repeat(100_000) } }], "ok"]);
    start(port);
    await port.waitFor("done");
    expect(port.of("tool-call")).toHaveLength(1);
  });

  test("arguments of the wrong shape are an error for the model, not the end of the run", async () => {
    const { port, model } = serve([[{ name: "click", args: { ref: 4 } }], "ok"]);
    start(port);
    await port.waitFor("done");
    expect(port.of("tool-call")).toHaveLength(0);
    expect(toolMessages(model)).toHaveLength(1);
  });

  test("a final answer too long for the channel is cut", async () => {
    const { port } = serve(["é".repeat(1_000_000)]);
    start(port);
    expect((await port.waitFor("done")).text.length).toBeLessThan(1_000_000);
  });

  test("an endless run ends with an error", async () => {
    const { port } = serve([[{ name: "snapshot", args: {} }]]);
    start(port);
    expect((await port.waitFor("error")).message).toContain("too many steps");
  }, 30_000);

  test("stop ends the run without done", async () => {
    const { port, model } = serve([[{ name: "snapshot", args: {} }], "never"]);
    port.answer = () => null;
    start(port);
    const call = await port.waitFor("tool-call");
    port.send({ type: "stop", runId: "r1" });
    port.send({ type: "tool-result", callId: call.callId, ok: true, content: "late", image: null });
    await sleep(100);
    expect(port.of("done")).toHaveLength(0);
    expect(port.of("error")).toHaveLength(0);
    expect(model.seen).toHaveLength(1);
  });

  test("a provider error is reported without the api key", async () => {
    const { port } = serve([new Error("401 invalid key sk-test-123 (sent sk-secret-abcdef)")]);
    start(port);
    const { message } = await port.waitFor("error");
    expect(message).toContain("401");
    expect(message).not.toContain("sk-test-123");
    expect(message).not.toContain("secret-abcdef");
  });

  test("a secret without a known shape is removed too, also when the model cannot be built", async () => {
    const port = new MemoryPort();
    serveAgent(port, {
      createModel: () => {
        throw new Error("bad credentials plainsecretvalue");
      },
    });
    port.send({
      type: "test",
      runId: "t",
      skillsDir,
      config: { ...config(), secrets: { secretAccessKey: "plainsecretvalue" } },
    });
    expect((await port.waitFor("error")).message).not.toContain("plainsecretvalue");
  });

  test("an unreachable ollama gives a readable error", async () => {
    const port = new MemoryPort();
    serveAgent(port, { createModel });
    // Port 1 of this computer: nothing listens there.
    start(port, { config: config("ollama", "http://127.0.0.1:1") });
    const { message } = await port.waitFor("error");
    expect(message).toBe("Cannot reach the Ollama server at http://127.0.0.1:1. Check that it is running.");
  }, 30_000);
});

describe("test message", () => {
  const check = (turns: Turn[], dir = skillsDir): MemoryPort => {
    const { port } = serve(turns);
    port.send({ type: "test", runId: "t", config: config(), skillsDir: dir });
    return port;
  };

  test("is done when the model calls the ping tool", async () => {
    const port = check([[{ name: "ping", args: {} }]]);
    await port.waitFor("done");
    expect(port.of("tool-call")).toHaveLength(0);
  });

  test("is an error when the model does not call tools", async () => {
    const port = check(["pong"]);
    expect((await port.waitFor("error")).message).toContain("tool");
  });

  test("gives up on a model that never answers", async () => {
    const { port, model } = serve([], 30);
    model._generate = () => new Promise<ChatResult>(() => undefined);
    port.send({ type: "test", runId: "t", config: config(), skillsDir });
    expect((await port.waitFor("error")).message).toBe("The model did not answer in time. Check the model name and your connection.");
  });

  test("waits 30 seconds by default", () => {
    expect(TEST_TIMEOUT_MS).toBe(30_000);
  });

  test("is an error when the skills cannot be read", async () => {
    const port = check([[{ name: "ping", args: {} }]], join(skillsDir, "missing"));
    expect((await port.waitFor("error")).message).toContain("skills");
  });
});

describe("cleanup message", () => {
  const steps = JSON.stringify([{ step: 0, do: "open", url: "https://shop.example/" }]);
  const clean = (turns: Turn[]) => {
    const served = serve(turns);
    served.port.send({ type: "cleanup", runId: "c", config: config(), steps });
    return served;
  };

  test("gives the model the steps and one tool, and posts what it proposes", async () => {
    const proposal = { name: "Look", description: "", drop: [1], params: [] };
    const { port, model } = clean([[{ name: "propose_cleanup", args: proposal }]]);
    expect((await port.waitFor("cleaned")).proposal).toEqual(proposal);
    expect(model.offered).toEqual(["propose_cleanup"]);
    expect(model.seen[0]?.at(-1)?.text).toBe(steps);
    expect(port.of("tool-call")).toHaveLength(0);
    expect(port.of("usage")).toMatchObject([{ runId: "c", input: 10, output: 2 }]);
  });

  test("never speaks to the model of the text of a row", async () => {
    const { port, model } = clean([[{ name: "propose_cleanup", args: {} }]]);
    await port.waitFor("cleaned");
    expect(model.fields).toContain("url, text or value");
    expect(model.fields).not.toContain("row"); // The main process refuses it too.
  });

  test("is an error when the model does not use the tool", async () => {
    for (const turns of [["Drop them all"], [[{ name: "other", args: {} }]]]) {
      expect((await clean(turns).port.waitFor("error")).message).toContain("proposed nothing");
    }
  });
});
