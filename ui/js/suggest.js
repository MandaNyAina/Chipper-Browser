// Suggestions under the address bar, toolbar side.
//
// The toolbar is a short view, so the list itself is drawn by the main process in an overlay view
// (chipper://suggest/, see src/main/suggestions.ts). This module only watches the field:
//  - after a short pause in typing it sends {op:"history.suggest", text, x, y, width} (the
//    field's rectangle: where the list goes) and gets back the rows and a possible inline
//    completion; the main process computes both from history and bookmarks, nothing here names an address;
//  - Up / Down walk the rows (the field shows the row's address, Escape or going past the
//    ends brings back what was typed) and tell the main process which row to highlight; Tab completes
//    with the row; Enter submits the field as always; Escape closes the list, a second one
//    leaves the field;
//  - for assistive technology the field is a combobox over a hidden mirror of the rows
//    (role=listbox / option, aria-expanded, aria-activedescendant): the visible list lives in
//    another document, which aria-activedescendant cannot point into.
// Every string from the main process is set with textContent.

const DEBOUNCE_MS = 60;
const BLUR_MS = 150;
const MAX_ROWS = 6;

export function initSuggest({ address, send }) {
  const field = address.closest(".address") || address;
  const mirror = document.createElement("div");
  mirror.id = "suggest-a11y";
  mirror.className = "visually-hidden";
  mirror.setAttribute("role", "listbox");
  mirror.setAttribute("aria-label", "Suggested addresses");
  field.after(mirror);

  address.setAttribute("role", "combobox");
  address.setAttribute("aria-autocomplete", "list");
  address.setAttribute("aria-controls", mirror.id);
  address.setAttribute("aria-expanded", "false");

  const s = { items: [], sel: -1, typed: "", seq: 0, timer: 0, blur: 0, composing: false, deleting: false };

  const open = () => s.items.length > 0;

  function setExpanded() {
    address.setAttribute("aria-expanded", open() ? "true" : "false");
    if (s.sel >= 0) address.setAttribute("aria-activedescendant", "sug-opt-" + s.sel);
    else address.removeAttribute("aria-activedescendant");
  }

  function renderMirror() {
    mirror.replaceChildren(
      ...s.items.map((it, i) => {
        const o = document.createElement("div");
        o.id = "sug-opt-" + i;
        o.setAttribute("role", "option");
        o.setAttribute("aria-selected", i === s.sel ? "true" : "false");
        o.textContent = it.title ? it.title + ", " + it.url : it.url;
        return o;
      }),
    );
    setExpanded();
  }

  /** Closes the list. `restore`: put back what the user typed (Escape, leaving a row). */
  function close(restore) {
    clearTimeout(s.timer);
    s.seq++;
    if (restore && s.sel >= 0) address.value = s.typed;
    const was = open();
    s.items = [];
    s.sel = -1;
    renderMirror();
    if (was) send({ op: "history.hide" }).catch(() => {});
    return was;
  }

  async function query() {
    const text = address.value;
    if (!text.trim() || s.composing) {
      close(false);
      return;
    }
    const mine = ++s.seq;
    const r = field.getBoundingClientRect();
    let reply;
    try {
      reply = JSON.parse(
        await send({
          op: "history.suggest",
          text,
          x: Math.max(0, Math.round(r.left)),
          y: Math.max(0, Math.round(r.bottom)),
          width: Math.max(0, Math.round(r.width)),
        }),
      );
    } catch {
      return; // suggestions are an extra: a failed one is just no list
    }
    // A newer keystroke, a blur or an Escape happened meanwhile: this answer is stale.
    if (mine !== s.seq || document.activeElement !== address || address.value !== text) return;
    s.items = Array.isArray(reply.items) ? reply.items.slice(0, MAX_ROWS) : [];
    s.typed = text;
    s.sel = -1;
    renderMirror();
    inlineComplete(typeof reply.completion === "string" ? reply.completion : "");
  }

  /** Fills in the rest of the host after the typed text, selected, so typing on replaces it. */
  function inlineComplete(completion) {
    const typed = s.typed;
    if (
      !completion ||
      s.deleting ||
      address.selectionStart !== typed.length ||
      address.selectionEnd !== typed.length ||
      completion.length <= typed.length ||
      completion.slice(0, typed.length).toLowerCase() !== typed.toLowerCase()
    ) {
      return;
    }
    address.value = typed + completion.slice(typed.length);
    address.setSelectionRange(typed.length, address.value.length);
  }

  function move(delta) {
    const n = s.items.length;
    let next = s.sel + delta;
    if (next >= n) next = -1;
    if (next < -1) next = n - 1;
    s.sel = next;
    address.value = next >= 0 ? s.items[next].url : s.typed;
    renderMirror();
    send({ op: "history.select", index: next >= 0 ? next : null }).catch(() => {});
  }

  address.addEventListener("beforeinput", (e) => {
    s.deleting = typeof e.inputType === "string" && e.inputType.startsWith("delete");
  });
  address.addEventListener("input", () => {
    clearTimeout(s.timer);
    s.sel = -1;
    s.timer = setTimeout(query, DEBOUNCE_MS);
  });
  address.addEventListener("compositionstart", () => (s.composing = true));
  address.addEventListener("compositionend", () => {
    s.composing = false;
    clearTimeout(s.timer);
    s.timer = setTimeout(query, DEBOUNCE_MS);
  });

  address.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (open()) {
        e.preventDefault();
        move(e.key === "ArrowDown" ? 1 : -1);
      } else if (e.key === "ArrowDown" && address.value.trim()) {
        e.preventDefault();
        query();
      }
    } else if (e.key === "Escape" && open()) {
      // First Escape closes the list (and restores the typed text); the next one leaves the
      // field (the toolbar's own handler).
      e.preventDefault();
      e.stopImmediatePropagation();
      close(true);
    } else if (e.key === "Tab" && !e.shiftKey && open()) {
      const it = s.items[s.sel >= 0 ? s.sel : 0];
      e.preventDefault();
      address.value = it.url;
      address.setSelectionRange(address.value.length, address.value.length);
      s.typed = address.value;
      close(false);
    }
  });

  address.addEventListener("focus", () => clearTimeout(s.blur));
  address.addEventListener("blur", () => {
    // Not at once: a press on a row of the list blurs the field first.
    clearTimeout(s.timer);
    s.blur = setTimeout(() => close(false), BLUR_MS);
  });

  return {
    /** A row was picked in the list: the main process loads it; the field lets go. */
    picked() {
      clearTimeout(s.blur);
      close(false);
      address.blur();
    },
    close,
  };
}
