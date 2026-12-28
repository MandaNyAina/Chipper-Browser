// chipper://history: shows what the the main process history store holds and edits it.
//
// Every op goes through window.cefQuery (injected only in this page's main frame; the
// browser process accepts it only from a tab it loaded this page in). Each successful reply
// is the state: {entries:[{url,title,visits,last}], total}. A failure carries a message for
// the person, shown in the banner. All text from the history is set with textContent; a link
// gets an href only when its address is http(s).

const SVG = "http://www.w3.org/2000/svg";
const FILTER_DELAY_MS = 150;
const $ = (sel) => document.querySelector(sel);

const els = {
  count: $("#count"),
  banner: $("#banner"),
  bannerText: $("#banner-text"),
  filter: $("#filter"),
  clear: $("#clear"),
  confirm: $("#confirm"),
  cancel: $("#confirm-cancel"),
  ok: $("#confirm-ok"),
  status: $("#status"),
  groups: $("#groups"),
  more: $("#more"),
  empty: $("#empty"),
  emptyTitle: $("#empty-title"),
  emptyText: $("#empty-text"),
};

let state = { entries: [], total: 0 };
let timer = 0;
let seq = 0;

function send(msg) {
  return new Promise((resolve, reject) => {
    if (typeof window.cefQuery !== "function") {
      reject(new Error("This page can only be used from the History button in the toolbar."));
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

function showBanner(text) {
  els.bannerText.textContent = text || "";
  els.banner.hidden = !text;
}

// ------------------------------------------------------------------ dates

function dayStart(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function dayLabel(ms, now) {
  const today = dayStart(now);
  const day = dayStart(ms);
  if (day === today) return "Today";
  const yesterday = dayStart(today - 12 * 3600 * 1000);
  if (day === yesterday) return "Yesterday";
  return new Date(ms).toLocaleDateString(undefined, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function timeLabel(ms) {
  return new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

// ------------------------------------------------------------------ render

function isWeb(url) {
  return /^https?:\/\//i.test(url);
}

/** The address without scheme, `www.` and the root slash (what is shown under the title). */
function shortUrl(url) {
  return url.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
}

function renderRow(e) {
  const li = document.createElement("li");
  li.className = "row group flex min-h-14 items-center gap-3 py-1 pr-2 pl-4 transition-colors hover:bg-base-300/50 focus-within:bg-base-300/50";
  li.dataset.url = e.url;

  const time = document.createElement("span");
  time.className = "time w-18 shrink-0 text-sm text-muted tabular-nums";
  time.textContent = timeLabel(e.last);

  const site = document.createElement("a");
  site.className = "site min-w-0 flex-1 rounded-field py-1";
  if (isWeb(e.url)) site.href = e.url;
  site.title = e.url;
  const title = document.createElement("span");
  title.className = "site-title block truncate group-has-[a:hover]:underline";
  title.dir = "auto";
  title.textContent = e.title || shortUrl(e.url);
  const url = document.createElement("span");
  url.className = "site-url block truncate text-sm text-muted";
  url.dir = "ltr";
  url.textContent = shortUrl(e.url);
  site.append(title, url);

  const del = document.createElement("button");
  del.type = "button";
  del.className =
    "icon-btn d-btn d-btn-ghost d-btn-square d-btn-sm shrink-0 text-muted opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:text-error focus-visible:opacity-100";
  del.setAttribute("aria-label", "Remove " + (e.title || shortUrl(e.url)) + " from history");
  del.title = "Remove from history";
  del.append(icon("trash"));
  del.addEventListener("click", () => remove(e.url, li));

  li.append(time, site, del);
  return li;
}

function render() {
  const filtering = els.filter.value.trim() !== "";
  els.count.textContent = state.total === 1 ? "1 page" : state.total + " pages";
  els.clear.disabled = state.total === 0;
  const now = Date.now();
  const groups = [];
  let current = null;
  for (const e of state.entries) {
    const key = dayStart(e.last);
    if (!current || current.key !== key) {
      current = { key, label: dayLabel(e.last, now), rows: [] };
      groups.push(current);
    }
    current.rows.push(e);
  }
  const nodes = [];
  for (const g of groups) {
    const h = document.createElement("h2");
    h.className = "day mt-8 mb-2 text-sm font-semibold text-muted first:mt-0";
    h.textContent = g.label;
    const ul = document.createElement("ul");
    ul.className = "list divide-y divide-base-300 overflow-hidden rounded-box border border-base-300 bg-base-200";
    ul.append(...g.rows.map(renderRow));
    nodes.push(h, ul);
  }
  els.groups.replaceChildren(...nodes);
  const none = state.entries.length === 0;
  els.empty.hidden = !none;
  if (none) {
    els.emptyTitle.textContent = filtering ? "Nothing found" : "No history yet";
    els.emptyText.textContent = filtering
      ? "No visited page matches your search."
      : "Pages you open will appear here.";
  }
  const cut = !filtering && state.total > state.entries.length;
  els.more.hidden = !cut;
  if (cut) {
    els.more.textContent = "Showing the " + state.entries.length + " most recent of " + state.total + " pages.";
  }
}

// ------------------------------------------------------------------ ops

async function load() {
  const mine = ++seq;
  try {
    const next = await send({ op: "history.list", query: els.filter.value });
    if (mine !== seq) return; // a newer request is on its way
    state = next;
    showBanner("");
    render();
  } catch (e) {
    if (mine !== seq) return;
    state = { entries: [], total: 0 };
    render();
    showBanner(e.message);
  }
}

async function remove(url, row) {
  const next = row.nextElementSibling || row.previousElementSibling;
  try {
    state = await send({ op: "history.delete", url });
    seq++;
    showBanner("");
    render();
    els.status.textContent = "Removed from history.";
    (next && next.isConnected ? next.querySelector(".site") : els.filter).focus();
    if (els.filter.value.trim()) load();
  } catch (e) {
    showBanner(e.message);
  }
}

function openConfirm() {
  els.confirm.hidden = false;
  els.clear.disabled = true;
  els.cancel.focus();
}

function closeConfirm() {
  els.confirm.hidden = true;
  els.clear.disabled = state.total === 0;
}

els.clear.addEventListener("click", openConfirm);
els.cancel.addEventListener("click", () => {
  closeConfirm();
  els.clear.focus();
});
els.ok.addEventListener("click", async () => {
  try {
    state = await send({ op: "history.clear" });
    seq++;
    showBanner("");
    els.filter.value = "";
    render();
    els.status.textContent = "History erased.";
  } catch (e) {
    showBanner(e.message);
  }
  closeConfirm();
  els.filter.focus();
});
els.confirm.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    closeConfirm();
    els.clear.focus();
  }
});

els.filter.addEventListener("input", () => {
  clearTimeout(timer);
  timer = setTimeout(load, FILTER_DELAY_MS);
});

// The history changes while the tab is in the background (other tabs keep recording).
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) load();
});

render();
load();
