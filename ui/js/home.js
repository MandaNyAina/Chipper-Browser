// chipper://home: the new-tab page.
//
// One box, two modes. Search sends the text to the web search of the default engine; Ask
// starts the agent when a provider is set up, else sends the text as a prompt to claude.ai.
// The page never builds a URL: it sends only {op: "home.go", mode: "search" | "ask", text, target}
// through window.cefQuery (injected only in our own pages; the main process accepts it only
// from this page) and the main process decides what to do with it. `target` is where the hint says
// an ask goes, "agent" or "web": when that is no longer true, nothing is sent. Nothing leaves the
// browser until the person presses Enter or the arrow.

const MAX_CHARS = 4000;
const MAX_LINES = 6;
const $ = (sel) => document.querySelector(sel);

const MODES = {
  search: {
    placeholder: "Search the web",
    action: "Search",
    hint: "Press Enter to search the web.",
  },
  ask: {
    placeholder: "Ask Claude anything",
    action: "Ask",
    hint: "Press Enter to send your prompt to claude.ai. Shift+Enter adds a line.",
  },
};

// Ask once a provider is set up.
const AGENT = {
  placeholder: "Ask the agent anything",
  action: "Ask",
  hint: "Press Enter to run the agent.",
};

// Ask before the main process said which of the two it is.
const UNKNOWN = {
  placeholder: "Ask anything",
  action: "Ask",
  hint: "Checking whether the agent is set up…",
};

const q = $("#q");
const go = $("#go");
const hint = $("#hint");
const box = $(".box");
const segs = [...document.querySelectorAll("#mode [role=radio]")];

let mode = "search";
let busy = false;
// null: not known yet.
let agentReady = null;

const view = () => (mode === "search" || agentReady === false ? MODES[mode] : agentReady ? AGENT : UNKNOWN);

// Control characters other than a line break or a tab are never sent (the main process refuses them too).
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

function send(msg) {
  return new Promise((resolve, reject) => {
    if (typeof window.cefQuery !== "function") {
      reject(new Error("This page only works inside Chipper."));
      return;
    }
    window.cefQuery({
      request: JSON.stringify(msg),
      persistent: false,
      onSuccess: (response) => resolve(response),
      onFailure: (_code, message) => reject(new Error(message || "Something went wrong.")),
    });
  });
}

function setHint(text, isError) {
  hint.textContent = text;
  hint.classList.toggle("error", !!isError);
}

// The hint of the current mode; Ask without a provider also offers to set one up.
function showHint() {
  setHint(view().hint, false);
  if (mode !== "ask" || agentReady !== false) return;
  const link = document.createElement("button");
  link.type = "button";
  link.className = "link d-link d-link-primary";
  link.textContent = "Set up the agent";
  link.addEventListener("click", () => {
    send({ op: "home.settings" }).catch((e) => setHint(e.message, true));
  });
  hint.append(" ", link);
}

function showMode() {
  const m = view();
  q.placeholder = m.placeholder;
  $("#q-label").textContent = m.placeholder;
  go.setAttribute("aria-label", m.action);
}

// Asked again each time the page comes back: the provider is set up in another tab. For Ask only:
// macOS may then ask the user for the keychain, which a search has no use for.
async function refresh() {
  if (mode !== "ask") return;
  let ready;
  try {
    ready = JSON.parse(await send({ op: "home.state" })).agentReady === true;
  } catch {
    return; // The page keeps what it shows.
  }
  if (ready === agentReady) return;
  agentReady = ready;
  showMode();
  if (!hint.classList.contains("error")) showHint();
}

function autosize() {
  q.style.height = "auto";
  const max = MAX_LINES * 24; // line-height in home.css
  q.style.height = Math.min(q.scrollHeight, max) + "px";
}

function oneLine(text) {
  return text.replace(/\s*[\r\n]+\s*/g, " ");
}

function sync() {
  const filled = q.value.trim().length > 0;
  go.setAttribute("aria-disabled", filled ? "false" : "true");
}

function setMode(next) {
  if (!MODES[next]) return;
  mode = next;
  for (const s of segs) {
    const on = s.dataset.mode === next;
    s.setAttribute("aria-checked", on ? "true" : "false");
    s.tabIndex = on ? 0 : -1;
  }
  showMode();
  showHint();
  if (next === "search" && /[\r\n]/.test(q.value)) q.value = oneLine(q.value);
  autosize();
  sync();
  refresh();
}

for (const s of segs) {
  s.addEventListener("click", (e) => {
    setMode(s.dataset.mode);
    // A mouse click goes on typing; a keyboard activation keeps the focus on the control.
    if (e.detail > 0) q.focus();
  });
}

// Radiogroup keyboard: arrows move and select, Home / End jump.
$("#mode").addEventListener("keydown", (e) => {
  const i = segs.indexOf(document.activeElement);
  if (i < 0) return;
  let to = -1;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") to = (i + 1) % segs.length;
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") to = (i - 1 + segs.length) % segs.length;
  else if (e.key === "Home") to = 0;
  else if (e.key === "End") to = segs.length - 1;
  if (to < 0) return;
  e.preventDefault();
  setMode(segs[to].dataset.mode);
  segs[to].focus();
});

q.addEventListener("input", () => {
  if (q.value.length > MAX_CHARS) q.value = q.value.slice(0, MAX_CHARS);
  if (CONTROL.test(q.value)) q.value = q.value.replace(CONTROL, "");
  if (mode === "search" && /[\r\n]/.test(q.value)) q.value = oneLine(q.value);
  if (hint.classList.contains("error")) showHint();
  autosize();
  sync();
});

q.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return; // an IME is choosing a character
  if (e.key === "Enter") {
    if (e.shiftKey && mode === "ask") return; // a new line, Ask only
    e.preventDefault();
    submit();
  } else if (e.key === "Escape") {
    e.preventDefault();
    if (q.value) {
      q.value = "";
      autosize();
      sync();
    } else {
      q.blur();
    }
  }
});

function shake() {
  box.classList.remove("shake");
  void box.offsetWidth;
  box.classList.add("shake");
}

box.addEventListener("animationend", () => box.classList.remove("shake"));

async function submit() {
  if (busy) return;
  const text = q.value.replace(CONTROL, "");
  if (!text.trim()) {
    shake();
    q.focus();
    return;
  }
  if (mode === "ask" && agentReady === null) {
    // The hint says so. Not sent anywhere the person was not told of.
    shake();
    refresh();
    return;
  }
  busy = true;
  const typed = q.value;
  go.setAttribute("aria-busy", "true");
  try {
    const message = mode === "search" ? { mode, text: oneLine(text) } : { mode, text, target: agentReady ? "agent" : "web" };
    const reply = await send({ op: "home.go", ...message });
    if (reply === "agent" && q.value === typed) {
      // The page stays: a second Enter must not run the same task again. What was typed since stays.
      q.value = "";
      autosize();
      sync();
    }
  } catch (e) {
    setHint(e.message, true);
    refresh();
  } finally {
    busy = false;
    go.removeAttribute("aria-busy");
  }
}

$("#home-form").addEventListener("submit", (e) => {
  e.preventDefault();
  submit();
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});
window.addEventListener("focus", refresh);

setMode("search");
q.focus();
