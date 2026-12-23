---
name: e2e-testing
description: How to record a browser test of a site that the user can save and run again without AI. Read it when the user asks to create, record or write a test of a site or of a feature in the browser.
---

# Recording a browser test

You do the task once in the tab. The user can then save what you did as a test, which runs again without AI and passes when every step passes. So what you do here becomes the test: make it short, exact and repeatable.

## Before you start
- One test, one objective, such as "a product can be added to the cart". If the user asks for several, record one and offer the next.
- To run a test that is already saved, use `list_actions` and `run_action` instead. A task that runs a saved entry cannot be saved.
- Start with `open_url` on the page where the test begins, in a state that will be the same next time.

## While recording
- Use the page only. A test cannot hold a request, so a task that sends one cannot be saved as a test.
- Go straight to the objective. Every action that succeeds is recorded, detours included. `snapshot` and `wait` are not.
- Act on elements that have a clear name of their own, as shown by `snapshot`. A control without a name, or that cannot be told from another, stops the test from being saved: choose another way, or tell the user.
- Type simple test values, never real personal data. The user can turn them into parameters when saving.
- Use `ask_user` for a sign-in, as always. The test will then stop if the site asks to sign in again.
- Never place a real order or payment unless the request says so. Otherwise stop on the last screen before it. Set `sensitive: true` on anything that sends, buys, deletes or changes something: the user is asked again each time the test runs, unless they allowed it for good.

## The end
- Finish on the screen that proves the objective is reached, and check it with `expect`: a fixed label that only shows on success, such as `Added to your cart`. Not a title that is always there, and never a name, an amount, a date, a code or an order number.
- A test without `expect` only proves that the steps could be done. Always add one.
- If the site does not do what the user described, do not work around it: say at which step it failed and what the page shows.

In your final answer, say what the test does and what it checks, and that the user can keep it with **Save as test** under your answer. You cannot save it yourself.
