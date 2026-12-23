// The screen of the panel that saves a task as an action or a test. The browser holds the recorded
// steps and builds the file: this page only sends what to remove and which values to name, and shows
// what the browser says it would save. Every text comes from a page or a model: set as text only.

import { icon, node, send } from "./bridge.js";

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

  /** Shows what `next` would save. Throws, and changes nothing, when it cannot be applied. */
  async function apply(next) {
    const turn = ++latest;
    const { id } = task;
    const result = await send({ op: "library.draft", id, choices: next });
    if (turn !== latest || id !== task.id) return false;
    choices = next;
    draft = result;
    return true;
  }

  /** The same, telling why when it cannot. `keys`: what gets the focus, the first there is. */
  async function change(next, ...keys) {
    try {
      if (!(await apply(next))) return;
      showProblem("");
      editing = null;
      render();
      for (const key of keys) {
        const target = [...$("save-form").querySelectorAll("[data-key]")].find((one) => one.dataset.key === key);
        if (target) {
          target.focus();
          return;
        }
      }
      $("save-h").focus();
    } catch (error) {
      showProblem(error.message);
    }
  }

  /** The choices with other parameters: those cleared that are gone are forgotten. */
  function withParams(next, params) {
    const names = new Set(params.map(({ name }) => name));
    return { ...next, params, cleared: next.cleared.filter((name) => names.has(name)) };
  }

  // ---------------------------------------------------------------- steps

  function valueText({ parts }) {
    const text = node("span", "value");
    for (const part of parts) text.append(part.isParam ? node("span", "param", `{${part.text}}`) : part.text);
    return text;
  }

  function stepText(step) {
    const line = node("p", "", step.label);
    const own = step.values.find(({ field }) => field !== "row");
    if (own) line.append(...(own.field === "url" ? [" ", valueText(own)] : [" “", valueText(own), "”"]));
    if (step.element) line.append(own ? " in " : /^Press|^Read/.test(step.label) ? ": " : " ", step.element);
    return line;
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

  function editor(value, index) {
    const box = node("div", "param-editor");
    const part = node("textarea", "field");
    part.rows = 2;
    part.value = value.part;
    const name = node("input", "field");
    name.maxLength = 64;
    name.placeholder = "order-number";
    const problem = node("p", "problem");
    problem.setAttribute("role", "alert");
    const key = `param-${index}-${value.field}`;
    const cancel = () => {
      editing = null;
      render();
      $("save-form").querySelector(`[data-key="${key}"]`)?.focus();
    };
    const add = async () => {
      const params = [...choices.params, { step: index, field: value.field, part: part.value, name: name.value.trim() }];
      try {
        if (!(await apply({ ...choices, params }))) return;
      } catch (error) {
        problem.textContent = error.message;
        return;
      }
      editing = null;
      showProblem("");
      render();
      ($("save-form").querySelector(`[data-key="${key}"]`) ?? $("save-form").querySelector(`[data-key="drop-${index}"]`))?.focus();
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
      ...labelled(`Part of the ${FIELD_NAMES[value.field]} that changes`, part, "param-part"),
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
      const row = step.values.find(({ field }) => field === "row");
      if (row) {
        const line = node("p", "muted", "Row: ");
        line.append(valueText(row));
        item.append(line);
      }
      if (step.row) item.append(rowChoice(step, index));
      if (step.asks) item.append(node("p", "note", "Opening this address asks for your approval on every run."));
      for (const value of step.values) {
        if (value.part === null) continue;
        if (editing?.step === index && editing.field === value.field) {
          item.append(editor(value, index));
          continue;
        }
        const make = button("btn-link", value.field === "row" ? "Make the row a parameter" : "Make a parameter", `param-${index}-${value.field}`, () => {
          editing = { step: index, field: value.field };
          render();
          $("param-name").focus();
        });
        make.setAttribute("aria-label", `${make.textContent}, step ${index + 1}`);
        actions.append(make);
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
    $("save-submit").disabled = isCleaning;
  }

  async function cleanUp() {
    if (isCleaning) return;
    const { id } = task;
    isCleaning = true;
    showProblem("");
    showCleanStatus("");
    showReady();
    try {
      const proposal = await send({ op: "library.cleanup", id, choices });
      if (id !== task.id) return;
      const { drop, params } = proposal;
      if (!(await apply({ ...choices, drop, params, cleared: [] }))) return;
      editing = null;
      for (const key of ["name", "description"]) {
        if (!written.has(key) && proposal[key].trim() !== "") $("save-" + key).value = proposal[key];
      }
      render();
      const count = (number, one) => `${number} ${one}${number === 1 ? "" : "s"}`;
      showCleanStatus(`${count(drop.length, "step")} removed, ${count(draft.params.length, "parameter")} made. Check them before you save.`);
    } catch (error) {
      if (id === task.id) showProblem(error.message);
    } finally {
      isCleaning = false;
      showReady();
    }
  }

  async function save() {
    if (isCleaning || $("save-submit").disabled) return;
    if (editing) {
      showProblem("Add the parameter you started, or cancel it.");
      return;
    }
    const kind = $("save-form").elements.kind.value;
    $("save-submit").disabled = true;
    try {
      await send({ op: "library.save", id: task.id, choices, name: $("save-name").value, kind, description: $("save-description").value });
      showProblem("");
      close(kind === "test" ? "Saved in the library as a test." : "Saved in the library as an action.");
    } catch (error) {
      showProblem(error.message);
    } finally {
      $("save-submit").disabled = false;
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
        const empty = { drop: [], params: [], rows: [], cleared: [] };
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
