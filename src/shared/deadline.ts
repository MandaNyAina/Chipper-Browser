/** Waiting with a limit. Pure. */

/** Settles once `work` has ended, well or not, and after `ms` at most. Never rejects. */
export async function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([work, late]);
  } catch {
    // Whoever started the work reports its failure.
  } finally {
    clearTimeout(timer);
  }
}
