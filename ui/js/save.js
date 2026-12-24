// The screen of the panel that saves a task as an action or a test. The browser holds the recorded
// steps and builds the file: this page only sends what to remove and which values to name, and shows
// what the browser says it would save. Every text comes from a page or a model: set as text only.

import { icon, node, send } from "./bridge.js";
import { fieldText, rowText, stepText, valueText } from "./steps.js";

const $ = (id) => document.getElementById(id);
const FIELD_NAMES = { url: "address", text: "text", value: "choice", row: "row" };

function button(className, text, key, onClick) {
  const made = node("button", className, text);
  made.type = "button";
  made.dataset.key = key;
  made.addEventListener("click", onClick);
  return made;
}

function labelled(text, field, id) {
  const label = node("label", "", text);
  field.id = id;
  label.htmlFor = id;
  return [label, field];
}

/** `close(note)` goes back to the conversation; the note says what was saved. */
export function createSaveView({ close }) {
  /** The task shown: `state.ended`. */
  let task = null;
  let choices = null;
  let draft = null;
  let isReady = false;
  let isCleaning = false;
  /** A change is on its way: what is shown is not yet what would be saved. */
  let isPending = false;
  let isSaving = false;
  /** The value being made a parameter: `{ step, field }`. */
  let editing = null;
  /** What the user wrote is never replaced by what the model proposes. */
  const written = new Set();
  /** The latest change asked for: an earlier answer that comes later is dropped. */
  let latest = 0;

  function showProblem(text) {
    $("save-problem").textContent = text;
    $("save-problem").hidden = text === "";
  }

  function showCleanStatus(text) {
    $("save-clean-status").textContent = text;
    $("save-clean-status").hidden = text === "";
  }

  /**
   * Asks what `next` would save. Throws, and changes nothing, when it cannot be applied. One at a
   * time: each is made from the choices that hold, and the one before would be lost.
   */
  async function apply(next) {
    if (isPending) return false;
    const turn = ++latest;
    const { id } = task;
    isPending = true;
    showReady();
    try {
      const result = await send({ op: "library.draft", id, choices: next });
      if (turn !== latest || id !== task.id) return false;
      choices = next;
      draft = result;
      return true;
    } finally {
      isPending = false;
      showReady();
    }
  }

  function focusOn(keys) {
    for (const key of keys) {
      const target = [...$("save-form").querySelectorAll("[data-key]")].find((one) => one.dataset.key === key);
      if (target) {
        target.focus();
        return;
      }
    }
    $("save-h").focus();
  }

  /** The same, telling why when it cannot. `keys`: what gets the focus, the first there is. */
  async function change(next, ...keys) {
    try {
      if (!(await apply(next))) return;
      showProblem("");
      editing = null;
      render();
      focusOn(keys);
    } catch (error) {
      showProblem(error.message);
      // The control that was used shows what was refused: back to what holds.
      render();
      focusOn(keys);
    }
  }

  /** The choices with other parameters: those cleared that are gone are forgotten. */
  function withParams(next, params) {
    const names = new Set(params.map(({ name }) => name));
    return { ...next, params, cleared: next.cleared.filter((name) => names.has(name)) };
  }

  // ---------------------------------------------------------------- steps

  /** A click that sent a write: the user may have the request sent in its place. */
  function requestChoice(step, index) {
    if (step.sent.reason) return node("p", "muted", `Saved as a click: ${step.sent.reason}.`);
    const box = node("input");
    box.type = "checkbox";
    box.checked = step.sent.chosen;
    box.dataset.key = `request-${index}`;
    box.addEventListener("change", () => {
      const others = (choices.requests ?? []).filter((one) => one !== index);
      // What was chosen about the click or about the request is not about the other.
      const rows = choices.rows.filter((row) => row.step !== index);
      const params = choices.params.filter((param) => param.step !== index);
      change(withParams({ ...choices, rows, requests: box.checked ? [...others, index] : others }, params), `request-${index}`);
    });
    const label = node("label", "check");
    const text = node("span", "", `Send the request it sent instead of clicking (${step.sent.method} `);
    text.append(valueText({ parts: step.sent.address }), "). It asks for your approval on every run.");
    label.append(box, text);
    return label;
  }

  function rowChoice(step, index) {
    const select = node("select", "field");
    const { recorded, chosen, columns } = step.row;
    select.append(new Option(recorded === null ? "The whole row" : `Column “${recorded}”`, ""));
    columns.forEach(({ label, text }, at) => select.append(new Option(`${/^\d+$/.test(label) ? "Cell " + (Number(label) + 1) : label}: ${text}`, String(at))));
    select.value = String(columns.findIndex(({ column }) => column === chosen));
    if (select.selectedIndex === -1) select.selectedIndex = 0;
    select.dataset.key = `row-${index}`;
    select.addEventListener("change", () => {
      const rows = choices.rows.filter((row) => row.step !== index);
      if (select.value !== "") rows.push({ step: index, column: columns[Number(select.value)].column });
      // Its parameter was about the text the row had.
      const params = choices.params.filter((param) => param.step !== index || param.field !== "row");
      change(withParams({ ...choices, rows }, params), `row-${index}`);
    });
    const box = node("div", "row-choice");
    box.append(...labelled("Find the row by", select, `save-row-${index}`));
    return box;
  }

  /** `isWhole`: in a request, a parameter is a whole value. */
  function editor(value, index, isWhole) {
    const box = node("div", "param-editor");
    const part = node("textarea", "field");
    part.rows = 2;
    part.value = editing.part ?? value.part;
    part.readOnly = isWhole;
    part.addEventListener("input", () => (editing.part = part.value));
    const name = node("input", "field");
    name.maxLength = 64;
    name.value = editing.name ?? "";
    name.addEventListener("input", () => (editing.name = name.value));
    name.placeholder = "order-number";
    const problem = node("p", "problem");
    problem.setAttribute("role", "alert");
    const key = `param-${index}-${value.field}`;
    const cancel = () => {
      editing = null;
      render();
      focusOn([key]);
    };
    const add = async () => {
      const params = [...choices.params, { step: index, field: value.field, part: isWhole ? value.part : part.value, name: name.value.trim() }];
      try {
        if (!(await apply({ ...choices, params }))) return;
      } catch (error) {
        problem.textContent = error.message;
        return;
      }
      editing = null;
      showProblem("");
      render();
      focusOn([key, `drop-${index}`]);
    };
    box.addEventListener("keydown", (event) => {
      if (event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        cancel();
      } else if (event.key === "Enter" && event.target.tagName !== "BUTTON" && !event.shiftKey) {
        event.preventDefault(); // It would send the whole form.
        add();
      }
    });
    const actions = node("div", "actions");
    actions.append(button("btn-quiet", "Cancel", "cancel", cancel), button("btn", "Add", "add", add));
    box.append(
      ...labelled(isWhole ? `Value of ${value.label}` : `Part of the ${FIELD_NAMES[value.field]} that changes`, part, "param-part"),
      ...labelled("Parameter name", name, "param-name"),
      problem,
      actions,
    );
    return box;
  }

  function stepItem(step, index) {
    const item = node("li", step.dropped ? "step dropped" : "step");
    item.append(stepText(step));
    if (step.where) item.append(node("p", "muted", step.where));
    const actions = node("div", "step-actions");
    if (step.dropped) {
      item.append(node("p", "muted", "Removed"));
    } else {
      const row = rowText(step);
      if (row) item.append(row);
      if (step.row) item.append(rowChoice(step, index));
      if (step.sent) item.append(requestChoice(step, index));
      if (step.asks) item.append(node("p", "note", step.address ? "This request will ask for your approval on every run." : "Opening this address may ask for your approval on every run."));
      for (const value of step.values) {
        if (step.address) item.append(fieldText(value));
        if (value.part === null) continue;
        if (editing?.step === index && editing.field === value.field) {
          item.append(editor(value, index, step.address !== undefined));
          continue;
        }
        const make = button("btn-link", value.field === "row" ? "Make the row a parameter" : step.address ? `Make ${value.label} a parameter` : "Make a parameter", `param-${index}-${value.field}`, () => {
          editing = { step: index, field: value.field };
          render();
          $("param-name").focus();
        });
        make.setAttribute("aria-label", `${make.textContent}, step ${index + 1}`);
        (step.address ? item : actions).append(make);
      }
    }
    const drop = button("btn-link", step.dropped ? "Put back" : "Remove", `drop-${index}`, () => {
      const next = { ...choices, drop: step.dropped ? choices.drop.filter((one) => one !== index) : [...choices.drop, index] };
      change(withParams(next, choices.params.filter((param) => param.step !== index)), `drop-${index}`);
    });
    drop.setAttribute("aria-label", `${step.dropped ? "Put back" : "Remove"} step ${index + 1}`);
    actions.append(drop);
    item.append(actions);
    return item;
  }

  // ---------------------------------------------------------------- parameters

  function paramItem(param, index) {
    const item = node("li");
    const line = node("div", "param-line");
    line.append(node("span", "param", `{${param.name}}`));
    const remove = button("icon-btn", undefined, `undo-${param.name}`, () => {
      const next = draft.params[index + 1] ?? draft.params[index - 1];
      change(withParams(choices, choices.params.filter(({ name }) => name !== param.name)), ...(next ? [`undo-${next.name}`] : []));
    });
    remove.setAttribute("aria-label", `Remove the parameter ${param.name}`);
    remove.title = "Remove the parameter";
    remove.append(icon("trash"));
    line.append(remove);
    const keep = node("input");
    keep.type = "checkbox";
    keep.checked = param.default !== undefined;
    keep.dataset.key = `keep-${param.name}`;
    keep.addEventListener("change", () => {
      const cleared = choices.cleared.filter((name) => name !== param.name);
      change({ ...choices, cleared: keep.checked ? cleared : [...cleared, param.name] }, `keep-${param.name}`);
    });
    const label = node("label", "check");
    label.append(keep, node("span", "", param.default === undefined ? "Save the recorded value as default" : `Default: ${param.default}`));
    item.append(line, label);
    if (param.default === undefined) item.append(node("p", "muted", "No default: asked for on every run."));
    return item;
  }

  function render() {
    $("save-steps").replaceChildren(...draft.steps.map(stepItem));
    $("save-params").replaceChildren(...draft.params.map(paramItem));
    $("save-params-block").hidden = draft.params.length === 0;
    $("save-needs-user").hidden = !draft.needsUser;
  }

  // ---------------------------------------------------------------- the whole

  function showReady() {
    // Not `disabled` while it works: the button would lose the focus.
    $("save-clean").disabled = !isReady;
    $("save-clean").setAttribute("aria-disabled", String(isCleaning));
    $("save-clean").textContent = isCleaning ? "Cleaning up…" : "Clean up with AI";
    $("save-steps").inert = $("save-params-block").inert = isCleaning;
    $("save-submit").disabled = isCleaning || isPending || isSaving;
  }

  async function cleanUp() {
    if (isCleaning || isPending) return;
    const { id } = task;
    isCleaning = true;
    showProblem("");
    showCleanStatus("");
    showReady();
    try {
      const proposal = await send({ op: "library.cleanup", id, choices });
      if (id !== task.id) return;
      const before = choices;
      if (!(await apply(proposal.choices))) return;
      editing = null;
      for (const key of ["name", "description"]) {
        if (!written.has(key) && proposal[key].trim() !== "") $("save-" + key).value = proposal[key];
      }
      render();
      const count = (number, one) => `${number} ${one}${number === 1 ? "" : "s"}`;
      showCleanStatus(`${count(choices.drop.length - before.drop.length, "step")} removed, ${count(choices.params.length - before.params.length, "value")} made a parameter. Check them before you save.`);
    } catch (error) {
      if (id === task.id) showProblem(error.message);
    } finally {
      isCleaning = false;
      showReady();
    }
  }

  async function save() {
    if (isCleaning || isPending || isSaving) return;
    if (editing) {
      showProblem("Add the parameter you started, or cancel it.");
      return;
    }
    const kind = $("save-form").elements.kind.value;
    isSaving = true;
    showReady();
    try {
      await send({ op: "library.save", id: task.id, choices, name: $("save-name").value, kind, description: $("save-description").value });
      showProblem("");
      close(kind === "test" ? "Saved in the library as a test." : "Saved in the library as an action.");
    } catch (error) {
      showProblem(error.message);
    } finally {
      isSaving = false;
      showReady();
    }
  }

  for (const key of ["name", "description"]) $("save-" + key).addEventListener("input", () => written.add(key));
  $("save-clean").addEventListener("click", cleanUp);
  $("save-back").addEventListener("click", () => close());
  $("save-form").addEventListener("submit", (event) => {
    event.preventDefault();
    save();
  });

  return {
    id: () => task?.id ?? null,
    /** What was chosen for the same task before is still there. Throws when it cannot be shown. */
    async open(ended, kind, ready) {
      if (task?.id !== ended.id) {
        const empty = { drop: [], params: [], rows: [], cleared: [], requests: [] };
        const first = await send({ op: "library.draft", id: ended.id, choices: empty });
        latest += 1;
        task = ended;
        choices = empty;
        draft = first;
        editing = null;
        written.clear();
        $("save-name").value = ended.title;
        $("save-description").value = "";
        showCleanStatus("");
        render();
      }
      showProblem("");
      $("save-form").elements.kind.value = kind;
      isReady = ready;
      showReady();
    },
    setReady(ready) {
      isReady = ready;
      showReady();
    },
  };
}
