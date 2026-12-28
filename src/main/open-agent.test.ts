import type { WebRequest } from "electron";
import { describe, expect, it } from "vitest";
import { sendOpenAgent } from "./open-agent";

type Listener = (details: { url: string; requestHeaders: Record<string, string> }, respond: (answer: object) => void) => void;

describe("sendOpenAgent", () => {
  it("changes the user agent of the sign-in hosts, and nothing of any other request", () => {
    let listener: Listener = () => undefined;
    sendOpenAgent({ webRequest: { onBeforeSendHeaders: (added: Listener) => { listener = added; } } as unknown as Pick<WebRequest, "onBeforeSendHeaders"> }, "Open/1");
    const answers: object[] = [];
    for (const url of ["https://accounts.google.com/", "https://mail.google.com/"]) {
      listener({ url, requestHeaders: { "User-Agent": "Chrome", Accept: "*/*" } }, (answer) => void answers.push(answer));
    }
    expect(answers).toEqual([{ requestHeaders: { "User-Agent": "Open/1", Accept: "*/*" } }, {}]);
  });
});
