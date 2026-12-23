import { expect, it, vi } from "vitest";
import { Quitting } from "./quitting";

const event = (): { preventDefault: () => void } => ({ preventDefault: vi.fn() });

it("closing the window or quitting waits for what must end first, once", async () => {
  let end = (): void => undefined;
  const flush = vi.fn(() => new Promise<void>((resolve) => (end = resolve)));
  const quit = vi.fn();
  const quitting = new Quitting(flush, quit);

  const close = event();
  quitting.onWindowClose(close);
  expect(close.preventDefault).toHaveBeenCalled();
  expect(quit).toHaveBeenCalledTimes(1); // Which asks for `before-quit`.
  for (const again of [event(), event()]) {
    quitting.onBeforeQuit(again);
    expect(again.preventDefault).toHaveBeenCalled();
  }
  expect(flush).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  expect(quit).toHaveBeenCalledTimes(1);

  end();
  await vi.waitFor(() => { expect(quit).toHaveBeenCalledTimes(2); });
  const last = event();
  quitting.onBeforeQuit(last);
  quitting.onWindowClose(last);
  expect(last.preventDefault).not.toHaveBeenCalled();
});

it("quits all the same when that fails", async () => {
  for (const flush of [() => Promise.reject(new Error("no")), () => { throw new Error("no"); }]) {
    const quit = vi.fn();
    new Quitting(flush, quit).onBeforeQuit(event());
    await vi.waitFor(() => { expect(quit).toHaveBeenCalled(); });
  }
});
