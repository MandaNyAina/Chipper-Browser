// Toolbar UI.
//
// UI -> Rust: window.cefQuery({request: JSON.stringify({op, ...})}) (CEF MessageRouter,
// injected only into this page's main frame; the browser process checks the sender).
// Rust -> UI: window.__chipper.onEvent(event) with event.type one of "tabs.changed",
// "bookmarks.changed", "notice", "menu.closed". Every page-derived string is set with
// textContent or an attribute, never parsed as HTML.

const SVG = "http://www.w3.org/2000/svg";
const NOTICE_MS = 5000;
const BLOCKLIST_URLS = ["chipper://blocklist", "chipper://blocklist/"];
const HOME_URLS = ["chipper://home", "chipper://home/"];

const state = { tabs: [], lastActive: null, shown: null };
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
  span.className = "notice-text";
  span.textContent = text;
  span.title = text;
  const close = document.createElement("button");
  close.type = "button";
  close.className = "notice-close";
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

function renderTab(t) {
  const el = document.createElement("div");
  el.className = "tab" + (t.active ? " active" : "") + (t.loading ? " loading" : "");
  el.setAttribute("role", "presentation");
  el.dataset.id = String(t.id);
  const title = tabTitle(t);

  const main = document.createElement("button");
  main.type = "button";
  main.className = "tab-main";
  main.id = "tab-" + t.id;
  main.setAttribute("role", "tab");
  main.setAttribute("aria-selected", t.active ? "true" : "false");
  main.tabIndex = t.active ? 0 : -1;
  main.title = title;
  main.dataset.id = String(t.id);

  const fav = document.createElement("span");
  fav.className = "favicon";
  if (t.loading) {
    const s = document.createElement("span");
    s.className = "spinner";
    s.setAttribute("aria-hidden", "true");
    fav.append(s);
  } else if (isHome(t.url)) {
    const img = document.createElement("img");
    img.className = "favicon-img";
    img.src = "img/favicon-mark.png";
    img.alt = "";
    img.setAttribute("aria-hidden", "true");
    fav.append(img);
  } else {
    fav.append(icon(isBlocklist(t.url) ? "shield" : "globe"));
  }

  const label = document.createElement("span");
  label.className = "tab-title";
  label.textContent = title;
  main.append(fav, label);
  main.addEventListener("click", () => {
    if (!t.active) act({ op: "tab.activate", id: t.id });
  });

  const close = document.createElement("button");
  close.type = "button";
  close.className = "tab-close";
  close.tabIndex = -1;
  close.title = "Close tab";
  close.setAttribute("aria-label", "Close " + title);
  close.append(icon("close"));
  close.addEventListener("click", (e) => {
    e.stopPropagation();
    act({ op: "tab.close", id: t.id });
  });

  el.append(main, close);
  // Middle click closes, as in every browser.
  el.addEventListener("auxclick", (e) => {
    if (e.button === 1) act({ op: "tab.close", id: t.id });
  });
  return el;
}

function updateOverflow() {
  const s = $("#tabs");
  const max = s.scrollWidth - s.clientWidth;
  s.classList.toggle("more-left", s.scrollLeft > 1);
  s.classList.toggle("more-right", max - s.scrollLeft > 1);
}

function renderTabs() {
  const strip = $("#tabs");
  const focusedId = document.activeElement && document.activeElement.classList.contains("tab-main")
    ? document.activeElement.dataset.id
    : null;
  const scroll = strip.scrollLeft;
  // The strip is rebuilt on every change. A tab whose active state changed is drawn in
  // its previous state first and flipped after a reflow, so the pill fades / scales
  // between the two (CSS transitions on opacity and transform only).
  const before = state.shown;
  const els = state.tabs.map(renderTab);
  const flips = [];
  state.tabs.forEach((t, i) => {
    if (before && before.has(t.id) && before.get(t.id) !== !!t.active) {
      els[i].classList.toggle("active", !t.active);
      flips.push([els[i], !!t.active]);
    }
  });
  state.shown = new Map(state.tabs.map((t) => [t.id, !!t.active]));
  strip.replaceChildren(...els);
  strip.scrollLeft = scroll;
  if (flips.length) {
    void strip.offsetWidth;
    for (const [el, on] of flips) el.classList.toggle("active", on);
  }
  const a = activeTab();
  if (a && a.id !== state.lastActive) {
    state.lastActive = a.id;
    revealActive();
  }
  if (focusedId) {
    const again = document.getElementById("tab-" + focusedId);
    if (again) again.focus();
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

// ------------------------------------------------------------------ events from Rust

function onEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.type === "tabs.changed") {
    state.tabs = Array.isArray(ev.tabs) ? ev.tabs : [];
    render();
  } else if (ev.type === "notice") {
    showNotice(String(ev.text ?? ""));
  } else if (ev.type === "chrome.changed") {
    // Room the tab strip leaves at its left end for the window's traffic lights
    // (0 when they are hidden or macOS fullscreen owns them). CSSOM, so CSP-clean.
    const n = Number(ev.lights_inset);
    const px = Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 0), 200) : 0;
    document.documentElement.style.setProperty("--lights-inset", `${px}px`);
  } else if (ev.type === "menu.closed") {
    $("#bookmarks").setAttribute("aria-expanded", "false");
  }
  // "bookmarks.changed": the star follows tabs.changed; the menu is built by Rust.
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
// OS fullscreen of the window (same as F11 / Ctrl+Cmd+F).
$("#fullscreen").addEventListener("click", () => act({ op: "os.fullscreen.toggle" }));

// The bookmarks menu is native (it has to draw over the page): Rust opens it under the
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
