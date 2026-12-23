// chipper://blocklist: shows and edits exactly what the the main process Blocklist holds.
//
// Every op goes through window.cefQuery (injected only in this page's main frame; the
// browser process accepts it only from the tab the toolbar opened for it). Each successful
// reply is the whole list: {entries:[{pattern, enabled, httpOnly}], blocked, disabled,
// locked, warning}. A failure carries a message for the person, shown under the field.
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
  note: $("#pattern-note"),
  noteText: $("#pattern-note-text"),
  list: $("#list"),
  empty: $("#empty"),
  adLists: $("#ad-lists"),
  adStarter: $("#ad-starter"),
  adDropped: $("#ad-dropped"),
};

let state = {
  entries: [],
  blocked: 0,
  disabled: 0,
  locked: null,
  warning: null,
  adLists: { starter: false, lists: [] },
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

function showNote(text) {
  els.noteText.textContent = text || "";
  els.note.hidden = !text;
}

// ------------------------------------------------------------------ render

function renderRow(e) {
  const li = document.createElement("li");
  li.className = "row" + (e.enabled ? "" : " off");
  li.dataset.pattern = e.pattern;

  const pattern = document.createElement("span");
  pattern.className = "pattern";
  pattern.textContent = e.pattern;
  li.append(pattern);

  if (e.httpOnly) {
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = "HTTP only";
    tag.title = "WebSocket connections to this pattern are not blocked; only HTTP(S) requests are.";
    li.append(tag);
  }

  const status = document.createElement("span");
  status.className = "state";
  status.textContent = e.enabled ? "Blocked" : "Paused";
  status.setAttribute("aria-hidden", "true");

  const sw = document.createElement("button");
  sw.type = "button";
  sw.className = "switch";
  sw.setAttribute("role", "switch");
  sw.setAttribute("aria-checked", e.enabled ? "true" : "false");
  sw.setAttribute("aria-label", "Block " + e.pattern);
  sw.title = e.enabled ? "Pause blocking" : "Block again";
  sw.disabled = disabledReason() !== "";
  const track = document.createElement("span");
  track.className = "track";
  const knob = document.createElement("span");
  knob.className = "knob";
  track.append(knob);
  sw.append(track);
  sw.addEventListener("click", () =>
    run(
      { op: "blocklist.set_enabled", pattern: e.pattern, enabled: !e.enabled },
      focusTarget(li, ".switch"),
    ),
  );

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "icon-btn";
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
  off: "Not downloaded",
};

function megabytes(n) {
  return n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB";
}

/** The ad filter lists and which are active (all text set with textContent). */
function renderAdLists() {
  const info = state.adLists && typeof state.adLists === "object" ? state.adLists : {};
  const lists = Array.isArray(info.lists) ? info.lists : [];
  els.adLists.replaceChildren(
    ...lists.map((l) => {
      const li = document.createElement("li");
      li.className = "ad-list " + String(l.state);
      li.dataset.id = String(l.id);
      const name = document.createElement("span");
      name.className = "ad-list-name";
      name.textContent = l.name;
      const detail = document.createElement("span");
      detail.className = "ad-list-detail";
      const parts = [];
      if (l.bytes) parts.push(megabytes(l.bytes));
      if (l.updated) parts.push("updated " + new Date(l.updated * 1000).toLocaleDateString());
      if (l.error) parts.push("last download failed");
      detail.textContent = parts.join(" \u00b7 ");
      if (l.error) detail.title = String(l.error);
      const tag = document.createElement("span");
      tag.className = "tag ad-list-state";
      tag.textContent = LIST_STATES[l.state] || String(l.state);
      li.append(name, detail, tag);
      return li;
    }),
  );
  els.adStarter.hidden = !info.starter;
  const dropped = Number(info.droppedRules) || 0;
  els.adDropped.hidden = dropped === 0;
  els.adDropped.textContent =
    dropped === 1
      ? "1 rule of these lists cannot be used by this browser's engine (it needs a feature the engine lacks) and was left out."
      : dropped + " rules of these lists cannot be used by this browser's engine (they need a feature the engine lacks) and were left out.";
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

/** Why editing is off ("" when it is on): this page was replaced, or the list is locked. */
function disabledReason() {
  if (replaced) return REPLACED + " Use that tab to edit the list.";
  if (state.locked) return String(state.locked) + " Adding and removing sites is turned off until it is fixed.";
  return "";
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

// ------------------------------------------------------------------ replaced

/** Exactly the browser's message for a page another Blocklist tab took over. */
const REPLACED = "This page was replaced by another Blocklist tab.";
let replaced = false;

function markReplaced() {
  replaced = true;
  clearError();
  showNote(null);
  render();
}

// Sent by the browser when another tab becomes the Blocklist tab.
window.addEventListener("chipper:replaced", markReplaced);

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
  showNote(null);
  try {
    const next = await send(msg);
    apply(next);
    if (next && next.warning) showNote(String(next.warning));
    return true;
  } catch (e) {
    if (e.message === REPLACED) markReplaced();
    else showError(e.message);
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
send({ op: "blocklist.list" }).then(apply, (e) =>
  e.message === REPLACED ? markReplaced() : showError(e.message),
);
