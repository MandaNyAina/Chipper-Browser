// The models the provider offers, asked for as soon as the key can be used. They drop down under
// the model field, which still takes an id that is not listed.

import { send } from "./bridge.js";
import { createCombobox } from "./combobox.js";

const $ = (id) => document.getElementById(id);
const TYPING_MS = 500;
/** Shorter than any key: not asked for while the first letters are typed. */
const MIN_KEY = 12;

export function createModelPicker({ credentials, onPick }) {
  const input = $("model");
  const combobox = createCombobox({
    input,
    list: $("models"),
    onPick: (id) => {
      input.value = id;
      say("Save to use this model."); // Also takes back a "not listed" about the one before.
      onPick();
    },
  });
  /** What the list was asked with: the same is not asked twice. */
  let asked = "";
  /** Only the answer to the last question counts. */
  let turn = 0;
  let timer;

  function say(text, isError = false) {
    $("models-status").textContent = text;
    $("models-status").classList.toggle("text-error", isError);
  }

  function clear(text) {
    turn++;
    asked = "";
    $("models-loading").hidden = true;
    say(text);
    combobox.set([]);
  }

  async function ask(force = false) {
    clearTimeout(timer);
    const message = credentials();
    if (message === null) {
      clear("Enter your key to see the models.");
      return;
    }
    const signature = JSON.stringify(message);
    if (!force && signature === asked) return;
    clear("Checking the key and reading the models…");
    asked = signature;
    const mine = turn;
    $("models-loading").hidden = false;
    try {
      const { models } = await send({ op: "settings.models", ...message });
      if (mine !== turn) return;
      combobox.set(models);
      const count = models.length === 1 ? "1 model" : `${models.length} models`;
      // Ollama names a model without a tag as `name:latest`.
      const has = (id) => models.some((one) => one.id === id || one.id === `${id}:latest`);
      const wanted = input.value.trim() || input.placeholder;
      say(has(wanted) ? `${count} available. Open the list, or type to filter.` : `${count} available. “${wanted}” is not listed: choose one.`);
    } catch (error) {
      if (mine !== turn) return;
      asked = ""; // Asked again when the user comes back: the server may be up by then.
      say(`${error.message} You can still type a model id.`, true);
    } finally {
      if (mine === turn) $("models-loading").hidden = true;
    }
  }

  $("refresh-models").addEventListener("click", () => ask(true));

  return {
    ask,
    /** After typing stops. */
    soon() {
      clearTimeout(timer);
      timer = setTimeout(ask, TYPING_MS);
    },
    isKeyLongEnough: (key) => key.length >= MIN_KEY,
  };
}
