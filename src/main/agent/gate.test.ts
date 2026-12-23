import { beforeEach, expect, it, vi } from "vitest";
import type { ElementPlace } from "../../shared/agent-types";
import { ruleFor } from "../../shared/approval-rule";
import type { Target } from "../../shared/library";
import { placeFor } from "../../shared/target";
import type { BrowserDriver, Inspected } from "./driver";
import { Gate } from "./gate";
import type { Look } from "./look";
import { Run } from "./run";

const PAGE = "https://shop.example/items";
const TARGET: Target = { role: "button", name: "Delete", within: [], frame: "https://shop.example" };
const driver = { currentUrl: () => PAGE } as unknown as BrowserDriver;

let run: Run;
let gate: Gate;
let asked: number;
beforeEach(() => {
  run = new Run(null, () => true, () => undefined);
  run.conversation = { id: "x", title: "", createdAt: "", visitedOrigins: [], taintedOrigins: [], messages: [], steps: [], tokens: { input: 0, output: 0 } };
  gate = new Gate({ approvals: { list: () => [] }, allowLoopback: false, accounts: () => [], tab: () => null }, run);
  asked = 0;
  vi.spyOn(run, "approve").mockImplementation(() => {
    asked += 1;
    // Asked without end, it would never return.
    return asked > 3 ? Promise.reject(new Error("asked again and again")) : Promise.resolve(true);
  });
});

/** Each look finds the button at the next of these places. The last one stays. */
async function passed(places: ElementPlace[]): Promise<Look> {
  return gate.pass({ name: "click", ref: "e1", sensitive: false }, () => undefined, () => {
    const place = (places.length > 1 ? places.shift() : places[0]) ?? "unknown";
    const element = { role: "button", name: "Delete", tag: "button", inputType: "button", href: null, inForm: false, searchField: false, secret: false, expandable: false, unique: false };
    const inspected: Inspected = { element, position: "1,1 (1 of 2)", place, pageText: "", frameUrl: PAGE, token: "t" };
    return Promise.resolve(gate.lookAt("click", driver, inspected, {}));
  });
}
const pinOf = ({ facts }: Look): string | null | undefined => ruleFor(facts, "write", null)?.pin;

it("a page whose text always changes is asked about once, and its rule still holds that text", async () => {
  let second = 0;
  const now = (): ElementPlace => placeFor(null, false, `It is 12:00:${String((second += 1))}, breaking news ${"x".repeat(second)}`, [1, 2]);
  const first = await passed([now(), now(), now(), now()]);
  expect(asked).toBe(1);
  expect(pinOf(first)).toMatch(/^[0-9a-f]{64}$/u);
  expect(pinOf(await passed([now()]))).not.toBe(pinOf(first));
});

it("so is a dialog that counts down, but not one that asks something else", async () => {
  const dialog = (text: string): ElementPlace => placeFor(TARGET, true, "", [1, 1], text);
  const first = await passed([dialog("Delete the draft? 1:00"), dialog("Delete the draft? 59"), dialog("Delete the draft? 9")]);
  expect(asked).toBe(1);
  expect(pinOf(await passed([dialog("Delete the draft? 9")]))).not.toBe(pinOf(first));
  asked = 0;
  await passed([dialog("Delete the draft? 9"), dialog("Delete the account? 9")]);
  expect(asked).toBe(2);
});

it("another row is asked about again, whatever only differs by its number", async () => {
  const row = (name: string): ElementPlace => placeFor({ ...TARGET, row: name }, false, "", [1, 2]);
  await passed([row("Order 1"), row("Order 2")]);
  expect(asked).toBe(2);
});
