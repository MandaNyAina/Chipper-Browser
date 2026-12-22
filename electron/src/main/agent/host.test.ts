import { describe, expect, it } from "vitest";
import type { ForkOptions } from "electron";
import { AgentHost, type AgentProcess } from "./host";

class FakeProcess implements AgentProcess {
  readonly posted: unknown[] = [];
  killed = 0;
  private readonly listeners = new Map<string, (value?: unknown) => void>();

  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  kill(): boolean {
    this.killed += 1;
    return true;
  }
  on(event: string, listener: (value?: unknown) => void): void {
    this.listeners.set(event, listener);
  }
  emit(event: string, value?: unknown): void {
    this.listeners.get(event)?.(value);
  }
}

function setUp(isPackaged = false) {
  const processes: FakeProcess[] = [];
  const options: ForkOptions[] = [];
  const host = new AgentHost({
    fork: (path, _args, given) => {
      expect(path).toMatch(/agent[/\\]main\.js$/u);
      options.push(given);
      const process = new FakeProcess();
      processes.push(process);
      return process;
    },
    isPackaged,
    env: { HOME: "/home", CHIPPER_FAKE_MODEL: "/script.json" },
  });
  return { host, processes, options };
}

const DONE = { type: "done", runId: "r", text: "ok" };

describe("AgentHost", () => {
  it("starts one process, when it is first needed", () => {
    const { host, processes } = setUp();
    expect(processes).toHaveLength(0);
    expect(host.link()).toBe(host.link());
    expect(processes).toHaveLength(1);
  });

  it("gives the scripted model to tests only, and keeps no output", () => {
    const test = setUp();
    test.host.link();
    expect(test.options[0]?.env).toHaveProperty("CHIPPER_FAKE_MODEL");
    const packaged = setUp(true);
    packaged.host.link();
    expect(packaged.options[0]?.env).toEqual({ HOME: "/home" });
    expect(packaged.options[0]?.stdio).toBe("ignore");
  });

  it("a message it does not understand ends the process", () => {
    const { host, processes } = setUp();
    const link = host.link();
    const got: unknown[] = [];
    let exits = 0;
    link.onMessage((message) => got.push(message));
    link.onExit(() => exits++);
    processes[0]?.emit("message", DONE);
    processes[0]?.emit("message", { type: "tool-call", runId: "r", callId: "c", name: "run_shell", args: {} });
    processes[0]?.emit("message", DONE);
    processes[0]?.emit("exit");
    expect(got).toEqual([DONE]);
    expect(exits).toBe(1);
    expect(processes[0]?.killed).toBe(1);
  });

  it("ends the process after a stop, and the next task gets a new one", () => {
    const { host, processes } = setUp();
    const link = host.link();
    link.send({ type: "stop", runId: "r" });
    expect(processes[0]).toMatchObject({ posted: [{ type: "stop", runId: "r" }], killed: 1 });
    expect(() => {
      link.send({ type: "stop", runId: "r" });
    }).toThrow("ended");
    expect(host.link()).not.toBe(link);
  });

  it("a process that ended by itself is replaced", () => {
    const { host, processes } = setUp();
    let exits = 0;
    host.link().onExit(() => exits++);
    processes[0]?.emit("exit");
    expect(exits).toBe(1);
    host.link();
    expect(processes).toHaveLength(2);
  });
});
