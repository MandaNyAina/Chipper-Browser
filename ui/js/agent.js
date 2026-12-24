// chipper://agent: the side panel. It shows the state the main process pushes
// (window.__chipper.onEvent, "agent.state") and sends the user's answers. Everything that comes
// from a model or a page is set as text; only markdown.js turns some of it into elements.

import { arm } from "./arm.js";
import { icon, node, send } from "./bridge.js";
import { analysisOf } from "./library-format.js";
import { renderMarkdown } from "./markdown.js";
import { REASONS } from "./reasons.js";
import { createReplayView } from "./replay.js";
import { requestParts } from "./request-card.js";
import { createSaveView } from "./save.js";

const $ = (id) => document.getElementById(id);
const REPORT_NAME = /\((\d{4}-\d{2}-\d{2}-[a-z0-9-]{1,65}\.md)\)$/;
/** No agent chose anything during a replay. */
const REPLAY_REASONS = { ...REASONS, "composed-url": "This address may send a value of this run to the site" };

let payload = null;
let view = "chat";
/** The conversation left with "New conversation": it stays off the screen. */
let dismissed = null;
/** The replay shown last, and the one the user went back from. */
let replayId = null;
let leftReplay = null;
let shownLog = "";
let stepsOpen = true;
let analysisOpen = false;
let cardKey = "";
let reportName = "";

const current = () => {
  const conversation = payload?.state.conversation ?? null;
  return conversation !== null && conversation.id === dismissed ? null : conversation;
};

function showError(text) {
  $("error-text").textContent = text || "";
  $("error").hidden = !text;
}

/** Sends, and shows why it was refused. */
async function act(message) {
  try {
    const reply = await send(message);
    showError(payload?.state.error);
    return reply ?? true;
  } catch (error) {
    showError(error.message);
    return null;
  }
}

/** Where the panel goes back to: the replay while there is one, else the conversation. */
const base = () => (payload?.state.replay && payload.state.replay.runId !== leftReplay ? "replay" : "chat");

/** The conversation, even when a replay was shown over it. */
function showChat() {
  leftReplay = payload?.state.replay?.runId ?? null;
  show("chat");
}

// ------------------------------------------------------------------ views

function showSetup() {
  $("setup").hidden = payload === null || payload.ready || payload.loading || view !== "chat";
}

/** A conversation can be opened once no task runs. */
function enableRows() {
  const running = payload?.state.running === true;
  for (const open of document.querySelectorAll("#conversations .open")) open.disabled = running || open.dataset.readable !== "true";
}

function showComposer() {
  const running = payload?.state.running === true;
  // The save screen has a form of its own. A task that runs closes it, so Stop is never missing.
  $("composer").hidden = view === "save" || (view === "replay" && !running);
  // A replay takes no request: only Stop is left.
  $("prompt").hidden = running && Boolean(payload.state.replay);
}

function show(next) {
  view = next;
  $("list").hidden = view !== "list";
  $("report").hidden = view !== "report";
  $("chat").hidden = view !== "chat";
  $("save").hidden = view !== "save";
  $("replay").hidden = view !== "replay";
  // A card never shows over something else than what it is about.
  $("cards").hidden = view !== "chat" && view !== "replay";
  showComposer();
  showSetup();
  $("list-btn").setAttribute("aria-expanded", String(view === "list"));
}

async function openList() {
  const conversations = await act({ op: "agent.conversations" });
  if (conversations === null) return;
  fillList(conversations);
  show("list");
}

function fillList(conversations) {
  $("no-conversations").hidden = conversations.length > 0;
  $("conversations").replaceChildren(
    ...conversations.map((conversation) => {
      const item = node("li");
      const open = node("button", "open");
      open.type = "button";
      open.dataset.readable = String(conversation.readable);
      open.append(node("span", "", conversation.title));
      const date = conversation.createdAt ? new Date(conversation.createdAt).toLocaleString() : "Cannot be read";
      open.append(node("small", "", date));
      open.addEventListener("click", async () => {
        dismissed = null;
        if ((await act({ op: "agent.open", id: conversation.id })) !== null) showChat();
      });
      const remove = node("button", "icon-btn");
      remove.type = "button";
      remove.setAttribute("aria-label", "Delete " + conversation.title);
      remove.title = "Delete";
      remove.append(icon("trash"));
      remove.addEventListener("click", () => {
        // Asked twice: there is no way back.
        const sure = node("button", "btn-danger", "Delete");
        sure.type = "button";
        sure.addEventListener("click", async () => {
          const left = await act({ op: "agent.delete", id: conversation.id });
          if (left !== null) fillList(left);
        });
        remove.replaceWith(sure);
        sure.focus();
      });
      item.append(open, remove);
      return item;
    }),
  );
  enableRows();
}

async function openReport(name) {
  const report = await act({ op: "agent.report", name });
  if (report === null) return;
  reportName = report.name;
  $("report-h").textContent = report.name;
  $("report-body").replaceChildren(renderMarkdown(document, report.text));
  show("report");
  $("scroll").scrollTop = 0;
}

// ------------------------------------------------------------------ conversation

function stepItem(step) {
  const item = node("li", "step");
  const line = node("p");
  if (step.status !== "done") line.append(node("span", "tag " + step.status, step.status === "refused" ? "Refused" : "Failed"));
  line.append(step.summary);
  item.append(line);
  const where = [step.element ? `“${step.element.name}” ${step.element.role}` : "", step.site ?? ""].filter(Boolean).join(" · ");
  if (where) item.append(node("p", "muted", where));
  const report = step.tool === "save_report" && step.status === "done" ? REPORT_NAME.exec(step.summary) : null;
  if (report) {
    const open = node("button", "btn-quiet", "Open report");
    open.type = "button";
    open.addEventListener("click", () => openReport(report[1]));
    item.append(open);
  }
  return item;
}

function stepsBlock(steps) {
  const details = node("details", "steps");
  details.open = stepsOpen;
  details.addEventListener("toggle", () => {
    stepsOpen = details.open;
  });
  details.append(node("summary", "", steps.length === 1 ? "1 step" : `${steps.length} steps`));
  const list = node("ol");
  list.append(...steps.map(stepItem));
  details.append(list);
  return details;
}

/** In short: what was read may be long, and the user has seen it. */
function analysisBlock({ name, texts }) {
  const details = node("details");
  details.open = analysisOpen;
  details.addEventListener("toggle", () => {
    analysisOpen = details.open;
  });
  details.append(node("summary", "", "What was read"), node("div", "analysis-text", texts));
  return [node("p", "", `Analyze what “${name}” read`), details];
}

function renderLog(conversation) {
  const messages = conversation?.messages ?? [];
  const steps = conversation?.steps ?? [];
  const signature = JSON.stringify([conversation?.id, messages, steps]);
  if (signature === shownLog) return;
  shownLog = signature;
  const items = messages.map((message) => {
    const block = node("div", "message " + message.role);
    if (message.role === "user") {
      const analysis = analysisOf(message.text);
      block.append(...(analysis === null ? [message.text] : analysisBlock(analysis)));
    } else {
      block.classList.add("markdown");
      block.append(renderMarkdown(document, message.text));
    }
    return block;
  });
  // Steps carry no place among the messages: they go after the last request.
  if (steps.length > 0) items.splice(messages.findLastIndex((m) => m.role === "user") + 1, 0, stepsBlock(steps));
  $("log").replaceChildren(...items);
  $("empty").hidden = items.length > 0;
}

// ------------------------------------------------------------------ saving

const saveView = createSaveView({
  close: (note) => {
    show("chat");
    if (note) $("save-note").textContent = note;
    $("save-action").focus();
  },
});

/** Offered once the task ran to its end. */
function renderSaveRow(ended) {
  const row = $("save-row");
  row.hidden = ended === null;
  if (row.dataset.id !== (ended?.id ?? "")) {
    row.dataset.id = ended?.id ?? "";
    $("save-note").textContent = ended?.blocked ? "This task cannot be saved as an action or a test. " + ended.blocked : "Run this again later, without AI.";
  }
  $("save-buttons").hidden = Boolean(ended?.blocked);
  if (view === "save" && ended?.id !== saveView.id()) show("chat");
}

async function openSave(kind) {
  const { ended } = payload.state;
  try {
    await saveView.open(ended, kind, payload.ready);
  } catch (error) {
    showError(error.message);
    return;
  }
  if (payload.state.ended?.id !== saveView.id()) return; // Another task took its place meanwhile.
  show("save");
  $("scroll").scrollTop = 0;
  $("save-h").focus();
}

// ------------------------------------------------------------------ cards

function button(className, text) {
  const made = node("button", className, text);
  made.type = "button";
  return made;
}

/** "€42.50": as many decimals as the currency has. */
const money = ({ value, currency }) => new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "code" }).format(value);

function approvalCard(approval, isReplay) {
  const card = node("section", "card");
  card.setAttribute("aria-labelledby", "card-title");
  const title = node("p", "title", (isReplay ? REPLAY_REASONS : REASONS)[approval.reason] ?? "Approval needed");
  title.id = "card-title";
  card.append(title, node("p", "quoted", approval.action));
  if (approval.label) card.append(node("p", "quoted", approval.label));
  if (approval.site) card.append(node("p", "muted", approval.site));
  const ticks = [];
  if (approval.request !== null) card.append(...requestParts(approval.request, approval.canRemember ? ticks : null));
  card.append(...approval.context.map((line) => node("p", "quoted", line)));
  const { total } = approval;
  if (total !== null) card.append(node("p", "title", "Total on the page: " + money(total)));

  let value = null;
  if (approval.needsMaximum && approval.canRemember) {
    const row = node("div", "amount");
    const label = node("label", "", "Maximum for “Always”");
    value = node("input", "field value");
    value.id = "max-value";
    value.inputMode = "decimal";
    value.value = String(total.value);
    label.htmlFor = value.id;
    row.append(label, value, node("span", "", total.currency));
    card.append(row);
  }

  const problem = node("p", "problem");
  problem.setAttribute("role", "alert");
  problem.hidden = true;
  const actions = node("div", "actions");
  const no = button("btn-quiet", "No");
  const always = approval.canRemember ? button("btn-quiet", "Always") : null;
  const yes = button("btn", "Yes");
  const buttons = [no, always, yes].filter(Boolean);
  actions.append(...buttons);

  const answer = async (choice) => {
    let maxAmount = null;
    if (choice === "always" && value !== null) {
      const amount = Number(value.value.trim().replace(",", "."));
      if (!(amount > 0)) {
        problem.textContent = "Enter a maximum amount.";
        problem.hidden = false;
        return;
      }
      maxAmount = { value: amount, currency: total.currency };
    }
    const variable = choice === "always" ? ticks.filter(({ box }) => box.checked).map(({ at }) => at) : [];
    if (variable.length > 50) {
      problem.textContent = "At most 50 fields may change.";
      problem.hidden = false;
      return;
    }
    for (const one of buttons) one.disabled = true;
    try {
      await send({ op: "agent.answer", requestId: approval.id, choice, maxAmount, variable });
    } catch (error) {
      problem.textContent = error.message;
      problem.hidden = false;
      for (const one of buttons) one.disabled = false;
    }
  };
  yes.addEventListener("click", () => answer("once"));
  no.addEventListener("click", () => answer("no"));
  always?.addEventListener("click", () => answer("always"));
  arm(buttons);

  card.append(actions, problem);
  // Told by the main process, which makes the rule. Some of it comes from the page: one line each, text only.
  if (always) card.append(...approval.covers.map((line) => node("p", "hint quoted", line)));
  return card;
}

function questionCard(question) {
  const isExternal = question.isExternal === true;
  const card = node("form", "card");
  const label = node("label", "visually-hidden", "Your answer");
  label.htmlFor = "answer";
  const field = node("textarea", "field");
  field.id = "answer";
  field.rows = 2;
  field.maxLength = 8000;
  const actions = node("div", "actions");
  const reply = node("button", "btn", "Reply");
  reply.type = "submit";
  actions.append(reply);
  card.append(
    node("p", "title", isExternal ? "A program connected over MCP asks" : "The agent asks"),
    node("p", "quoted", question.text),
    node("p", "warning", "Don't type passwords here."),
    label,
    field,
    node("p", "hint", isExternal ? "Your answer is sent to that program. To sign in, do it in its tab, then reply." : "Your answer is sent to the model. To sign in, do it in the agent's tab, then reply."),
    actions,
  );
  card.addEventListener("submit", (event) => {
    event.preventDefault();
    act({ op: "agent.reply", requestId: question.id, text: field.value });
  });
  field.addEventListener("keydown", submitOnEnter(card));
  return card;
}

/** While a program is connected over MCP: that it is, what it did last, and how to end it. */
function renderExternal({ external }) {
  $("external").hidden = !external;
  if (!external) return;
  $("external-text").textContent = "A program connected over MCP has a tab of its own.";
  $("external-last").textContent = external.last ?? "";
}

function renderCards(state) {
  const key = state.approval ? "a" + state.approval.id : state.question ? "q" + state.question.id : "";
  // Rebuilt only for a new request: what the user is typing stays.
  if (key === cardKey) return;
  cardKey = key;
  const card = state.approval ? approvalCard(state.approval, state.replay !== null) : state.question ? questionCard(state.question) : null;
  $("cards").replaceChildren(...(card ? [card] : []));
  if (!card) return;
  // From its first line: a long one before it may have left the end in view, where the buttons are.
  $("dock").scrollTop = 0;
  // It waits for the user: where it shows comes to the front.
  show(state.replay !== null ? "replay" : "chat");
  $("status").textContent = state.approval ? `${state.replay ? "The saved action" : "The agent"} needs your approval.` : "The agent has a question.";
}

// ------------------------------------------------------------------ replay

const replayView = createReplayView();

/** A replay that starts takes the screen, and leaves it to the task that takes its place. */
function renderReplay({ state, ready }) {
  const { replay } = state;
  const id = replay?.runId ?? null;
  if (id !== replayId) {
    replayId = id;
    if (id !== null) {
      show("replay");
      $("scroll").scrollTop = 0;
      $("replay-h").focus();
    } else if (view === "replay") {
      show("chat");
    }
  }
  if (replay) replayView.render(replay, state, ready);
}

// ------------------------------------------------------------------ state

function render() {
  const { state, ready, reason, loading } = payload;
  const conversation = current();
  renderReplay(payload);
  showComposer();
  showSetup();
  enableRows();
  $("setup-text").textContent = reason ?? "No provider configured. Choose a model provider and give its key to use the agent.";
  const scroll = $("scroll");
  const atEnd = view === "chat" && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 40;
  renderLog(conversation);
  renderSaveRow(conversation === null ? null : state.ended);
  if (atEnd) scroll.scrollTop = scroll.scrollHeight;
  saveView.setReady(ready);
  renderExternal(state);
  renderCards(state);
  $("paused").hidden = !state.paused;
  $("paused-text").textContent = state.replay ? "Paused: you used the tab of this run." : "Paused: you used the agent's tab.";
  showError(state.error);
  $("stop").hidden = !state.running;
  $("send").hidden = state.running;
  $("send").disabled = !ready;
  $("new-btn").disabled = state.running;
  const tokens = conversation?.tokens;
  const used = tokens && tokens.input + tokens.output > 0 ? `${tokens.input.toLocaleString()} tokens in, ${tokens.output.toLocaleString()} out` : "";
  const working = state.running && !state.paused && !state.approval && !state.question ? "Working…" : "";
  $("meta").textContent = [loading ? "Reading the saved key…" : working, used].filter(Boolean).join(" · ");
}

function onEvent(event) {
  if (event?.type !== "agent.state") return;
  const wasRunning = payload?.state.running === true;
  payload = event;
  // A replay says how it ended itself.
  if (wasRunning && !event.state.running && !event.state.replay && !event.state.external) {
    // The reason is announced by the error itself.
    $("status").textContent = event.state.error === null ? "The agent is done." : "The agent stopped before the end.";
  }
  render();
}

Object.defineProperty(window, "__chipper", { value: Object.freeze({ onEvent }), writable: false, configurable: false });

function submitOnEnter(form) {
  return (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
}

$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const text = $("prompt").value;
  if (text.trim() === "" || payload?.state.running || !payload?.ready) return;
  showChat();
  $("prompt").value = "";
  if ((await act({ op: "agent.ask", text, conversationId: current()?.id ?? null })) === null) $("prompt").value = text;
});
$("prompt").addEventListener("keydown", submitOnEnter($("form")));
$("stop").addEventListener("click", () => act({ op: "agent.stop" }));
$("disconnect").addEventListener("click", () => act({ op: "agent.disconnect" }));
$("resume").addEventListener("click", () => act({ op: "agent.resume" }));
$("close-btn").addEventListener("click", () => act({ op: "agent.close" }));
$("settings-btn").addEventListener("click", () => act({ op: "settings.open" }));
$("setup-btn").addEventListener("click", () => act({ op: "settings.open" }));
$("list-btn").addEventListener("click", () => (view === "list" ? show(base()) : openList()));
$("new-btn").addEventListener("click", () => {
  dismissed = payload?.state.conversation?.id ?? null;
  showChat();
  if (payload) render();
  showError("");
  $("prompt").focus();
});
$("save-action").addEventListener("click", () => openSave("action"));
$("save-test").addEventListener("click", () => openSave("test"));
$("report-back").addEventListener("click", () => show("chat"));
$("library-btn").addEventListener("click", () => act({ op: "library.open" }));
$("replay-back").addEventListener("click", () => {
  showChat();
  $("prompt").focus();
});
$("replay-analyze").addEventListener("click", async () => {
  // Once: the first one takes the screen.
  $("replay-analyze").disabled = true;
  await act({ op: "library.analyze", runId: replayId });
  $("replay-analyze").disabled = false;
});
$("report-reveal").addEventListener("click", () => act({ op: "agent.reveal_report", name: reportName }));

async function load() {
  const state = await act({ op: "agent.state" });
  if (state !== null) onEvent({ type: "agent.state", ...state });
}

// The settings may have changed in their tab: asked again when the user comes back to the panel.
window.addEventListener("focus", load);
load();
