/**
 * Gives our own `chipper://` pages their bridge to the main process, as `window.cefQuery`
 * (the same shape the pages already use). Runs in the sandbox, so it imports nothing but
 * Electron.
 *
 * The bridge is exposed only when the page is a `chipper:` page, so a tab that later navigates
 * to a website never sees it; the main process checks the sender again on every message.
 *
 * On Google's sign-in pages, also makes `navigator.userAgent` say what the requests say there (see
 * `shared/user-agent`). Electron's own way, `setUserAgent`, stops a page that is loading.
 */

import { contextBridge, ipcRenderer } from "electron";

interface Query {
  readonly request: string;
  readonly onSuccess: (response: string) => void;
  readonly onFailure: (code: number, message: string) => void;
}

/** Longest message sent (the main process enforces 64 KiB; a UTF-16 length over it is over in bytes too). */
const MAX_REQUEST_CHARS = 64 * 1024;

type Reply = { readonly ok: true; readonly value: string } | { readonly ok: false; readonly message: string };

if (location.protocol === "chipper:") {
  contextBridge.exposeInMainWorld("cefQuery", (query: Query): void => {
    // Never send what is not a message of a sane size: the main process caps it again, this
    // keeps a runaway string from crossing the process boundary at all.
    if (typeof query.request !== "string" || query.request.length > MAX_REQUEST_CHARS) {
      query.onFailure(1, "message too large");
      return;
    }
    ipcRenderer.invoke("chipper:bridge", query.request).then(
      (reply: Reply) => {
        if (reply.ok) {
          query.onSuccess(reply.value);
        } else {
          query.onFailure(1, reply.message);
        }
      },
      () => {
        query.onFailure(2, "bridge unavailable");
      },
    );
  });
}

/** As in `shared/user-agent`: a sandboxed preload cannot import it. */
const OPEN_AGENT_ARGUMENT = "--chipper-open-agent=";
const openAgent = process.argv.find((argument) => argument.startsWith(OPEN_AGENT_ARGUMENT));

if (location.protocol === "https:" && openAgent !== undefined) {
  const { hosts, userAgent } = JSON.parse(decodeURIComponent(openAgent.slice(OPEN_AGENT_ARGUMENT.length))) as { hosts: string[]; userAgent: string };
  if (hosts.includes(location.hostname)) {
    contextBridge.executeInMainWorld({
      func: (value: string) => {
        Object.defineProperties(Navigator.prototype, {
          userAgent: { get: () => value, configurable: true, enumerable: true },
          appVersion: { get: () => value.replace(/^Mozilla\//u, ""), configurable: true, enumerable: true },
        });
      },
      args: [userAgent],
    });
  }
}

/*
 * Passkeys on a phone (see `src/main/passkeys.ts`). Electron leaves such a request waiting with nothing on
 * screen, so it is also given to Chipper; Chromium's own part goes on beside it, for USB keys. The first
 * answer wins. Nothing the page says is trusted: the main process reads the origin itself. Runs in the top
 * frame only, and leaves autofill ("conditional") requests alone, which must stay silent.
 */
if (window.isSecureContext && location.protocol !== "chipper:" && process.argv.includes("--chipper-passkeys")) {
  contextBridge.executeInMainWorld({
    func: installPasskeys,
    args: [(request: string): Promise<unknown> => ipcRenderer.invoke("chipper:passkey", request), (id: string): void => { ipcRenderer.send("chipper:passkey-abort", id); }],
  });
}

/** Runs in the page: it may use nothing from outside itself. */
function installPasskeys(ask: (request: string) => Promise<unknown>, giveUp: (id: string) => void): void {
  /** What the helper answers: the first two always, the others by what was asked. Bytes in base64url. */
  interface Answer {
    readonly id: string;
    readonly clientDataJSON: string;
    readonly authenticatorData?: string;
    readonly attestationObject?: string;
    readonly publicKey?: string;
    readonly publicKeyAlgorithm?: number;
    readonly transports?: readonly string[];
    readonly resident?: boolean;
    readonly signature?: string;
    readonly userHandle?: string | null;
  }
  const container = CredentialsContainer.prototype;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- only ever called with the page's own `this`
  const native = { create: container.create, get: container.get };
  const encode = (source: BufferSource): string => {
    const bytes = ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
    return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  };
  const decode = (text: string): ArrayBuffer => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)).buffer;
  const need = (value: unknown): string => (value === "required" || value === "discouraged" ? value : "preferred");
  const ids = (list: PublicKeyCredentialDescriptor[] | undefined): string[] => (list ?? []).map(({ id }) => encode(id));
  const define = <T extends object>(object: T, values: Record<string, unknown>): T => {
    for (const [key, value] of Object.entries(values)) {
      Object.defineProperty(object, key, { value, enumerable: typeof value !== "function", configurable: true });
    }
    return object;
  };

  /** A credential as Chromium makes them. Its classes cannot be constructed, only stood in for. */
  const credential = (answer: Answer, response: object, json: Record<string, unknown>, extensions: object): Credential =>
    define(Object.create(PublicKeyCredential.prototype) as Credential, {
      id: answer.id,
      rawId: decode(answer.id),
      type: "public-key",
      authenticatorAttachment: "cross-platform",
      response,
      getClientExtensionResults: () => extensions,
      toJSON: () => ({ id: answer.id, rawId: answer.id, type: "public-key", authenticatorAttachment: "cross-platform", response: json, clientExtensionResults: extensions }),
    });

  const created = (answer: Answer, options: PublicKeyCredentialCreationOptions): Credential => {
    const { clientDataJSON, attestationObject = "", authenticatorData = "", publicKey = "", publicKeyAlgorithm, transports } = answer;
    const response = define(Object.create(AuthenticatorAttestationResponse.prototype) as object, {
      clientDataJSON: decode(clientDataJSON),
      attestationObject: decode(attestationObject),
      getTransports: () => [...(transports ?? [])],
      getAuthenticatorData: () => decode(authenticatorData),
      getPublicKey: () => decode(publicKey),
      getPublicKeyAlgorithm: () => publicKeyAlgorithm,
    });
    return credential(answer, response, { clientDataJSON, attestationObject, authenticatorData, publicKey, publicKeyAlgorithm, transports }, options.extensions?.credProps === true ? { credProps: { rk: answer.resident } } : {});
  };

  const found = (answer: Answer): Credential => {
    const { clientDataJSON, authenticatorData = "", signature = "", userHandle } = answer;
    const response = define(Object.create(AuthenticatorAssertionResponse.prototype) as object, {
      clientDataJSON: decode(clientDataJSON),
      authenticatorData: decode(authenticatorData),
      signature: decode(signature),
      userHandle: typeof userHandle === "string" ? decode(userHandle) : null,
    });
    return credential(answer, response, { clientDataJSON, authenticatorData, signature, ...(typeof userHandle === "string" && { userHandle }) }, {});
  };

  const both = (ceremony: object, signal: AbortSignal | undefined, own: (signal: AbortSignal) => Promise<Credential | null>, read: (answer: Answer) => Credential): Promise<Credential | null> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason as Error);
        return;
      }
      const id = crypto.randomUUID();
      const stopOwn = new AbortController();
      let failure: { readonly error: Error } | null = null;
      let isAlone = false;
      signal?.addEventListener("abort", () => {
        reject(signal.reason as Error);
        stopOwn.abort();
        giveUp(id);
      }, { once: true });
      own(stopOwn.signal).then(
        (result) => {
          resolve(result);
          giveUp(id);
        },
        (error: unknown) => {
          const reason = error as Error;
          failure = { error: reason };
          // The one failure the user must have touched a key for: "this key is registered already".
          if (isAlone || reason.name === "InvalidStateError") {
            reject(reason);
            giveUp(id);
          }
        },
      );
      ask(JSON.stringify({ id, ceremony })).then(
        (reply) => {
          const { ok, error } = reply as { ok?: Answer; error?: string };
          if (ok === undefined && error === undefined) {
            // Not offered here: Chromium's own answer is the only one.
            isAlone = true;
            if (failure !== null) {
              reject(failure.error);
            }
            return;
          }
          if (ok === undefined) {
            reject(error === "TypeError" ? new TypeError("Invalid WebAuthn request") : new DOMException("The operation either timed out or was not allowed.", error));
          } else {
            resolve(read(ok));
          }
          stopOwn.abort();
        },
        () => {
          isAlone = true;
        },
      );
    });

  define(container, {
    async create(this: CredentialsContainer, options?: CredentialCreationOptions): Promise<Credential | null> {
      const asked = options?.publicKey;
      const chosen = asked?.authenticatorSelection;
      if (asked === undefined || chosen?.authenticatorAttachment === "platform" || (options as { mediation?: string }).mediation === "conditional") {
        return native.create.call(this, options);
      }
      const { rp, user } = asked;
      const ceremony = {
        type: "create",
        challenge: encode(asked.challenge),
        rp_id: rp.id ?? null,
        rp_name: rp.name,
        user_id: encode(user.id),
        user_name: user.name,
        user_display_name: user.displayName,
        algorithms: asked.pubKeyCredParams.map(({ alg }) => alg),
        exclude: ids(asked.excludeCredentials),
        resident: chosen?.residentKey === undefined ? (chosen?.requireResidentKey === true ? "required" : "discouraged") : need(chosen.residentKey),
        uv: need(chosen?.userVerification),
      };
      return both(ceremony, options?.signal, (signal) => native.create.call(this, { ...options, signal }), (answer) => created(answer, asked));
    },
    async get(this: CredentialsContainer, options?: CredentialRequestOptions): Promise<Credential | null> {
      const asked = options?.publicKey;
      if (asked === undefined || options?.mediation === "conditional") {
        return native.get.call(this, options);
      }
      const ceremony = { type: "get", challenge: encode(asked.challenge), rp_id: asked.rpId ?? null, allow: ids(asked.allowCredentials), uv: need(asked.userVerification) };
      return both(ceremony, options?.signal, (signal) => native.get.call(this, { ...options, signal }), found);
    },
  });
}
