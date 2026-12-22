// The page side of the bridge: window.cefQuery is injected only into our own pages, and the main
// process checks the sender of every message. Replies are JSON, or empty.

export function send(message) {
  return new Promise((resolve, reject) => {
    if (typeof window.cefQuery !== "function") {
      reject(new Error("This page can only be used from inside Chipper."));
      return;
    }
    window.cefQuery({
      request: JSON.stringify(message),
      persistent: false,
      onSuccess: (response) => {
        try {
          resolve(response === "" ? null : JSON.parse(response));
        } catch {
          reject(new Error("Unexpected reply."));
        }
      },
      onFailure: (_code, text) => reject(new Error(text || "Something went wrong.")),
    });
  });
}

const SVG = "http://www.w3.org/2000/svg";

export function icon(name) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", "icons.svg#" + name);
  svg.append(use);
  return svg;
}

/** An element with a class and a text. Text is always text, never markup. */
export function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
