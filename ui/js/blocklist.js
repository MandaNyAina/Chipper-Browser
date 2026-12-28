// chipper://blocklist: shows and edits exactly what the the main process Blocklist holds.
//
// Every op goes through window.cefQuery (injected only in this page's main frame; the
// browser process accepts it only from the tab the toolbar opened for it). Each successful
// reply is the whole list: {entries:[{pattern, enabled}], blocked, disabled, locked,
// adLists}. A failure carries a message for the person, shown under the field.
// All text from the list is set with textContent.

const SVG = "http://www.w3.org/2000/svg";
const $ = (sel) => document.querySelector(sel);

const els = {
  count: $("#count"),
  locked: $("#locked"),
  lockedText: $("#locked-text"),
  form: $("#add-form"),
  input: $("#pattern"),
  add: $("#add"),
  error: $("#pattern-error"),
  errorText: $("#pattern-error-text"),
  list: $("#list"),
  empty: $("#empty"),
  adLists: $("#ad-lists"),
};

let state = {
  entries: [],
  blocked: 0,
  disabled: 0,
  locked: null,
  adLists: { lists: [] },
};
let busy = false;

function send(msg) {
  return new Promise((resolve, reject) => {
    if (typeof window.cefQuery !== "function") {
      reject(new Error("This page can only be used from the Blocklist button in the toolbar."));
      return;
    }
    window.cefQuery({
      request: JSON.stringify(msg),
      persistent: false,
      onSuccess: (response) => {
        try {
          resolve(JSON.parse(response));
        } catch {
          reject(new Error("Unexpected reply."));
        }
      },
      onFailure: (_code, message) => reject(new Error(message || "Something went wrong.")),
    });
  });
}

function icon(name) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", "icons.svg#" + name);
  svg.append(use);
  return svg;
}

// ------------------------------------------------------------------ messages

function showError(text) {
  els.errorText.textContent = text;
  els.error.hidden = false;
  els.input.setAttribute("aria-invalid", "true");
}

function clearError() {
  els.error.hidden = true;
  els.errorText.textContent = "";
  els.input.removeAttribute("aria-invalid");
}

// ------------------------------------------------------------------ render

function renderRow(e) {
  const li = document.createElement("li");
  li.className =
    "row flex min-h-14 items-center gap-3 py-2 pr-2 pl-4 transition-colors hover:bg-base-300/50" + (e.enabled ? "" : " off");
  li.dataset.pattern = e.pattern;

  const pattern = document.createElement("span");
  pattern.className = "pattern min-w-0 flex-1 wrap-anywhere" + (e.enabled ? "" : " text-muted line-through");
  pattern.textContent = e.pattern;
  li.append(pattern);

  const status = document.createElement("span");
  status.className = "state shrink-0 text-sm text-muted";
  status.textContent = e.enabled ? "Blocked" : "Paused";
  status.setAttribute("aria-hidden", "true");

  const sw = document.createElement("button");
  sw.type = "button";
  sw.className = "switch d-toggle d-toggle-primary shrink-0";
  sw.setAttribute("role", "switch");
  sw.setAttribute("aria-checked", e.enabled ? "true" : "false");
  sw.setAttribute("aria-label", "Block " + e.pattern);
  sw.title = e.enabled ? "Pause blocking" : "Block again";
  sw.disabled = disabledReason() !== "";
  sw.addEventListener("click", () =>
    run(
      { op: "blocklist.set_enabled", pattern: e.pattern, enabled: !e.enabled },
      focusTarget(li, ".switch"),
    ),
  );

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "icon-btn d-btn d-btn-ghost d-btn-square d-btn-sm shrink-0 text-muted hover:text-error";
  remove.setAttribute("aria-label", "Remove " + e.pattern);
  remove.title = "Remove";
  remove.disabled = disabledReason() !== "";
  remove.append(icon("trash"));
  remove.addEventListener("click", () =>
    run({ op: "blocklist.remove", pattern: e.pattern }, focusTarget(li, ".icon-btn")),
  );

  li.append(status, sw, remove);
  return li;
}

const LIST_STATES = {
  active: "Active",
  failed: "Failed",
  pending: "Waiting",
};

const LIST_TONES = {
  active: "d-badge-success",
  failed: "d-badge-error",
};

/** The ad filter lists and which are active (all text set with textContent). */
function renderAdLists() {
  const info = state.adLists && typeof state.adLists === "object" ? state.adLists : {};
  const lists = Array.isArray(info.lists) ? info.lists : [];
  els.adLists.replaceChildren(
    ...lists.map((l) => {
      const li = document.createElement("li");
      li.className = "ad-list flex min-h-12 items-center gap-3 px-4 py-2 " + String(l.state);
      li.dataset.id = String(l.id);
      const name = document.createElement("span");
      name.className = "ad-list-name shrink-0 font-semibold";
      name.textContent = l.name;
      const detail = document.createElement("span");
      detail.className = "ad-list-detail min-w-0 flex-1 truncate text-sm text-muted";
      const parts = [];
      if (l.updated) parts.push("updated " + new Date(l.updated * 1000).toLocaleDateString());
      if (l.error) parts.push("last download failed");
      detail.textContent = parts.join(" \u00b7 ");
      if (l.error) detail.title = String(l.error);
      const tag = document.createElement("span");
      tag.className = "tag ad-list-state d-badge d-badge-soft shrink-0 " + (LIST_TONES[l.state] ?? "d-badge-neutral");
      tag.textContent = LIST_STATES[l.state] || String(l.state);
      li.append(name, detail, tag);
      return li;
    }),
  );
}

function render() {
  renderAdLists();
  const entries = Array.isArray(state.entries) ? state.entries : [];
  els.count.textContent = (state.blocked | 0) + " blocked / " + (state.disabled | 0) + " disabled";
  els.list.replaceChildren(...entries.map(renderRow));
  els.list.hidden = entries.length === 0;
  els.empty.hidden = entries.length !== 0;

  const why = disabledReason();
  els.locked.hidden = !why;
  els.lockedText.textContent = why;
  els.input.disabled = !!why;
  els.add.disabled = !!why || busy;
}

/** Why editing is off ("" when it is on): the list is locked. */
function disabledReason() {
  return state.locked ? String(state.locked) + " Adding and removing sites is turned off until it is fixed." : "";
}

// ------------------------------------------------------------------ focus after an edit

/** Where focus should go after re-rendering: the same control of the same row, else of
 *  the row now at that position (the next one), else of the last row, else the field. */
function focusTarget(li, sel) {
  return { pattern: li.dataset.pattern, index: [...els.list.children].indexOf(li), sel };
}

function restoreFocus(t) {
  if (!t) return;
  const rows = [...els.list.children];
  const row =
    rows.find((r) => r.dataset.pattern === t.pattern) ||
    rows[Math.min(t.index, rows.length - 1)];
  const el = row && row.querySelector(t.sel);
  if (el && !el.disabled) el.focus();
  else if (!els.input.disabled) els.input.focus();
}

function apply(next) {
  if (next && typeof next === "object") {
    state = next;
    render();
  }
}

/** Runs an op; on success re-renders from the reply, else shows the message. */
async function run(msg, focusAfter) {
  if (busy) return false;
  busy = true;
  els.add.disabled = true;
  clearError();
  try {
    apply(await send(msg));
    return true;
  } catch (e) {
    showError(e.message);
    return false;
  } finally {
    busy = false;
    render();
    restoreFocus(focusAfter);
  }
}

// ------------------------------------------------------------------ add

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const pattern = els.input.value.trim();
  if (!pattern) {
    showError("Enter a host such as ads.example.com, or paste a link.");
    els.input.focus();
    return;
  }
  if (await run({ op: "blocklist.add", pattern })) {
    els.input.value = "";
  }
  els.input.focus();
});

els.input.addEventListener("input", () => {
  if (!els.error.hidden) clearError();
});

els.input.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && els.input.value) {
    e.preventDefault();
    els.input.value = "";
    clearError();
  }
});

// ------------------------------------------------------------------ start

// The lists are downloaded in the background: look again whenever the page is shown.
window.addEventListener("focus", () => {
  if (busy) return;
  send({ op: "blocklist.list" }).then(
    (next) => next && typeof next === "object" && apply(next),
    () => {},
  );
});

render();
send({ op: "blocklist.list" }).then(apply, (e) => showError(e.message));
