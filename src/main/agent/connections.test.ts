import type { Session } from "electron";
import { expect, it } from "vitest";
import { renewConnections } from "./connections";

function fakeSession(log: string[], cookies: () => Promise<readonly []> = () => Promise.resolve([])): Session {
  return {
    setSSLConfig: (config: object) => log.push(JSON.stringify(config)),
    cookies: { get: () => { log.push("asked"); return cookies(); } },
  } as unknown as Session;
}

it("each time the settings differ from the last ones of that session, then the browser is waited for", async () => {
  const [a, b]: [string[], string[]] = [[], []];
  const [first, second] = [fakeSession(a), fakeSession(b)];
  for (const session of [first, second, first, second, first]) await renewConnections(session);
  for (const log of [a, b]) {
    const set = log.filter((line) => line !== "asked");
    expect(set.every((line, index) => line !== set[index - 1])).toBe(true);
    expect(log.filter((_, index) => index % 2 === 1).every((line) => line === "asked")).toBe(true);
  }
});

it("fails when the browser does not answer", async () => {
  await expect(renewConnections(fakeSession([], () => Promise.reject(new Error("gone"))))).rejects.toThrow("gone");
});
