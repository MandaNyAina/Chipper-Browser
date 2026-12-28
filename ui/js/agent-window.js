// The band above the page of Chipper Agent Browser: where the agent is, what it did last, and Stop.
// The rest of this page is empty and lies over the preview, so that the user's clicks stay here.

const set = (id, text) => {
  const element = document.getElementById(id);
  element.textContent = text;
  element.title = text;
};

window.__chipper = {
  onEvent({ address, size, last }) {
    set("address", address);
    set("size", size);
    set("last", last === "" ? "Waiting for the agent" : `Last action: ${last}`);
  },
};

const stop = document.getElementById("stop");
stop.addEventListener("click", () => {
  stop.disabled = true;
  stop.textContent = "Stopping…";
  window.cefQuery({ request: '{"op":"stop"}', onSuccess() {}, onFailure() {} });
});
