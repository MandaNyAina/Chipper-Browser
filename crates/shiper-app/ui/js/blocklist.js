// shiper://blocklist: shows and edits exactly what the Rust Blocklist holds.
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
};

let state = { entries: [], blocked: 0, disabled: 0, locked: null, warning: null };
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
  sw.disabled = !!state.locked;
  const track = document.createElement("span");
  track.className = "track";
  const knob = document.createElement("span");
  knob.className = "knob";
  track.append(knob);
  sw.append(track);
  sw.addEventListener("click", () =>
    run({ op: "blocklist.set_enabled", pattern: e.pattern, enabled: !e.enabled }, sw),
  );

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "icon-btn";
  remove.setAttribute("aria-label", "Remove " + e.pattern);
  remove.title = "Remove";
  remove.disabled = !!state.locked;
  remove.append(icon("trash"));
  remove.addEventListener("click", () => run({ op: "blocklist.remove", pattern: e.pattern }));

  li.append(status, sw, remove);
  return li;
}

function render() {
  const entries = Array.isArray(state.entries) ? state.entries : [];
  els.count.textContent = (state.blocked | 0) + " blocked / " + (state.disabled | 0) + " disabled";
  els.list.replaceChildren(...entries.map(renderRow));
  els.list.hidden = entries.length === 0;
  els.empty.hidden = entries.length !== 0;

  const locked = state.locked ? String(state.locked) : "";
  els.locked.hidden = !locked;
  els.lockedText.textContent = locked ? locked + " Adding and removing sites is turned off until it is fixed." : "";
  els.input.disabled = !!locked;
  els.add.disabled = !!locked || busy;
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
  showNote(null);
  try {
    const next = await send(msg);
    apply(next);
    if (next && next.warning) showNote(String(next.warning));
    return true;
  } catch (e) {
    showError(e.message);
    return false;
  } finally {
    busy = false;
    render();
    if (focusAfter && focusAfter.isConnected) focusAfter.focus();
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

render();
send({ op: "blocklist.list" }).then(apply, (e) => showError(e.message));
