import { beforeEach, expect, it } from "vitest";
import { PendingRequests } from "./requests";

let requests: PendingRequests;
beforeEach(() => {
  requests = new PendingRequests();
});

const isPending = (): boolean => requests.pendingBetween(0, 0, Number.MAX_SAFE_INTEGER);

function sent(requestId: string, type = "Fetch", more: object = {}): void {
  requests.onEvent("Network.requestWillBeSent", { requestId, type, loaderId: "page", frameId: "main", ...more }, "");
}

it("a request is pending until it ends, well or not", () => {
  expect(isPending()).toBe(false);
  sent("1");
  sent("2", "XHR");
  sent("1"); // Redirected: the same one.
  requests.onEvent("Network.loadingFinished", { requestId: "1" }, "");
  expect(isPending()).toBe(true);
  requests.onEvent("Network.loadingFailed", { requestId: "2" }, "");
  expect(isPending()).toBe(false);
});

it.each(["WebSocket", "EventSource", "Media", "Ping"])("what stays open by nature does not count: %s", (type) => {
  sent("1", type);
  expect(isPending()).toBe(false);
});

it("those of a page go with it, its own document and those of the new page stay", () => {
  sent("1");
  sent("new", "Document", { loaderId: "new" });
  requests.onEvent("Page.frameNavigated", { frame: { id: "main", loaderId: "new" } }, "");
  expect(isPending()).toBe(true);
  requests.onEvent("Network.loadingFinished", { requestId: "new" }, "");
  expect(isPending()).toBe(false);
});

it("those of a frame go with it, and only those", () => {
  sent("1", "Fetch", { frameId: "ad", loaderId: "ad" });
  sent("2");
  requests.onEvent("Page.frameNavigated", { frame: { id: "ad", parentId: "main", loaderId: "ad2" } }, "");
  requests.onEvent("Network.loadingFinished", { requestId: "2" }, "");
  expect(isPending()).toBe(false);
  sent("3", "Fetch", { frameId: "ad", loaderId: "ad2" });
  requests.onEvent("Page.frameDetached", { frameId: "ad", reason: "remove" }, "");
  expect(isPending()).toBe(false);
});

it("a crash ends them all, and the frames of other sites are not followed", () => {
  sent("1");
  requests.onEvent("Inspector.targetCrashed", {}, "");
  expect(isPending()).toBe(false);
  requests.onEvent("Network.requestWillBeSent", { requestId: "1", type: "Fetch" }, "child");
  expect(isPending()).toBe(false);
});

it("only those started in the time asked about count, a redirected one from its first start", () => {
  sent("poll", "Fetch", { wallTime: 10 });
  sent("moved", "Fetch", { wallTime: 20 });
  sent("moved", "Fetch", { wallTime: 30 });
  expect(requests.pendingBetween(10_001, 10_001, 19_999)).toBe(false);
  expect(requests.pendingBetween(10_000, 10_000, 10_000)).toBe(true);
  expect(requests.pendingBetween(20_000, 20_000, 20_000)).toBe(true);
  expect(requests.pendingBetween(29_000, 29_000, 31_000)).toBe(false);
});

it("those of a page that came since only count until the end of that time", () => {
  const now = Date.now();
  requests.onEvent("Page.frameNavigated", { frame: { id: "main", loaderId: "page" } }, "");
  sent("poll", "Fetch", { wallTime: now / 1000 });
  expect(requests.pendingBetween(now - 1000, now - 1000, now + 60_000)).toBe(true);
  expect(requests.pendingBetween(now - 1000, now - 1000, now, now + 60_000)).toBe(false);
  // On the page the action was done on, it may be what the action sent.
  expect(requests.pendingBetween(now + 1, now + 1, now + 2, now + 60_000)).toBe(false);
  sent("sent", "Fetch", { wallTime: (now + 60_000) / 1000 });
  expect(requests.pendingBetween(now + 50_000, now + 50_000, now + 63_000, now + 90_000)).toBe(true);
});
