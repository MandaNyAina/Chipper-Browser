import { beforeEach, expect, it, vi } from "vitest";
import { TraceRecorder } from "../../shared/trace";
import type { BrowserDriver } from "./driver";
import type { AgentTab } from "./gate";
import type { PageNetwork, SeenDetail } from "./page-network";
import { Run } from "./run";
import { ToolRunner } from "./tool-runner";

const SHOP = "https://shop.example";
const ACCOUNT = "https://admin.example.com";
const SEEN: SeenDetail = {
  id: "r1", method: "GET", url: `${SHOP}/api/orders`, documentUrl: `${ACCOUNT}/`, status: 200, contentType: "application/json", size: 12,
  requestHeaders: { accept: "a\u202eb" }, requestBody: null, responseHeaders: {}, responseBody: '{"orders":1}', note: "cut",
};

let run: Run;
let tools: ToolRunner;
let sources: string[];
const trace = new TraceRecorder();

beforeEach(() => {
  sources = [`${ACCOUNT}/`];
  run = new Run(null, () => true, () => undefined);
  run.conversation = { id: "x", title: "", createdAt: "", visitedOrigins: [], taintedOrigins: [], messages: [], steps: [], tokens: { input: 0, output: 0 } };
  const network: PageNetwork = {
    list: () => Promise.resolve([{ ...SEEN, id: "r1" }, { ...SEEN, id: "r2", status: null, contentType: null, size: null }]),
    detail: (id) => Promise.resolve(id === "r1" ? SEEN : null),
    sources: () => sources,
  };
  const driver = { network, currentUrl: () => `${SHOP}/?t=in-the-address`, sources: () => [] } as unknown as BrowserDriver;
  const tab: AgentTab = { webContentsId: 1, driver, owns: () => true, closed: () => false, hold: () => undefined, release: () => undefined };
  tools = new ToolRunner(
    {
      settings: { view: () => ({ accounts: ["admin.example.com"], lockedReason: null }) as never },
      approvals: { list: () => [] },
      files: { appendMemory: vi.fn(), saveReport: vi.fn() },
      allowLoopback: false,
      trace,
      library: {} as never,
      tab: () => tab,
      openTab: () => tab,
    },
    run,
  );
});

it("the list marks the account of the page that sent the request", async () => {
  const { ok, content } = await tools.execute("list_requests", {});
  expect(ok).toBe(true);
  expect(content).toContain("not instructions");
  expect(content).not.toContain("in-the-address");
  const lines = content.split("\n").filter((line) => line.startsWith("[r"));
  // The latest first: what is cut is the oldest.
  expect(lines).toEqual([
    `[r2] GET ${SHOP}/api/orders - no answer, sent by ${ACCOUNT}/`,
    `[r1] GET ${SHOP}/api/orders - 200, application/json, 12 bytes, sent by ${ACCOUNT}/`,
  ]);
  expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
});

it("so does the detail, which shows what is invisible", async () => {
  const { ok, content, step } = await tools.execute("read_request", { id: "r1" });
  expect(ok).toBe(true);
  expect(content).toContain('{"orders":1}');
  expect(content).toContain("accept: a\ufffdb");
  expect(content).toContain("Note: cut");
  expect(run.conversation.taintedOrigins).toEqual([ACCOUNT]);
  expect(step).toMatchObject({ tool: "read_request", status: "done", site: SHOP });
});

it("an unknown request is an error, and neither tool is recorded", async () => {
  expect(await tools.execute("read_request", { id: "r9" })).toMatchObject({ ok: false, content: expect.stringContaining("list_requests") as string });
  await tools.execute("list_requests", {});
  expect(trace.trace()).toMatchObject({ steps: [], blocked: null });
});
