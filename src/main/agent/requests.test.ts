import { beforeEach, expect, it } from "vitest";
import { PendingRequests } from "./requests";

let requests: PendingRequests;
beforeEach(() => {
  requests = new PendingRequests();
});

function sent(requestId: string, type = "Fetch", more: object = {}): void {
  requests.onEvent("Network.requestWillBeSent", { requestId, type, loaderId: "page", frameId: "main", ...more }, "");
}

it("a request is pending until it ends, well or not", () => {
  expect(requests.isPending).toBe(false);
  sent("1");
  sent("2", "XHR");
  sent("1"); // Redirected: the same one.
  requests.onEvent("Network.loadingFinished", { requestId: "1" }, "");
  expect(requests.isPending).toBe(true);
  requests.onEvent("Network.loadingFailed", { requestId: "2" }, "");
  expect(requests.isPending).toBe(false);
});

it.each(["WebSocket", "EventSource", "Media"])("what stays open by nature does not count: %s", (type) => {
  sent("1", type);
  expect(requests.isPending).toBe(false);
});

it("those of a page go with it, its own document and those of the new page stay", () => {
  sent("1");
  sent("new", "Document", { loaderId: "new" });
  requests.onEvent("Page.frameNavigated", { frame: { id: "main", loaderId: "new" } }, "");
  expect(requests.isPending).toBe(true);
  requests.onEvent("Network.loadingFinished", { requestId: "new" }, "");
  expect(requests.isPending).toBe(false);
});

it("those of a frame go with it, and only those", () => {
  sent("1", "Fetch", { frameId: "ad", loaderId: "ad" });
  sent("2");
  requests.onEvent("Page.frameNavigated", { frame: { id: "ad", parentId: "main", loaderId: "ad2" } }, "");
  requests.onEvent("Network.loadingFinished", { requestId: "2" }, "");
  expect(requests.isPending).toBe(false);
  sent("3", "Fetch", { frameId: "ad", loaderId: "ad2" });
  requests.onEvent("Page.frameDetached", { frameId: "ad", reason: "remove" }, "");
  expect(requests.isPending).toBe(false);
});

it("a crash ends them all, and the frames of other sites are not followed", () => {
  sent("1");
  requests.onEvent("Inspector.targetCrashed", {}, "");
  expect(requests.isPending).toBe(false);
  requests.onEvent("Network.requestWillBeSent", { requestId: "1", type: "Fetch" }, "child");
  expect(requests.isPending).toBe(false);
});
