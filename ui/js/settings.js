// chipper://settings: the agent's provider, accounts and granted approvals. No key ever comes
// back from the main process: the fields only send what is typed, and are emptied once saved.

import { node, send } from "./bridge.js";
import { REASONS } from "./reasons.js";

const $ = (id) => document.getElementById(id);
const FIELDS = ["provider", "model", "region", "baseUrl"];
const SECRETS = ["apiKey", "accessKeyId", "secretAccessKey"];
const KINDS = { click: "Click", press_key: "Press a key on", open_url: "Open", type: "Type in", select: "Choose in" };

/** A rule, in a few words. A name chosen by a page is between quotes. */
function titleOf(rule) {
  if (rule.kind === "remember") return "Save a note";
  if (rule.request !== null) return `Send ${rule.request.method} ${rule.request.address}`;
  if (rule.kind === "open_url") return "Open this address";
  return `${KINDS[rule.kind] ?? rule.kind} “${rule.name || "(no name)"}” ${rule.role}`;
}

let state = null;
/** Typed and not saved: a reload must not erase it. */
let dirty = false;
let accountsDirty = false;

function banner(text) {
  $("banner-text").textContent = text || "";
  $("banner").hidden = !text;
}

function status(id, text, isError = false) {
  $(id).textContent = text;
  $(id).classList.toggle("error", isError);
}

/** Shows the fields of the chosen provider, and whether its key is saved. */
function showProvider() {
  const provider = $("provider").value;
  for (const block of document.querySelectorAll("[data-for]")) {
    block.hidden = !block.dataset.for.split(" ").includes(provider);
  }
  $("model").placeholder = state?.defaults[provider] ?? "";
  const saved = state?.hasSecret === true && state.settings?.provider === provider;
  $("saved-key").hidden = !saved;
  for (const name of SECRETS) $(name).placeholder = saved ? "Leave empty to keep the saved key" : "";
  $("test").disabled = state === null || state.lockedReason !== null || state.settings === null || dirty;
}

function renderRules() {
  $("no-rules").hidden = state.rules.length > 0 || state.rulesLockedReason !== null;
  if (state.rulesLockedReason !== null) status("rules-status", state.rulesLockedReason, true);
  $("rules").replaceChildren(
    ...state.rules.map((rule) => {
      const item = node("li");
      const text = node("div");
      const what = titleOf(rule);
      text.append(node("p", "", what));
      text.append(node("p", "muted", `Asked: ${REASONS[rule.reason] ?? rule.reason}`));
      if (rule.request === null) {
        if (rule.address) text.append(node("p", "muted", rule.address));
      } else {
        const { operation, labels } = rule.request;
        if (operation !== null) text.append(node("p", "muted", "Runs " + operation));
        text.append(node("p", "muted", labels.length === 0 ? "Nothing in it may change." : "May change: " + labels.map((label) => `“${label}”`).join(", ")));
      }
      if (rule.covers) text.append(node("p", "muted", rule.covers));
      const day = new Date(rule.createdAt);
      if (!Number.isNaN(day.getTime())) text.append(node("p", "muted", "Allowed on " + day.toLocaleString("en")));
      if (rule.maxAmount) text.append(node("p", "muted", `Up to ${rule.maxAmount.value.toLocaleString("en")} ${rule.maxAmount.currency}`));
      const revoke = node("button", "btn-quiet", "Revoke");
      revoke.type = "button";
      revoke.setAttribute("aria-label", "Revoke: " + what);
      revoke.addEventListener("click", async () => {
        try {
          apply(await send({ op: "settings.revoke", id: rule.id }));
          status("rules-status", "Revoked. The agent will ask again.");
          $("rules-h").focus();
        } catch (error) {
          status("rules-status", error.message, true);
        }
      });
      item.append(text, revoke);
      return item;
    }),
  );
}

function apply(next) {
  state = next;
  const locked = state.lockedReason !== null;
  banner(
    state.lockedReason ?? (state.secretUnreadable ? "The saved key cannot be read on this Mac. Enter it again." : ""),
  );
  if (!dirty) {
    const settings = state.settings;
    $("provider").value = settings?.provider ?? "anthropic";
    $("model").value = settings?.model ?? "";
    $("region").value = settings?.region ?? "";
    $("baseUrl").value = settings?.baseUrl ?? "";
  }
  if (!accountsDirty) $("accounts").value = state.accounts.join("\n");
  for (const id of [...FIELDS, ...SECRETS, "save", "accounts", "save-accounts"]) $(id).disabled = locked;
  showProvider();
  renderRules();
}

async function load() {
  try {
    apply(await send({ op: "settings.get" }));
  } catch (error) {
    banner(error.message);
  }
}

$("provider-form").addEventListener("input", (event) => {
  dirty = true;
  if (event.target.id === "provider") {
    // A model, a region or a key typed for one provider means nothing for another.
    const same = $("provider").value === state?.settings?.provider;
    $("model").value = same ? state.settings.model : "";
    for (const name of SECRETS) $(name).value = "";
  }
  status("provider-status", "Not saved yet.");
  showProvider();
});

$("provider-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const message = { op: "settings.save" };
  for (const name of [...FIELDS, ...SECRETS]) message[name] = $(name).value.trim();
  try {
    const next = await send(message);
    for (const name of SECRETS) $(name).value = "";
    dirty = false;
    apply(next);
    status("provider-status", "Saved.");
  } catch (error) {
    status("provider-status", error.message, true);
  }
});

$("test").addEventListener("click", async () => {
  $("test").disabled = true;
  status("provider-status", "Testing…");
  try {
    const { failure } = await send({ op: "settings.test" });
    status("provider-status", failure ?? "The provider answered. The agent is ready.", failure !== null);
  } catch (error) {
    status("provider-status", error.message, true);
  }
  showProvider();
});

$("accounts").addEventListener("input", () => {
  accountsDirty = true;
  status("accounts-status", "Not saved yet.");
});

$("accounts-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const hosts = $("accounts").value.split("\n").filter((line) => line.trim() !== "");
    const next = await send({ op: "settings.accounts", hosts });
    accountsDirty = false;
    apply(next);
    status("accounts-status", "Saved.");
  } catch (error) {
    status("accounts-status", error.message, true);
  }
});

$("rules-h").tabIndex = -1;

// "Always" answers given meanwhile show up when the user comes back to this tab.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) load();
});

load();
