// Provisional toolbar UI (Task 7 replaces the look, keeps the bridge contract).
//
// UI -> Rust: window.cefQuery({request: JSON.stringify({op, ...})}) (CEF MessageRouter,
// injected only into this toolbar page). Rust -> UI: window.__shiper.onEvent(event),
// with event = {type: "tabs.changed", tabs: [...]} or {type: "notice", text}.

const state = { tabs: [] };
const $ = (sel) => document.querySelector(sel);

function send(msg) {
  return new Promise((resolve, reject) => {
    if (typeof window.cefQuery !== "function") {
      reject(new Error("bridge unavailable"));
      return;
    }
    window.cefQuery({
      request: JSON.stringify(msg),
      persistent: false,
      onSuccess: (response) => resolve(response),
      onFailure: (_code, message) => reject(new Error(message)),
    });
  });
}

function act(msg) {
  send(msg).catch((e) => showNotice(e.message));
}

function showNotice(text) {
  $("#notice").textContent = text;
}

function activeTab() {
  return state.tabs.find((t) => t.active);
}

function displayUrl(url) {
  return url === "about:blank" ? "" : url;
}

function renderTab(t) {
  const el = document.createElement("div");
  el.className = "tab" + (t.active ? " active" : "") + (t.loading ? " loading" : "");
  el.setAttribute("role", "tab");
  el.setAttribute("aria-selected", t.active ? "true" : "false");
  el.dataset.id = String(t.id);

  const title = document.createElement("button");
  title.type = "button";
  title.className = "tab-title";
  title.textContent = t.title || displayUrl(t.url) || "New tab";
  title.title = title.textContent;
  title.addEventListener("click", () => act({ op: "tab.activate", id: t.id }));

  const close = document.createElement("button");
  close.type = "button";
  close.className = "tab-close";
  close.textContent = "×";
  close.setAttribute("aria-label", "Close tab");
  close.addEventListener("click", () => act({ op: "tab.close", id: t.id }));

  el.append(title, close);
  return el;
}

function render() {
  $("#tabs").replaceChildren(...state.tabs.map(renderTab));
  const t = activeTab();
  $("#back").disabled = !(t && t.canGoBack);
  $("#forward").disabled = !(t && t.canGoForward);
  $("#reload").disabled = !t;
  const address = $("#address");
  if (document.activeElement !== address) {
    address.value = t ? displayUrl(t.url) : "";
  }
}

function onEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.type === "tabs.changed") {
    state.tabs = Array.isArray(ev.tabs) ? ev.tabs : [];
    render();
  } else if (ev.type === "notice") {
    showNotice(String(ev.text ?? ""));
  }
}

Object.defineProperty(window, "__shiper", {
  value: Object.freeze({ onEvent }),
  writable: false,
  configurable: false,
});

function withActive(op) {
  const t = activeTab();
  if (t) act({ op, id: t.id });
}

$("#new-tab").addEventListener("click", () => act({ op: "tab.new" }));
$("#back").addEventListener("click", () => withActive("tab.back"));
$("#forward").addEventListener("click", () => withActive("tab.forward"));
$("#reload").addEventListener("click", () => withActive("tab.reload"));
// OS fullscreen of the window (same as F11 / Ctrl+Cmd+F).
$("#fullscreen").addEventListener("click", () => act({ op: "os.fullscreen.toggle" }));
$("#address-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = activeTab();
  const input = $("#address").value;
  if (t) {
    showNotice("");
    act({ op: "tab.navigate", id: t.id, input });
    $("#address").blur();
  } else {
    act({ op: "tab.new", url: input });
  }
});
$("#address").addEventListener("focus", (e) => e.target.select());
$("#address").addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    render();
    e.target.blur();
  }
});
