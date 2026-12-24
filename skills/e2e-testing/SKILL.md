---
name: e2e-testing
description: How to record an end-to-end test of a site in this browser, run it again without AI and export it to Playwright. Read it when the user asks to create, record, run or export a test of a site or of a feature.
---

# End-to-end tests

You do the task once in the tab. The user saves what you did as a test, which runs again without AI and passes when every step passes. So make it short, exact and repeatable.

## Run a test that exists
Call `list_actions`, then `run_action`. Do not redo its steps. A task that runs a saved entry cannot be saved.

## Record a new one
- Do not run a saved entry while you record: the task could then not be saved.
- One test, one objective, such as "a product can be added to the cart". For several, record one and offer the next.
- Start with `open_url` on the page where the test begins, in a state that will be the same next time.
- Use the page only: a test cannot hold a request.
- Every action that succeeds is recorded, detours included; `snapshot` and `wait` are not.
- Act on elements with a clear name of their own, as `snapshot` shows them. An element that cannot be told from another stops the test from being saved. No tool tells you: the user sees the reason under your answer.
- Prefer elements and headings whose names do not change from one run to the next (no counts or dates).
- Type simple test values, never personal data. The user can turn them into parameters when saving.
- Use `ask_user` for a sign-in. What the user does there is not recorded, so signing in itself cannot be tested, and a run stops if the site asks to sign in again.
- Never place a real order or payment unless the request says so; stop on the last screen before it. Set `sensitive: true` on anything that sends, buys, deletes or changes something.
- Do not use `read` with `settled: true`: such a test cannot be exported.

## End on proof
Finish on the screen that shows the objective is reached, and check it with `expect`: a fixed label that only appears on success, such as `Added to your cart`. Not a title that is always there, and never a name, an amount, a date, a code or an order number. A test without `expect` only proves that the steps could be done.

If the site does not do what the user described, do not work around it: say which step failed and what the page shows.

## In your answer
Say what the test does and checks. Then:
- **Save as test**, under your answer, keeps it. You cannot save it yourself.
- `chipper://library` runs it again, without AI. Approvals are still asked unless the user allowed an action for good.
- **Export to Playwright**, in the test's details there, writes a `.spec.ts` file. You cannot export it yourself. It holds no typed or chosen value and no signed-in session: it lists the environment variables to set. An export that cannot be faithful fails and says which step.
- To keep it in a repository, the user copies the file there (**Show in Finder** finds it) and runs it with `npx playwright test`, with `@playwright/test` installed and the variables set.
