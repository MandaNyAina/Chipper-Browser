// chipper://suggest: the list under the address bar (an overlay view of the window).
//
// the main process -> page: window.__suggest.onEvent(event), event.type one of "suggest.render"
// ({items:[{url,title}], selected, query}) and "suggest.select" ({selected}). The page only
// draws what it is given: every string is set with textContent, never parsed as HTML.
// Page -> the main process: a press on a row sends {op:"history.pick", index}: the row's NUMBER, never
// an address; the main process loads the address it holds for that row. The page has no keyboard role:
// the address field keeps the focus and drives the selection (see ui/js/suggest.js).

const SVG = "http://www.w3.org/2000/svg";
const list = document.querySelector("#list");

function send(msg) {
  if (typeof window.cefQuery !== "function") return;
  window.cefQuery({
    request: JSON.stringify(msg),
    persistent: false,
    onSuccess: () => {},
    onFailure: () => {},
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

/** The address without scheme, `www.` and the root slash. */
function shortUrl(url) {
  return String(url).replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
}

/** The words of what was typed, lowercased, without a leading scheme / `www.`. */
function words(query) {
  const parts = String(query).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 4);
  if (parts.length) parts[0] = parts[0].replace(/^[a-z]+:\/\//, "").replace(/^www\./, "");
  return parts.filter(Boolean);
}

/** Appends `text` to `parent`, the parts matching `ws` (case-insensitive) in `.hit` spans. */
function appendMarked(parent, text, ws) {
  const lower = text.toLowerCase();
  // Lowercasing can change a string's length (rare scripts): then nothing is marked.
  const marked = new Array(lower.length === text.length ? text.length : 0).fill(false);
  for (const w of ws) {
    for (let at = lower.indexOf(w); at !== -1 && marked.length; at = lower.indexOf(w, at + w.length)) {
      marked.fill(true, at, at + w.length);
    }
  }
  let i = 0;
  while (i < text.length) {
    let j = i;
    const on = !!marked[i];
    while (j < text.length && !!marked[j] === on) j++;
    if (on) {
      const s = document.createElement("span");
      s.className = "hit font-semibold";
      s.textContent = text.slice(i, j);
      parent.append(s);
    } else {
      parent.append(document.createTextNode(text.slice(i, j)));
    }
    i = j;
  }
}

function row(item, index, ws) {
  const li = document.createElement("li");
  li.className = "row flex h-12 cursor-default items-center gap-3 rounded-field px-3 hover:bg-base-content/10 aria-selected:bg-primary/15";
  li.id = "sug-" + index;
  li.setAttribute("role", "option");
  li.setAttribute("aria-selected", "false");
  li.dataset.index = String(index);

  const text = document.createElement("span");
  text.className = "text min-w-0 flex-1";
  const url = shortUrl(item.url);
  const title = document.createElement("span");
  title.className = "title block truncate text-sm leading-[1.35]";
  title.dir = "auto";
  appendMarked(title, item.title || url, ws);
  const addr = document.createElement("span");
  addr.className = "url block truncate leading-[1.35] text-muted";
  addr.dir = "ltr";
  appendMarked(addr, url, ws);
  text.append(title, addr);
  const glyph = icon("globe");
  glyph.classList.add("size-[18px]", "text-muted");
  li.append(glyph, text);
  return li;
}

function select(selected) {
  for (const li of list.children) {
    li.setAttribute("aria-selected", Number(li.dataset.index) === selected ? "true" : "false");
  }
  if (typeof selected === "number") list.setAttribute("aria-activedescendant", "sug-" + selected);
  else list.removeAttribute("aria-activedescendant");
}

function render(ev) {
  const items = Array.isArray(ev.items) ? ev.items.slice(0, 6) : [];
  const ws = words(ev.query ?? "");
  const wasEmpty = list.children.length === 0;
  list.replaceChildren(...items.map((it, i) => row(it, i, ws)));
  select(typeof ev.selected === "number" ? ev.selected : null);
  if (!items.length) {
    list.classList.remove("in");
  } else if (wasEmpty) {
    // A transition from the hidden state: next frame, so the entrance runs.
    requestAnimationFrame(() => list.classList.add("in"));
    setTimeout(() => list.classList.add("in"), 60); // a window that is not painting
  } else {
    list.classList.add("in");
  }
}

function onEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  if (ev.type === "suggest.render") render(ev);
  else if (ev.type === "suggest.select") select(typeof ev.selected === "number" ? ev.selected : null);
}

// A press (not a click): the field's blur, which closes the list, can arrive between the two.
list.addEventListener("mousedown", (e) => {
  if (e.button !== 0) return;
  e.preventDefault(); // never take the text focus
  const li = e.target instanceof Element ? e.target.closest(".row") : null;
  if (li) send({ op: "history.pick", index: Number(li.dataset.index) });
});

Object.defineProperty(window, "__suggest", {
  value: Object.freeze({ onEvent }),
  writable: false,
  configurable: false,
});
