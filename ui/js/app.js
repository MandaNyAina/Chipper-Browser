// Toolbar UI.
//
// UI -> the main process: window.cefQuery({request: JSON.stringify({op, ...})}) (CEF MessageRouter,
// injected only into this page's main frame; the browser process checks the sender).
// the main process -> UI: window.__chipper.onEvent(event) with event.type one of "tabs.changed",
// "bookmarks.changed", "notice", "update.changed", "menu.closed", "suggest.picked". Every page-derived string is set with
// textContent or an attribute, never parsed as HTML.

import { initSuggest } from "./suggest.js";

const SVG = "http://www.w3.org/2000/svg";
const NOTICE_MS = 5000;
const BLOCKLIST_URLS = ["chipper://blocklist", "chipper://blocklist/"];
const HOME_URLS = ["chipper://home", "chipper://home/"];

const state = { tabs: [], lastActive: null };
const $ = (sel) => document.querySelector(sel);

// ------------------------------------------------------------------ bridge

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
  return send(msg).catch((e) => showNotice(e.message));
}

// ------------------------------------------------------------------ helpers

function icon(name, size) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  if (size) {
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
  }
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", "icons.svg#" + name);
  svg.append(use);
  return svg;
}

function parse(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isBlocklist(url) {
  return BLOCKLIST_URLS.includes(url);
}

/** The new-tab page: its address is never shown (the field stays empty). */
function isHome(url) {
  return HOME_URLS.includes(url);
}

function isWeb(url) {
  const u = parse(url);
  return !!u && (u.protocol === "http:" || u.protocol === "https:");
}

/** What the address bar shows while it is not being edited. */
function displayUrl(url) {
  if (!url || url === "about:blank" || isHome(url)) return "";
  if (isBlocklist(url)) return "chipper://blocklist";
  const u = parse(url);
  if (u && (u.protocol === "http:" || u.protocol === "https:")) {
    const rest = u.pathname === "/" && !u.search && !u.hash ? "" : u.pathname + u.search + u.hash;
    return u.host + rest;
  }
  return url;
}

function tabTitle(t) {
  const title = (t.title || "").trim();
  if (isHome(t.url)) return title || "New tab";
  if (!title || title === "about:blank" || (t.url === "about:blank" && title === t.url)) {
    return t.url && t.url !== "about:blank" ? displayUrl(t.url) : "New tab";
  }
  return title;
}

function activeTab() {
  return state.tabs.find((t) => t.active);
}

function addressGlyph(url) {
  if (isBlocklist(url)) return "shield";
  if (isHome(url) || !url || url === "about:blank") return "search";
  const u = parse(url);
  if (u && u.protocol === "https:") return "lock";
  return "globe";
}

// ------------------------------------------------------------------ notice

let noticeTimer = 0;

function hideNotice() {
  clearTimeout(noticeTimer);
  const n = $("#notice");
  n.classList.remove("show");
  n.replaceChildren();
}

function showNotice(text) {
  const n = $("#notice");
  clearTimeout(noticeTimer);
  if (!text) {
    hideNotice();
    return;
  }
  const span = document.createElement("span");
  span.className = "notice-text min-w-0 truncate";
  span.textContent = text;
  span.title = text;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "notice-close d-btn d-btn-ghost d-btn-circle relative size-6 min-h-0 flex-none text-muted";
  close.setAttribute("aria-label", "Dismiss");
  close.append(icon("close"));
  n.replaceChildren(span, close);
  n.classList.remove("show");
  void n.offsetWidth; // restart the entrance for a repeated notice
  n.classList.add("show");
  noticeTimer = setTimeout(hideNotice, NOTICE_MS);
}

$("#notice").addEventListener("click", hideNotice);

// ------------------------------------------------------------------ tabs

/** What a tab's favicon slot shows: one node kind per state, swapped only when it changes. */
function favKind(t) {
  if (t.loading) return "spinner";
  if (isHome(t.url)) return "home";
  if (isBlocklist(t.url)) return "shield";
  // The page's own icon (a data: PNG from the browser process), else the default globe.
  return t.favicon ? t.favicon : "globe";
}

function favNode(kind) {
  if (kind === "spinner") {
    const s = document.createElement("span");
    s.className = "spinner d-loading d-loading-spinner size-4 text-primary";
    s.setAttribute("aria-hidden", "true");
    return s;
  }
  if (kind === "home") {
    const img = document.createElement("img");
    img.className = "favicon-img";
    img.src = "img/favicon-mark.png";
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    return img;
  }
  if (kind.startsWith("data:image/png;base64,")) {
    const img = document.createElement("img");
    img.className = "favicon-img";
    img.src = kind;
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    // A corrupt icon falls back to the globe instead of a broken-image box.
    img.addEventListener("error", () => img.replaceWith(icon("globe")), { once: true });
    return img;
  }
  return icon(kind);
}

/** One tab's DOM, created once per tab id and then only patched (see patchRow). */
function createRow(t) {
  const row = { tab: t, kind: "", title: null, active: null, loading: null };
  const el = document.createElement("div");
  el.className = "tab";
  el.setAttribute("role", "presentation");
  el.dataset.id = String(t.id);

  const main = document.createElement("button");
  main.type = "button";
  main.className = "tab-main";
  main.id = "tab-" + t.id;
  main.setAttribute("role", "tab");
  main.dataset.id = String(t.id);

  const fav = document.createElement("span");
  fav.className = "favicon";
  const label = document.createElement("span");
  label.className = "tab-title";
  // One text node for the whole life of the tab: a new title rewrites its data (no node
  // is replaced).
  const text = document.createTextNode("");
  label.append(text);
  main.append(fav, label);
  main.addEventListener("click", () => {
    if (!row.tab.active) act({ op: "tab.activate", id: row.tab.id });
  });

  const close = document.createElement("button");
  close.type = "button";
  close.className = "tab-close";
  close.tabIndex = -1;
  close.title = "Close tab";
  close.append(icon("close"));
  close.addEventListener("click", (e) => {
    e.stopPropagation();
    act({ op: "tab.close", id: row.tab.id });
  });

  el.append(main, close);
  // Middle click closes, as in every browser.
  el.addEventListener("auxclick", (e) => {
    if (e.button === 1) act({ op: "tab.close", id: row.tab.id });
  });
  Object.assign(row, { el, main, fav, text, close });
  return row;
}

/** Brings a row up to date with tab `t`, touching only what changed (a changed class
 *  transitions on the existing node: the active pill fades, the spinner is not restarted). */
function patchRow(row, t) {
  row.tab = t;
  const title = tabTitle(t);
  const active = !!t.active;
  const loading = !!t.loading;
  if (row.active !== active) {
    row.el.classList.toggle("active", active);
    row.main.setAttribute("aria-selected", active ? "true" : "false");
    row.main.tabIndex = active ? 0 : -1;
    row.active = active;
  }
  if (row.loading !== loading) {
    row.el.classList.toggle("loading", loading);
    row.loading = loading;
  }
  if (row.title !== title) {
    row.text.data = title;
    row.main.title = title;
    row.close.setAttribute("aria-label", "Close " + title);
    row.title = title;
  }
  const kind = favKind(t);
  if (row.kind !== kind) {
    row.fav.replaceChildren(favNode(kind));
    row.kind = kind;
  }
}

function updateOverflow() {
  const s = $("#tabs");
  const max = s.scrollWidth - s.clientWidth;
  s.classList.toggle("more-left", s.scrollLeft > 1);
  s.classList.toggle("more-right", max - s.scrollLeft > 1);
}

/** Strip rendering is keyed by tab id: a title, address or loading event patches that
 *  tab's row only (no node is created or removed), so nothing flickers, the scroll
 *  position, the hover and the keyboard focus stay, and a changed title cannot move a tab
 *  (tabs have a definite width). Only a new tab adds a row, only a closed one removes it. */
const rows = new Map();

function renderTabs() {
  const strip = $("#tabs");
  const live = new Set(state.tabs.map((t) => t.id));
  for (const [id, row] of rows) {
    if (!live.has(id)) {
      row.el.remove();
      rows.delete(id);
    }
  }
  state.tabs.forEach((t, i) => {
    let row = rows.get(t.id);
    if (!row) {
      row = createRow(t);
      rows.set(t.id, row);
    }
    patchRow(row, t);
    // Keep the DOM order equal to the tab order, moving a node only when it is misplaced.
    const here = strip.children[i];
    if (here !== row.el) strip.insertBefore(row.el, here || null);
  });
  const a = activeTab();
  if (a && a.id !== state.lastActive) {
    state.lastActive = a.id;
    revealActive();
  }
  updateOverflow();
}

function revealActive() {
  const a = activeTab();
  const el = a && $("#tabs").querySelector('.tab[data-id="' + a.id + '"]');
  if (el) el.scrollIntoView({ block: "nearest", inline: "nearest" });
}

$("#tabs").addEventListener("scroll", updateOverflow, { passive: true });
// A narrower window must not leave the active tab scrolled out of sight.
window.addEventListener("resize", () => {
  revealActive();
  updateOverflow();
});
// A vertical wheel scrolls the strip sideways.
$("#tabs").addEventListener(
  "wheel",
  (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      $("#tabs").scrollLeft += e.deltaY;
      e.preventDefault();
    }
  },
  { passive: false },
);

// Keyboard in the tab strip: arrows / Home / End move between tabs, Enter or Space
// selects, Delete or Backspace closes.
$("#tabs").addEventListener("keydown", (e) => {
  const cur = e.target.closest(".tab-main");
  if (!cur) return;
  const all = [...document.querySelectorAll("#tabs .tab-main")];
  const i = all.indexOf(cur);
  let next = null;
  if (e.key === "ArrowRight") next = all[(i + 1) % all.length];
  else if (e.key === "ArrowLeft") next = all[(i - 1 + all.length) % all.length];
  else if (e.key === "Home") next = all[0];
  else if (e.key === "End") next = all[all.length - 1];
  else if (e.key === "Delete" || e.key === "Backspace") {
    e.preventDefault();
    act({ op: "tab.close", id: Number(cur.dataset.id) });
    return;
  }
  if (next) {
    e.preventDefault();
    all.forEach((b) => (b.tabIndex = b === next ? 0 : -1));
    next.focus();
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
});

// ------------------------------------------------------------------ bar

function renderBar() {
  const t = activeTab();
  $("#back").disabled = !(t && t.canGoBack);
  $("#forward").disabled = !(t && t.canGoForward);
  const reload = $("#reload");
  reload.disabled = !t;
  const stop = !!(t && t.loading);
  reload.dataset.stop = stop ? "1" : "";
  $("#reload-glyph").setAttribute("href", "icons.svg#" + (stop ? "stop" : "reload"));
  reload.setAttribute("aria-label", stop ? "Stop loading" : "Reload");
  reload.title = stop ? "Stop loading" : "Reload";

  const address = $("#address");
  if (document.activeElement !== address) {
    address.value = t ? displayUrl(t.url) : "";
  }
  $("#address-glyph").setAttribute("href", "icons.svg#" + addressGlyph(t ? t.url : ""));

  const star = $("#star");
  const web = !!(t && isWeb(t.url));
  star.disabled = !web;
  const on = web && !!t.bookmarked;
  star.setAttribute("aria-pressed", on ? "true" : "false");
  const label = on ? "Remove bookmark" : "Bookmark this page";
  star.setAttribute("aria-label", label);
  star.title = label;

  $("#blocklist").classList.toggle("is-current", !!(t && isBlocklist(t.url)));
}

function render() {
  renderTabs();
  renderBar();
}

// A page load sends a burst of tabs.changed (title, address, loading state, back / forward):
// they are applied once per frame, from the latest state. The timer is a fallback for a
// window that is not painting (occluded), where requestAnimationFrame would wait.
let frame = 0;
let frameTimer = 0;

function scheduleRender() {
  if (frame || frameTimer) return;
  const flush = () => {
    cancelAnimationFrame(frame);
    clearTimeout(frameTimer);
    frame = 0;
    frameTimer = 0;
    render();
  };
  frame = requestAnimationFrame(flush);
  frameTimer = setTimeout(flush, 80);
}

// ------------------------------------------------------------------ update

/** The button is there only when there is something to install, and says how far it is. */
function renderUpdate({ phase, version, percent }) {
  const button = $("#update");
  const names = {
    available: ["Update", `Update to version ${version} and restart`],
    downloading: [`${Number(percent) || 0}%`, `Downloading version ${version}`],
    installing: ["Restarting…", `Installing version ${version}`],
  };
  const [label, title] = names[phase] ?? ["", ""];
  button.hidden = label === "";
  button.disabled = phase !== "available";
  button.title = title;
  button.setAttribute("aria-label", title);
  $("#update-label").textContent = label;
}

$("#update").addEventListener("click", () => act({ op: "update.install" }));

// The shortcuts of the tooltips are written for a Mac.
if (!navigator.userAgent.includes("Macintosh")) {
  for (const button of document.querySelectorAll("button[title*='Cmd+']")) button.title = button.title.replace("Cmd+", "Ctrl+");
}

// ------------------------------------------------------------------ events from the main process

function onEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.type === "tabs.changed") {
    state.tabs = Array.isArray(ev.tabs) ? ev.tabs : [];
    scheduleRender();
  } else if (ev.type === "notice") {
    showNotice(String(ev.text ?? ""));
  } else if (ev.type === "chrome.changed") {
    // Room the tab strip leaves at its left end for the window's traffic lights
    // (0 when they are hidden or macOS fullscreen owns them). CSSOM, so CSP-clean.
    const n = Number(ev.lights_inset);
    const px = Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 0), 200) : 0;
    document.documentElement.style.setProperty("--lights-inset", `${px}px`);
  } else if (ev.type === "agent.changed") {
    const button = $("#agent");
    button.classList.toggle("is-current", !!ev.open);
    button.setAttribute("aria-pressed", ev.open ? "true" : "false");
    // A dot when the agent waits for the user, so that a closed panel is not forgotten.
    button.classList.toggle("needs-you", !!ev.waiting);
    button.setAttribute("aria-label", ev.waiting ? "Ask Agent: waiting for you" : "Ask Agent");
  } else if (ev.type === "update.changed") {
    renderUpdate(ev);
  } else if (ev.type === "menu.closed") {
    $("#bookmarks").setAttribute("aria-expanded", "false");
  } else if (ev.type === "suggest.picked") {
    // A row of the suggestion list was clicked: the main process loads it, the field lets go.
    suggest.picked();
  }
  // "bookmarks.changed": the star follows tabs.changed; the menu is built by the main process.
}

Object.defineProperty(window, "__chipper", {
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
$("#reload").addEventListener("click", (e) =>
  withActive(e.currentTarget.dataset.stop ? "tab.stop" : "tab.reload"),
);
$("#star").addEventListener("click", () => act({ op: "bookmark.toggle" }));
$("#blocklist").addEventListener("click", () => act({ op: "blocklist.open" }));
$("#history").addEventListener("click", () => act({ op: "history.open" }));
$("#agent").addEventListener("click", () => act({ op: "agent.toggle" }));
// OS fullscreen of the window (same as F11 / Ctrl+Cmd+F).
$("#fullscreen").addEventListener("click", () => act({ op: "os.fullscreen.toggle" }));

// The bookmarks menu is native (it has to draw over the page): the main process opens it under the
// button, left edges aligned, as a macOS pull-down menu.
$("#bookmarks").addEventListener("click", (e) => {
  const b = e.currentTarget;
  const r = b.getBoundingClientRect();
  b.setAttribute("aria-expanded", "true");
  act({ op: "bookmark.menu", x: Math.round(r.left), y: Math.round(r.bottom) + 4 }).then(
    () => {},
    () => b.setAttribute("aria-expanded", "false"),
  );
});

// ------------------------------------------------------------------ address field

const address = $("#address");
let selectOnMouseUp = false;
// Registered before the field's own Escape handler below, so a first Escape can close the
// suggestion list without also leaving the field.
const suggest = initSuggest({ address, send });

$("#address-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const t = activeTab();
  const input = address.value.trim();
  if (!input) return;
  hideNotice();
  if (t) {
    act({ op: "tab.navigate", id: t.id, input });
    address.blur();
  } else {
    act({ op: "tab.new", url: input });
  }
});

address.addEventListener("focus", () => {
  // Show the full URL while editing, all of it selected.
  const t = activeTab();
  if (t && t.url && t.url !== "about:blank" && !isHome(t.url)) {
    address.value = isBlocklist(t.url) ? "chipper://blocklist" : t.url;
  }
  address.select();
  selectOnMouseUp = true;
});

// A click that focused the field must not collapse the selection on mouse up.
address.addEventListener("mouseup", (e) => {
  if (selectOnMouseUp) {
    e.preventDefault();
    selectOnMouseUp = false;
  }
});

address.addEventListener("blur", () => {
  selectOnMouseUp = false;
  renderBar();
});

address.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    address.blur();
  }
});
