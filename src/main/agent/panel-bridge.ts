/**
 * The bridge ops of the agent panel, of the settings page and of the library page. No Electron here: what needs the
 * window or the Finder comes in {@link PanelDeps}. A reply never holds a key.
 */

import { basename } from "node:path";
import { BridgeError, type Op } from "../../shared/bridge";
import { ConfigError, DEFAULT_MODELS, parseProviderSettings, type ProviderId, type ProviderSecrets } from "../../shared/agent-config";
import { LibraryError } from "../../shared/library";
import type { ModelChoice, ModelSource } from "../../shared/models";
import { UNKNOWN_SOURCE } from "../../shared/agent-policy";
import { toPlaywright } from "../../shared/playwright";
import { type AgentFiles, AgentFilesError } from "../stores/agent-files";
import type { AgentSettingsStore } from "../stores/agent-settings-store";
import { ApprovalError, type ApprovalStore } from "../stores/approval-store";
import type { LibraryStore } from "../stores/library-store";
import { type AgentCoordinator, CoordinatorError } from "./coordinator";
import { libraryEntry, libraryList } from "./library-view";
import { shownName, visible } from "./look";

export type AgentOp = Extract<Op, { op: Exclude<Extract<Op["op"], `agent.${string}` | `library.${string}` | `settings.${string}`>, "agent.toggle"> }>;

export interface PanelDeps {
  readonly coordinator: Pick<
    AgentCoordinator,
    "disconnectExternal" | "setBypass" | "ready" | "state" | "ask" | "answer" | "reply" | "stop" | "resume" | "open" | "test" | "deleteConversation" | "draft" | "cleanUp" | "save" | "run" | "analyze"
  >;
  readonly settings: AgentSettingsStore;
  readonly approvals: ApprovalStore;
  readonly files: AgentFiles;
  readonly library: Pick<LibraryStore, "list" | "get" | "lastRun" | "delete" | "saveExport" | "exportPath">;
  readonly setPanel: (open: boolean) => void;
  /** The settings changed: the panel has to hear whether a task can start. */
  readonly changed: () => void;
  readonly openSettings: () => void;
  readonly openLibrary: () => void;
  /** Asks a provider which models it offers. */
  readonly listModels: (source: ModelSource, secrets: ProviderSecrets) => Promise<readonly ModelChoice[]>;
  /** The MCP server: how to connect to it, and why it cannot run, if so. */
  readonly mcp: {
    readonly command: string;
    problem(): string | null;
    /** Starts or stops it, as the setting now says. */
    apply(): Promise<void>;
  };
  /** Shows a file in the Finder. */
  readonly reveal: (path: string) => void;
}

/** The errors whose message is written for the user and names no path. */
export function isShownError(error: unknown): error is Error {
  return (
    error instanceof CoordinatorError ||
    error instanceof ConfigError ||
    error instanceof ApprovalError ||
    error instanceof AgentFilesError ||
    error instanceof LibraryError
  );
}

/**
 * What the panel shows: the state of the coordinator, and whether a task can start. `loading`: the
 * saved key is not decrypted yet, so not ready does not mean that nothing is set up.
 */
export function panelState(deps: Pick<PanelDeps, "coordinator" | "settings">): unknown {
  return {
    model: deps.settings.view().settings?.model ?? null,
    ready: deps.coordinator.ready(),
    loading: deps.settings.keyPending,
    reason: deps.settings.view().lockedReason,
    state: deps.coordinator.state(),
  };
}

/** How much the agent remembers, never what. `null`: it cannot be read. */
async function memoryState(files: AgentFiles): Promise<{ notes: number; isUnknown: boolean } | null> {
  try {
    const notes = (await files.memory()).split("\n").filter((line) => line.trim() !== "").length;
    return { notes, isUnknown: (await files.memoryOrigins()).taintedOrigins.includes(UNKNOWN_SOURCE) };
  } catch {
    return null;
  }
}

/** What the settings page shows. */
async function settingsState({ settings, approvals, files, mcp }: PanelDeps): Promise<string> {
  const { mcp: isOn, mcpAsk, ...view } = settings.view();
  return JSON.stringify({
    memory: await memoryState(files),
    ...view,
    mcp: { enabled: isOn, asksInProgram: mcpAsk, command: mcp.command, problem: mcp.problem() },
    defaults: DEFAULT_MODELS,
    rulesLockedReason: approvals.lockedReason,
    // Names and addresses of a rule were chosen by a page.
    rules: approvals.list().map((rule) => ({
      id: rule.id,
      kind: rule.kind,
      reason: rule.reason,
      role: visible(rule.role),
      name: visible(rule.name),
      address: visible(`${rule.origin}${rule.path}`),
      maxAmount: rule.maxAmount,
      covers: visible(rule.covers),
      request:
        rule.request === null
          ? null
          : {
              method: rule.request.method,
              address: visible(rule.request.address),
              operation: rule.request.operation === null ? null : visible(rule.request.operation),
              labels: rule.request.labels.map(shownName),
            },
      createdAt: rule.createdAt,
    })),
  });
}

/** The typed keys this provider uses, or `null` when none was typed. */
function usedSecrets(provider: ProviderId, typed: ProviderSecrets | null): ProviderSecrets | null {
  if (typed === null || provider === "ollama") {
    return null;
  }
  const { apiKey = "", accessKeyId = "", secretAccessKey = "" } = typed;
  if (provider !== "bedrock") {
    return apiKey.trim() === "" ? null : { apiKey };
  }
  const given = [accessKeyId, secretAccessKey].filter((key) => key.trim() !== "").length;
  if (given === 1) {
    // The two replace the saved pair together: one alone would drop the other.
    throw new ConfigError("Enter both AWS keys, or leave both empty to keep the saved ones.");
  }
  return given === 0 ? null : { accessKeyId, secretAccessKey };
}

async function save(deps: PanelDeps, op: Extract<Op, { op: "settings.save" }>): Promise<string> {
  const settings = parseProviderSettings({ provider: op.provider, model: op.model, region: op.region, baseUrl: op.baseUrl });
  const secrets = usedSecrets(settings.provider, op.secrets);
  await deps.settings.unlock();
  const view = deps.settings.view();
  if (view.lockedReason !== null) {
    throw new ConfigError(view.lockedReason);
  }
  // Saved for this provider, and readable: otherwise nothing could run, and saving would drop the
  // key of the provider left.
  if (secrets === null && settings.provider !== "ollama" && !(view.hasSecret && view.settings?.provider === settings.provider)) {
    throw new ConfigError(settings.provider === "bedrock" ? "Enter both AWS keys." : "Enter the API key.");
  }
  await deps.settings.saveProvider(settings, secrets);
  deps.changed();
  return settingsState(deps);
}

/**
 * The models of the provider shown on the settings page, with the typed key, or else the saved
 * one when it is that provider's: a saved key never goes to another.
 */
async function models(deps: PanelDeps, op: Extract<Op, { op: "settings.models" }>): Promise<string> {
  // A model is not needed to list them: the default stands in while the rest is checked.
  const { provider, region, baseUrl } = parseProviderSettings({ provider: op.provider, region: op.region, baseUrl: op.baseUrl });
  let secrets = usedSecrets(provider, op.secrets);
  if (secrets === null && provider !== "ollama") {
    await deps.settings.unlock();
    const saved = deps.settings.credentials();
    secrets = saved?.settings.provider === provider ? saved.secrets : null;
    if (secrets === null) {
      throw new ConfigError(provider === "bedrock" ? "Enter both AWS keys." : "Enter the API key.");
    }
  }
  return JSON.stringify({ models: await deps.listModels({ provider, region, baseUrl }, secrets ?? {}) });
}

/** The saved provider with its key, for the panel: it never sees either. */
async function savedProvider(deps: PanelDeps) {
  await deps.settings.unlock();
  const saved = deps.settings.credentials();
  if (saved === null) {
    throw new ConfigError("Set up a provider in the agent settings first.");
  }
  return saved;
}

async function setModel(deps: PanelDeps, model: string): Promise<string> {
  if (deps.coordinator.state().running) {
    throw new ConfigError("Stop the task before changing the model.");
  }
  const { settings } = await savedProvider(deps);
  await deps.settings.saveProvider(parseProviderSettings({ ...settings, model }), null);
  deps.changed();
  return "";
}

async function report(files: AgentFiles, name: string): Promise<{ path: string; text: string }> {
  const path = files.reportPath(name);
  const text = path === null ? null : await files.report(name).catch(() => null);
  if (path === null || text === null) {
    throw new BridgeError("This report cannot be read.");
  }
  return { path, text };
}

async function exportTest({ library }: PanelDeps, id: string): Promise<{ name: string; path: string; variables: readonly string[] }> {
  const entry = await library.get(id);
  if (entry === null) {
    throw new LibraryError("This entry no longer exists.");
  }
  const { fileName, code, variables } = toPlaywright(entry);
  const path = await library.saveExport(fileName, code);
  return { name: basename(path), path, variables };
}

/** Runs one op and returns the reply, `""` or JSON. */
export async function runAgentOp(op: AgentOp, deps: PanelDeps): Promise<string> {
  const { coordinator } = deps;
  switch (op.op) {
    case "agent.state":
      await deps.settings.unlock();
      return JSON.stringify(panelState(deps));
    case "agent.ask":
      await coordinator.ask(op.text, op.conversationId);
      return "";
    case "agent.answer":
      await coordinator.answer(op.requestId, op.choice, op.maxAmount, op.variable);
      return "";
    case "agent.reply":
      coordinator.reply(op.requestId, op.text);
      return "";
    case "agent.stop":
      coordinator.stop();
      return "";
    case "agent.bypass":
      coordinator.setBypass(op.enabled);
      return "{}";
    case "agent.resume":
      coordinator.resume();
      return "";
    case "agent.disconnect":
      coordinator.disconnectExternal();
      return "";
    case "agent.close":
      deps.setPanel(false);
      return "";
    case "agent.conversations":
      return JSON.stringify(await deps.files.list());
    case "agent.open":
      await coordinator.open(op.id);
      return "";
    case "agent.delete":
      await coordinator.deleteConversation(op.id);
      return JSON.stringify(await deps.files.list());
    case "agent.report":
      return JSON.stringify({ name: op.name, text: (await report(deps.files, op.name)).text });
    case "agent.reveal_report":
      deps.reveal((await report(deps.files, op.name)).path);
      return "";
    case "library.draft":
      return JSON.stringify(coordinator.draft(op.id, op.choices));
    case "library.cleanup":
      return JSON.stringify(await coordinator.cleanUp(op.id, op.choices));
    case "library.save":
      await coordinator.save(op.id, op.choices, { name: op.name, kind: op.kind, description: op.description });
      return "";
    case "library.open":
      deps.openLibrary();
      return "";
    case "library.analyze":
      await coordinator.analyze(op.runId);
      return "";
    case "library.list":
      return JSON.stringify(await libraryList(deps.library));
    case "library.get":
      return JSON.stringify(await libraryEntry(deps.library, op.id));
    case "library.run": {
      // Opened first: what the run asks, and a refusal to start, are about what the panel shows.
      deps.setPanel(true);
      const { status } = await coordinator.run(op.id, op.values);
      return JSON.stringify({ status });
    }
    case "library.export":
      return JSON.stringify(await exportTest(deps, op.id));
    case "library.reveal_export": {
      const path = deps.library.exportPath(op.name);
      if (path === null) {
        throw new BridgeError("This is not an exported test.");
      }
      deps.reveal(path);
      return "";
    }
    case "library.delete":
      await deps.library.delete(op.id);
      return JSON.stringify(await libraryList(deps.library));
    case "settings.open":
      deps.openSettings();
      return "";
    case "settings.get":
      await deps.settings.unlock();
      return settingsState(deps);
    case "settings.save":
      return save(deps, op);
    case "agent.models": {
      const { settings, secrets } = await savedProvider(deps);
      return JSON.stringify({ models: await deps.listModels(settings, secrets) });
    }
    case "agent.set_model":
      return setModel(deps, op.model);
    case "settings.models":
      return models(deps, op);
    case "settings.test":
      return JSON.stringify({ failure: await coordinator.test() });
    case "settings.accounts":
      await deps.settings.setAccounts(op.hosts);
      return settingsState(deps);
    case "settings.revoke":
      await deps.approvals.remove(op.id);
      return settingsState(deps);
    case "settings.mcp":
      await deps.settings.setMcp(op.enabled);
      await deps.mcp.apply();
      return settingsState(deps);
    case "settings.mcp_ask":
      await deps.settings.setMcpAsk(op.enabled);
      return settingsState(deps);
    case "settings.clear_memory":
      await deps.files.clearMemory();
      return settingsState(deps);
  }
}
