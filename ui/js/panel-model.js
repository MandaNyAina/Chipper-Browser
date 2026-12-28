// The model of the panel: shown under the request field, and changed there without opening the
// settings. Only the model changes: the provider and its key stay.

import { send } from "./bridge.js";
import { createCombobox } from "./combobox.js";

const $ = (id) => document.getElementById(id);

export function createPanelModel({ showError }) {
  const button = $("model-btn");
  const box = $("model-box");
  const search = $("model-search");
  const combobox = createCombobox({ input: search, list: $("model-options"), onPick: pick, isAlwaysOpen: true });
  let turn = 0;

  function close() {
    if (box.hidden) return;
    turn++;
    box.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }

  async function pick(model) {
    close();
    button.focus();
    try {
      await send({ op: "agent.set_model", model });
    } catch (error) {
      showError(error.message);
    }
  }

  async function open() {
    const mine = ++turn;
    box.hidden = false;
    button.setAttribute("aria-expanded", "true");
    search.value = "";
    search.dataset.selected = button.dataset.model ?? "";
    combobox.set([]);
    $("model-note").textContent = "Reading the models…";
    search.focus();
    try {
      const { models } = await send({ op: "agent.models" });
      if (mine !== turn) return;
      $("model-note").textContent = "";
      combobox.set(models);
    } catch (error) {
      if (mine === turn) $("model-note").textContent = error.message;
    }
  }

  button.addEventListener("click", () => (box.hidden ? open() : close()));
  box.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    close();
    button.focus();
  });
  // A press on the box itself or its note keeps the focus where it is.
  box.addEventListener("mousedown", (event) => {
    if (event.target !== search) event.preventDefault();
  });
  box.addEventListener("focusout", (event) => {
    if (!box.contains(event.relatedTarget) && event.relatedTarget !== button) close();
  });

  return {
    /** `model` is null while no provider is saved. */
    render(model, isRunning) {
      button.hidden = model === null;
      button.disabled = isRunning;
      button.dataset.model = model ?? "";
      $("model-name").textContent = model ?? "";
      if (model === null || isRunning) close();
    },
  };
}
