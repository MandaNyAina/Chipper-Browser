import { beforeEach, expect, it } from "vitest";
import { Connecting } from "./connecting";

const SITE = "https://shop.example.com";
const NONE = new Set<string>();
let connecting: Connecting;
beforeEach(() => {
  connecting = new Connecting();
});

const tell = (name: string, params: object): void => { connecting.onEvent(name, params); };
const sent = (requestId: string, url = `${SITE}/poll`, more: object = {}): void => { tell("Network.requestWillBeSent", { requestId, loaderId: "l1", frameId: "f1", request: { url }, ...more }); };
const isAny = (except: ReadonlySet<string> = NONE): boolean => connecting.isAny(SITE, except);

it.each(["Network.requestWillBeSentExtraInfo", "Network.responseReceived", "Network.loadingFinished", "Network.loadingFailed"])("a request has no connection until %s", (name) => {
  sent("a");
  expect(isAny()).toBe(true);
  expect(isAny(new Set(["a"]))).toBe(false);
  tell(name, { requestId: "a" });
  expect(isAny()).toBe(false);
});

it("the headers may be told before the request, and each redirect needs a connection", () => {
  tell("Network.requestWillBeSentExtraInfo", { requestId: "a" });
  sent("a");
  expect(isAny()).toBe(false);
  sent("a");
  expect(isAny()).toBe(true);
});

it("only those to the same site count, its other hosts included", () => {
  sent("a", "https://other.example.org/x");
  sent("b", "data:text/plain,x");
  expect(isAny()).toBe(false);
  sent("c", "https://cdn.example.com/x");
  expect(isAny()).toBe(true);
});

it("those of a page or a frame that went away are forgotten", () => {
  sent("a");
  tell("Page.frameNavigated", { frame: { id: "f1", loaderId: "l2" } });
  expect(isAny()).toBe(false);
  sent("b", `${SITE}/x`, { loaderId: "l3", frameId: "f2" });
  tell("Page.frameDetached", { frameId: "f2" });
  expect(isAny()).toBe(false);
});
