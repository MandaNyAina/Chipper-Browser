// The window of a passkey on a phone (see src/main/passkeys.ts). It is told what to show and can only
// close itself, which cancels the request.

const byId = (id) => document.getElementById(id);
const SVG = "http://www.w3.org/2000/svg";
/** The white border a reader needs, in squares. */
const BORDER = 4;

/** Draws the code: one bit per square, row by row, the first in the highest bit. */
function draw(size, modules) {
  const bits = Uint8Array.from(atob(modules), (c) => c.charCodeAt(0));
  let squares = "";
  for (let i = 0; i < size * size; i += 1) {
    if (bits[i >> 3] & (0x80 >> (i & 7))) squares += `M${(i % size) + BORDER} ${Math.floor(i / size) + BORDER}h1v1h-1z`;
  }
  const side = size + 2 * BORDER;
  const ground = document.createElementNS(SVG, "rect");
  ground.setAttribute("width", side);
  ground.setAttribute("height", side);
  ground.setAttribute("fill", "#fff"); // In dark mode too: readers expect dark on light.
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", squares);
  path.setAttribute("fill", "#000");
  const code = byId("code");
  code.setAttribute("viewBox", `0 0 ${side} ${side}`);
  code.setAttribute("shape-rendering", "crispEdges");
  code.replaceChildren(ground, path);
}

const TEXTS = {
  scan: "Scan this code with your phone's camera. Bluetooth must be on, on both.",
  connecting: "Connecting to your phone…",
  approve: "Continue on your phone.",
};

function show(view) {
  document.body.dataset.step = view.step;
  if (view.step === "scan") {
    byId("site").textContent = view.site;
    draw(view.size, view.modules);
  }
  byId("code").toggleAttribute("hidden", view.step !== "scan");
  byId("busy").toggleAttribute("hidden", view.step === "scan" || view.step === "failed");
  byId("text").textContent = view.step === "failed" ? view.text : TEXTS[view.step];
  byId("close").textContent = view.step === "failed" ? "Close" : "Cancel";
}

window.__chipper = { show };
byId("close").addEventListener("click", () => window.close());
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") window.close();
});
