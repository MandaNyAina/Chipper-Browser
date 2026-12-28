// A small Markdown renderer for what the agent writes (answers and reports). The text comes from a
// model that read web pages: it only ever becomes text nodes, plus the elements made here.
// Headings, lists, bold, code, tables and http(s) links; anything else stays as it was written.

// Every repeated class excludes the character that opens its own construct, so text made of
// openers cannot make the search quadratic.
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|\[([^[\]\n]{1,500})\]\(([^()[\]\s]{1,2048})\)/g;

function webAddress(url) {
  try {
    const parsed = new URL(url);
    const web = parsed.protocol === "http:" || parsed.protocol === "https:";
    // A name before the host passes for the host.
    return web && parsed.username === "" && parsed.password === "" ? parsed.href : null;
  } catch {
    return null;
  }
}

function element(document, tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * A link without `href`: Chromium makes a download of an Option-click on one that has it, and the
 * request leaves before anyone is asked. Going there from a script always passes the main
 * process's guard, which asks.
 */
function linkTo(document, address, label) {
  const link = element(document, "a", label);
  link.setAttribute("role", "link");
  link.setAttribute("tabindex", "0");
  const open = (event) => {
    event.preventDefault();
    link.ownerDocument.location.assign(address);
  };
  link.addEventListener("click", open);
  link.addEventListener("keydown", (event) => {
    if (event.key === "Enter") open(event);
  });
  return link;
}

function inline(document, parent, text) {
  let from = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, code, bold, label, url] = match;
    const address = url === undefined ? null : webAddress(url);
    if (url !== undefined && address === null) continue; // Stays as written.
    if (match.index > from) parent.append(text.slice(from, match.index));
    from = match.index + whole.length;
    if (code !== undefined) {
      parent.append(element(document, "code", code.slice(1, -1)));
    } else if (bold !== undefined) {
      parent.append(element(document, "strong", bold.slice(2, -2)));
    } else {
      // The address is always readable: the label is the model's, or the page's.
      const written = label === url || label === address;
      parent.append(linkTo(document, address, written ? address : label));
      if (!written) {
        const shown = element(document, "span", address);
        shown.className = "address";
        parent.append(" (", shown, ")");
      }
    }
  }
  if (from < text.length) parent.append(text.slice(from));
}

function cells(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

function row(document, line, tag) {
  const tr = element(document, "tr");
  for (const text of cells(line)) {
    const cell = element(document, tag);
    inline(document, cell, text);
    tr.append(cell);
  }
  return tr;
}

const isRow = (line) => line !== undefined && line.trimStart().startsWith("|");
const isRule = (line) => isRow(line) && cells(line).every((cell) => /^:?-+:?$/.test(cell));
const ITEM = /^\s{0,8}(?:([-*])|\d{1,9}[.)])\s+(\S.*)$/;
const HEADING = /^(#{1,6})\s+(\S.*)$/;

/** The blocks of `text` as a document fragment. */
export function renderMarkdown(document, text) {
  const out = document.createDocumentFragment();
  const lines = String(text).split(/\r?\n/);
  let paragraph = null;
  let list = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const heading = HEADING.exec(line);
    const item = ITEM.exec(line);
    if (line.trim() === "") {
      paragraph = list = null;
    } else if (line.startsWith("```")) {
      paragraph = list = null;
      const code = [];
      for (i++; i < lines.length && !lines[i].startsWith("```"); i++) code.push(lines[i]);
      const pre = element(document, "pre");
      pre.append(element(document, "code", code.join("\n")));
      out.append(pre);
    } else if (heading) {
      paragraph = list = null;
      // The panel has its own h1 and h2.
      const node = element(document, "h" + Math.min(heading[1].length + 2, 6));
      inline(document, node, heading[2]);
      out.append(node);
    } else if (isRow(line) && isRule(lines[i + 1])) {
      paragraph = list = null;
      const table = element(document, "table");
      const head = element(document, "thead");
      head.append(row(document, line, "th"));
      const body = element(document, "tbody");
      for (i += 2; isRow(lines[i]); i++) body.append(row(document, lines[i], "td"));
      i--;
      table.append(head, body);
      const scroll = element(document, "div");
      scroll.className = "table-scroll";
      scroll.append(table);
      out.append(scroll);
    } else if (item) {
      paragraph = null;
      const tag = item[1] ? "ul" : "ol";
      if (list?.tag !== tag) {
        list = { tag, node: element(document, tag) };
        out.append(list.node);
      }
      const li = element(document, "li");
      inline(document, li, item[2]);
      list.node.append(li);
    } else {
      list = null;
      if (paragraph) {
        paragraph.append(element(document, "br"));
      } else {
        paragraph = element(document, "p");
        out.append(paragraph);
      }
      inline(document, paragraph, line);
    }
  }
  return out;
}
