// A text field with a list under it: typing filters, the arrows move, Enter picks, Escape closes.
// The focus never leaves the field. Names come from the network: text only.

import { node } from "./bridge.js";

/** More rows than this are not drawn: typing finds the rest. */
const MAX_ROWS = 200;

export function createCombobox({ input, list, onPick, isAlwaysOpen = false }) {
  let options = [];
  let shown = [];
  let active = -1;

  input.setAttribute("role", "combobox");
  input.setAttribute("aria-controls", list.id);
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-expanded", "false");
  list.setAttribute("role", "listbox");

  const chosen = () => input.dataset.selected ?? (input.value.trim() || input.placeholder);

  function close() {
    if (isAlwaysOpen) return;
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }

  function move(to) {
    if (shown.length === 0) return;
    active = (to + shown.length) % shown.length;
    [...list.children].forEach((item, index) => item.toggleAttribute("data-active", index === active));
    const item = list.children[active];
    input.setAttribute("aria-activedescendant", item.id);
    item.scrollIntoView({ block: "nearest" });
  }

  /** What is typed filters, unless it is one of the ids: then the whole list stays. */
  function draw() {
    const typed = input.value.trim();
    const filter = options.some(({ id }) => id === typed) ? "" : typed.toLowerCase();
    shown = options.filter(({ id, label }) => `${id} ${label}`.toLowerCase().includes(filter)).slice(0, MAX_ROWS);
    list.replaceChildren(
      ...shown.map(({ id, label }, index) => {
        const item = node("li");
        item.id = `${list.id}-${index}`;
        item.setAttribute("role", "option");
        item.setAttribute("aria-selected", String(id === chosen()));
        item.append(node("span", "model-name", label));
        if (label !== id) item.append(node("span", "model-id", id));
        // Before the field would lose the focus, which closes the list.
        item.addEventListener("mousedown", (event) => event.preventDefault());
        item.addEventListener("click", () => pick(index));
        return item;
      }),
    );
    active = -1;
    input.removeAttribute("aria-activedescendant");
  }

  function open() {
    if (options.length === 0) return;
    draw();
    list.hidden = shown.length === 0;
    input.setAttribute("aria-expanded", String(!list.hidden));
    list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }

  function pick(index) {
    const { id } = shown[index];
    close();
    onPick(id);
  }

  input.addEventListener("click", open);
  input.addEventListener("input", open);
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (list.hidden) open();
      const down = event.key === "ArrowDown";
      move(active === -1 ? (down ? 0 : shown.length - 1) : active + (down ? 1 : -1));
    } else if (event.key === "Enter" && !list.hidden && shown.length > 0) {
      // What was typed to filter is not a model: the first row that matches is.
      event.preventDefault();
      pick(Math.max(active, 0));
    } else if (event.key === "Escape" && !list.hidden && !isAlwaysOpen) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });

  return {
    close,
    set(next) {
      options = next;
      if (options.length === 0) {
        list.replaceChildren();
        list.hidden = true;
        input.setAttribute("aria-expanded", "false");
      } else if (isAlwaysOpen) {
        open();
      } else if (!list.hidden) {
        draw();
      }
    },
  };
}
