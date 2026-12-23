/** What just appeared ignores clicks this long: the user may be clicking on something else. */
const ARM_MS = 500;

/** Disabled for a moment, then ready. */
export function arm(buttons) {
  for (const one of buttons) one.disabled = true;
  setTimeout(() => {
    for (const one of buttons) one.disabled = false;
  }, ARM_MS);
}
