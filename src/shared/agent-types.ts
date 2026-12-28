/** Types shared by the parts of the Ask agent: actions, decisions and remembered approvals. */

import type { ToolName } from "./agent-protocol";
import type { Method, RequestRef, RequestSpec } from "./request";

/**
 * Where the agent may go: the public web, with this computer when `true` (tests only), or one origin and
 * nothing else, whatever it is.
 */
export type Reach = boolean | { readonly only: string };

export type ActionKind = "open_url" | "click" | "type" | "select" | "press_key" | "remember" | "request";

/** What the browser found about the element an action aims at. The page controls all of it. */
export interface ElementFacts {
  readonly role: string;
  readonly name: string;
  readonly tag: string;
  readonly inputType: string | null;
  readonly href: string | null;
  readonly inForm: boolean;
  readonly searchField: boolean;
  /** A password or card field: never read, never filled. */
  readonly secret: boolean;
  readonly expandable: boolean;
  /** No other element of the page has this role and name. */
  readonly unique: boolean;
}

export interface Amount {
  readonly value: number;
  /** ISO 4217 code. */
  readonly currency: string;
}

/** A request the agent wants to send from the page. */
export interface RequestFacts {
  readonly spec: RequestSpec;
  readonly fingerprint: string;
  /** The page was seen sending the same one: `RequestRecorder.hasSent`. */
  readonly wasSeen: boolean;
  /** The references whose value the page was not seen sending there. */
  readonly unseen: readonly { readonly at: string; readonly value: RequestRef }[];
  /** SHA-256 of the values it takes from earlier answers, `""` when it takes none: the model chose what their names stand for. */
  readonly answers: string;
  /** SHA-256 of the values of the page that go in its body, but for those `isToken` lets change. `""`: none does. */
  readonly pageValues: string;
}

/**
 * What tells an element from its lookalikes, those of a later visit included. `"alone"`: its role, its
 * name and its page do, as it is under no heading and in no zone, dialog or row. `"unknown"`: nothing does. Else `key` does, and `text` says it to the user.
 * `look` is what stays the same between two looks at one page, for an approval that is given once: a clock or a
 * countdown changes `key`, and the user would be asked without end. A rule never uses it.
 * With `kind: "unknown"` nothing tells the element either, but the dialog it is in could be read.
 */
export type ElementPlace =
  | "alone"
  | "unknown"
  | { readonly kind: "unknown"; readonly look: string }
  | { readonly kind: "described" | "page"; readonly key: string; readonly look: string; readonly text: string };

/** Everything the policy knows about one action. */
export interface ActionFacts {
  readonly kind: ActionKind;
  readonly pageUrl: string | null;
  /** The address of an `open_url` or a `request`, or the href of the link acted on. */
  readonly targetUrl: string | null;
  readonly element: ElementFacts | null;
  readonly key: string | null;
  /** The text to type, the value to choose or the note to keep. `null` for any other action. */
  readonly input: string | null;
  readonly place: ElementPlace;
  readonly visitedOrigins: readonly string[];
  /** Accounts already read in this conversation: their data is in the model's context. */
  readonly taintedOrigins: readonly string[];
  readonly accounts: readonly string[];
  readonly modelFlaggedSensitive: boolean;
  /** The total shown on the page, `null` when it cannot be read without ambiguity. */
  readonly total: Amount | null;
  /**
   * The text of the page could not be read whole, so nothing says that no money is involved: an
   * "Always" given where none was shown does not apply then, nor does one with a maximum.
   */
  readonly totalUnknown: boolean;
  /** `null` but for a `request`. */
  readonly request: RequestFacts | null;
  /** Tests only: lets the agent reach pages served on this computer. */
  readonly allowLoopback: Reach;
  /** The browser fills a secret field with a test account that it was given: the model only names it. */
  readonly isAccount?: true;
}

export type AskReason =
  | "leaves-account"
  | "composed-url"
  | "purchase"
  | "write"
  | "form-submit"
  | "unknown-control"
  | "unseen-request"
  | "unseen-reference"
  | "memory";

export type Decision =
  | { readonly verdict: "allow" }
  | { readonly verdict: "ask"; readonly reason: AskReason }
  | { readonly verdict: "deny"; readonly reason: "forbidden-target" | "secret-field" };

/** What an "Always" for a request covers. The values are in the fingerprint only. */
export interface RequestRule {
  readonly method: Method;
  /** To show: without the values that may change, and cut when it is long. */
  readonly address: string;
  /** The GraphQL operation, in words. */
  readonly operation: string | null;
  /** The places of the values that may change, as JSON Pointers, and what the user calls them. */
  readonly variable: readonly string[];
  readonly labels: readonly string[];
  /** SHA-256 of each place that took a secret the page was not seen sending there. Another one asks again. */
  readonly unseen: readonly string[];
  /** SHA-256 of all that may not change. */
  readonly fingerprint: string;
}

/** One "Always" the user granted: this action, on this element, at this address. Nothing else is covered. */
export interface ApprovalRule {
  readonly id: string;
  readonly kind: ActionKind;
  readonly reason: AskReason;
  readonly origin: string;
  /** Path, query and fragment: `?post=1` and `?post=2` are different pages. */
  readonly path: string;
  readonly role: string;
  readonly name: string;
  /** The most that may be paid. `null`: no total could be read, and the rule only holds while that is so. */
  readonly maxAmount: Amount | null;
  /** For `leaves-account`: the accounts whose data may leave. Empty for any other reason. */
  readonly accounts: readonly string[];
  /** SHA-256 of what the fields above do not tell, such as the text to type. `null`: they tell all. */
  readonly pin: string | null;
  /** What it covers, for the user. Nothing is decided on it. */
  readonly covers: string;
  /** `null` but for a `request`. Its page is `origin`, and `path` when it takes a value of that page. */
  readonly request: RequestRule | null;
  readonly createdAt: string;
}

/** One tool call of a conversation, as shown to the user. */
export interface Step {
  readonly at: string;
  readonly tool: ToolName;
  readonly site: string | null;
  readonly element: { readonly role: string; readonly name: string; readonly position: string } | null;
  readonly summary: string;
  readonly status: "done" | "refused" | "failed";
}

/** A conversation as kept on disk. The agent's caller updates it as the run goes. */
export interface Conversation {
  readonly id: string;
  title: string;
  readonly createdAt: string;
  visitedOrigins: string[];
  /** Accounts already read: kept so that a resumed conversation stays guarded. */
  taintedOrigins: string[];
  messages: { role: "user" | "assistant"; text: string }[];
  steps: Step[];
  tokens: { input: number; output: number };
}
