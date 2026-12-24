// chipper://library: the saved actions and tests. The main process holds the files and checks every
// op; this page shows what it says and names an entry by its id. Names come from files that may be
// from another machine, and results from web pages: every text is set as text only.

import { arm } from "./arm.js";
import { icon, node, send } from "./bridge.js";
import { changedValues, statusText, timeText } from "./library-format.js";
import { readBlocks, stepItem } from "./steps.js";

const $ = (id) => document.getElementById(id);

/** By entry id: what is open, what was typed. Kept when the list is made again. */
const opened = new Set();
const typed = new Map();
/** The entry started from this page. */
let runningId = null;
/** The list on the screen, as JSON. */
let shown = "";
let latest = 0;
/** Different ids for the fields of each entry. */
let count = 0;

function showBanner(text) {
  $("banner-text").textContent = text;
  $("banner").hidden = text === "";
}

function button(className, text, onClick) {
  const made = node("button", className, text);
  made.type = "button";
  made.addEventListener("click", onClick);
  return made;
}

const rowOf = (id) => [...document.querySelectorAll(".item")].find((item) => item.dataset.id === id);

// ------------------------------------------------------------------ run

function showRunning() {
  for (const run of document.querySelectorAll(".run")) {
    // Not `disabled`: the button would lose the focus.
    const isThis = run.dataset.id === runningId;
    run.setAttribute("aria-disabled", String(isThis));
    run.querySelector("span").textContent = isThis ? "Running…" : "Run";
  }
}

function runButton(entry, onClick) {
  const run = button("btn run", undefined, onClick);
  run.dataset.id = entry.id;
  run.setAttribute("aria-label", `Run ${entry.name}`);
  run.append(icon("play"), node("span", "", "Run"));
  return run;
}

async function run(entry, values) {
  if (runningId === entry.id) return;
  if (runningId !== null) {
    showBanner("Another entry is running: follow it in the panel.");
    return;
  }
  runningId = entry.id;
  showBanner("");
  showRunning();
  $("status").textContent = `${entry.name} is running: follow it in the panel.`;
  try {
    // Answered once it ended, which may take as long as the user does to approve.
    const { status } = await send({ op: "library.run", id: entry.id, values });
    $("status").textContent = `${entry.name}: ${statusText(entry.kind, { status })}.`;
  } catch (error) {
    $("status").textContent = "";
    showBanner(error.message);
  } finally {
    runningId = null;
    showRunning();
    await load(true);
  }
}

// ------------------------------------------------------------------ details

function paramForm(entry, params) {
  const form = node("form", "params");
  form.autocomplete = "off";
  if (!typed.has(entry.id)) typed.set(entry.id, new Map());
  const texts = typed.get(entry.id);
  const fields = new Map();
  for (const param of params) {
    const field = node("textarea", "field");
    field.id = `param-${++count}`;
    field.rows = 1;
    field.maxLength = 8000;
    field.spellcheck = false;
    field.value = texts.get(param.name) ?? param.default ?? "";
    field.addEventListener("input", () => texts.set(param.name, field.value));
    field.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (!event.repeat) form.requestSubmit();
      }
    });
    const label = node("label", "", param.name);
    label.htmlFor = field.id;
    fields.set(param.name, field);
    form.append(label, field);
  }
  const problem = node("p", "problem");
  problem.setAttribute("role", "alert");
  const start = runButton(entry, () => undefined);
  start.type = "submit";
  form.append(problem, start);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const { values, missing } = changedValues(params, texts);
    problem.textContent = missing === null ? "" : `Enter a value for ${missing}.`;
    if (missing === null) run(entry, values);
    else fields.get(missing).focus();
  });
  return form;
}

function lastResult({ kind, lastRun, runError }) {
  const block = node("div", "result");
  block.append(node("h3", "", "Last result"));
  if (runError !== null) {
    block.append(node("p", "note", runError));
  } else if (lastRun === null) {
    block.append(node("p", "muted", "Never run."));
  } else {
    const reason = lastRun.reason ? `: ${lastRun.reason}` : "";
    block.append(node("p", "", `${statusText(kind, lastRun)}${reason}.`), ...readBlocks(lastRun.reads));
  }
  return block;
}

/** Writes the test as a Playwright file, and says where it is and what to set to run it. */
function exportBlock(entry) {
  const block = node("div", "export");
  const said = node("p", "muted");
  said.setAttribute("role", "status");
  let file = "";
  const show = button("btn-quiet reveal-btn", "Show in Finder", async () => {
    try {
      await send({ op: "library.reveal_export", name: file });
    } catch (error) {
      showBanner(error.message);
    }
  });
  show.hidden = true;
  const start = button("btn-quiet export-btn", "Export to Playwright", async () => {
    start.disabled = true;
    try {
      const { name, path, variables } = await send({ op: "library.export", id: entry.id });
      file = name;
      show.hidden = false;
      const set = variables.length === 0 ? "" : ` Set these variables to run it: ${variables.join(", ")}.`;
      said.className = "muted";
      said.textContent = `Saved as ${path}.${set}`;
    } catch (error) {
      said.className = "problem";
      said.textContent = error.message;
      show.hidden = true;
    } finally {
      start.disabled = false;
    }
  });
  block.append(start, " ", show, said);
  return block;
}

/** Fills the details of an entry. Read when they open: the list does not hold them. */
async function fill(entry, details) {
  let full;
  try {
    full = await send({ op: "library.get", id: entry.id });
  } catch (error) {
    details.replaceChildren(node("p", "problem", error.message));
    return;
  }
  const parts = [];
  if (full.description.trim() !== "") parts.push(node("p", "description", full.description));
  if (full.needsUser) parts.push(node("p", "note", "You had to act yourself when this was recorded, such as to sign in. A run stops if the site asks for it again."));
  if (full.params.length > 0) parts.push(node("h3", "", "Values for this run"), paramForm(entry, full.params));
  parts.push(lastResult(full));
  const steps = node("ol", "steps");
  steps.append(...full.steps.map(stepItem));
  parts.push(node("h3", "", "Steps"), steps);
  if (entry.kind === "test") parts.push(exportBlock(entry));
  details.replaceChildren(...parts);
  showRunning();
}

// ------------------------------------------------------------------ list

/** The button that deletes, asked twice: there is no way back. */
function deleteButton(id, name) {
  const box = node("div", "delete");
  const ask = button("icon-btn", undefined, () => {
    const cancel = () => {
      box.replaceChildren(ask);
      ask.focus();
    };
    const sure = button("btn-danger", "Delete", () => remove(id, name));
    sure.setAttribute("aria-label", `Delete ${name} for good`);
    const keep = button("btn-quiet", "Cancel", cancel);
    // Cancel takes the place of the icon, and Delete waits: a double click deletes nothing.
    box.replaceChildren(sure, keep);
    arm([sure]);
    box.onkeydown = (event) => {
      if (event.key === "Escape") cancel();
    };
    keep.focus();
  });
  ask.setAttribute("aria-label", `Delete ${name}`);
  ask.title = "Delete";
  ask.append(icon("trash"));
  box.append(ask);
  return box;
}

async function remove(id, name) {
  const row = rowOf(id);
  const next = (row?.nextElementSibling ?? row?.previousElementSibling)?.dataset.id;
  try {
    const list = await send({ op: "library.delete", id });
    latest += 1;
    opened.delete(id);
    typed.delete(id);
    showBanner("");
    render(list);
    $("status").textContent = `${name} deleted.`;
    (rowOf(next)?.querySelector("button") ?? $("top")).focus();
  } catch (error) {
    showBanner(error.message);
  }
}

function entryItem(entry) {
  const item = node("li", "item");
  item.dataset.id = entry.id;
  const line = node("div", "line");
  const details = node("div", "details");
  details.id = `details-${++count}`;

  const toggle = button("toggle", undefined, () => setOpen(!opened.has(entry.id)));
  toggle.setAttribute("aria-controls", details.id);
  const text = node("span", "toggle-text");
  const { lastRun, runError } = entry;
  const isBad = runError !== null || (lastRun !== null && lastRun.status !== "passed");
  const status = node("span", "about");
  status.append(node("span", `state${isBad ? " bad" : lastRun === null ? "" : " good"}`, runError === null ? statusText(entry.kind, lastRun) : "The last result cannot be read"));
  const time = lastRun === null ? "" : timeText(lastRun.at);
  if (time) status.append(` · ${time}`);
  text.append(node("span", "name", entry.name), status);
  toggle.append(icon("chevron"), text);

  const setOpen = async (isOpen, focus = false) => {
    if (isOpen) opened.add(entry.id);
    else opened.delete(entry.id);
    toggle.setAttribute("aria-expanded", String(isOpen));
    details.hidden = !isOpen;
    if (isOpen) await fill(entry, details);
    if (focus) details.querySelector(".field")?.focus();
  };
  // With values to give, it runs from its form.
  const start = runButton(entry, () => (entry.params > 0 ? setOpen(true, true) : run(entry, {})));
  line.append(toggle, start, deleteButton(entry.id, entry.name));
  item.append(line, details);
  setOpen(opened.has(entry.id));
  return item;
}

function brokenItem({ id, file, error, canDelete }) {
  const item = node("li", "item");
  item.dataset.id = id;
  const line = node("div", "line");
  const text = node("div", "broken-text");
  text.append(node("p", "name", file), node("p", "muted", canDelete ? error : `${error} Rename or remove it in the library folder of your profile.`));
  line.append(text);
  if (canDelete) line.append(deleteButton(id, file));
  item.append(line);
  return item;
}

function render(list) {
  const { entries, broken } = list;
  shown = JSON.stringify(list);
  const fillBlock = (name, items) => {
    $(name).replaceChildren(...items);
    $(`${name}-block`).hidden = items.length === 0;
  };
  fillBlock("actions", entries.filter(({ kind }) => kind === "action").map(entryItem));
  fillBlock("tests", entries.filter(({ kind }) => kind === "test").map(entryItem));
  fillBlock("broken", broken.map(brokenItem));
  $("empty").hidden = entries.length + broken.length > 0;
  showRunning();
}

/** `keepBanner`: what it says is about what was just done. */
async function load(keepBanner = false) {
  const turn = ++latest;
  try {
    const list = await send({ op: "library.list" });
    if (turn !== latest) return;
    if (!keepBanner) showBanner("");
    // Made again only when something changed: what the user is doing stays.
    if (JSON.stringify(list) === shown) return;
    const id = document.activeElement?.closest(".item")?.dataset.id;
    render(list);
    if (id !== undefined) rowOf(id)?.querySelector("button")?.focus();
  } catch (error) {
    if (turn === latest) showBanner(error.message);
  }
}

// An entry may have been saved, or run, since the user left this page.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) load(true);
});
window.addEventListener("focus", () => load(true));
load();
