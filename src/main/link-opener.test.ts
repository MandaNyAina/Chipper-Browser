import { describe, expect, it, vi } from "vitest";
import { linkOpener } from "./link-opener";

function setup(answer: () => Promise<boolean>) {
  const deps = { ask: vi.fn(answer), open: vi.fn(), notify: vi.fn(), failed: vi.fn() };
  return { deps, click: linkOpener(deps) };
}
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("a link of the panel", () => {
  it("opens only when the user agreed", async () => {
    for (const isAgreed of [true, false]) {
      const { deps, click } = setup(() => Promise.resolve(isAgreed));
      click("https://a.test/x");
      await settle();
      expect(deps.open.mock.calls).toEqual(isAgreed ? [["https://a.test/x"]] : []);
    }
  });

  it("is refused without a question when it is not a web address", () => {
    const { deps, click } = setup(() => Promise.resolve(true));
    click("file:///etc/passwd");
    expect(deps.ask).not.toHaveBeenCalled();
    expect(deps.notify).toHaveBeenCalledOnce();
  });

  it("is asked about one at a time, also after a question that failed", async () => {
    const { deps, click } = setup(() => Promise.reject(new Error("no window")));
    click("https://a.test/");
    click("https://b.test/");
    expect(deps.ask).toHaveBeenCalledOnce();
    await settle();
    expect(deps.failed).toHaveBeenCalledOnce();
    expect(deps.open).not.toHaveBeenCalled();
    click("https://b.test/");
    expect(deps.ask).toHaveBeenCalledTimes(2);
  });
});
