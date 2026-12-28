/**
 * Our code that runs inside a page, in an isolated world: the page shares the DOM with it but not
 * its objects, so overriding `Element.prototype.getAttribute` in the page changes nothing here.
 *
 * What still reaches it is DOM clobbering: `<input name="parentNode">` replaces `form.parentNode`
 * in every world. So a property of a form, a document or an unknown node is read through its
 * prototype's getter, never on the node.
 *
 * `instanceof` is not used: an element moved here from another frame keeps that frame's classes.
 * Elements are told by namespace and name, which cannot change; what cannot be read throws, and
 * the driver then knows nothing of the element (no facts, or a secret field).
 *
 * `pageLibrary` is sent as text (`toString()`): it may use nothing from outside its own body.
 */

import { randomUUID } from "node:crypto";

/** What the DOM says about an element; its role and name come from the accessibility tree. */
export interface DomFacts {
  readonly tag: string;
  readonly inputType: string | null;
  readonly href: string | null;
  readonly inForm: boolean;
  readonly searchField: boolean;
  readonly secret: boolean;
  readonly expandable: boolean;
}

/** What a guard saw since it was armed: events for its element, for others, both or none. */
export type GuardResult = "hit" | "stray" | "mixed" | "none";

export type Preparation = { readonly insert: string } | { readonly done: true } | { readonly error: string };

/** How far a request sent from the page is. */
export interface RequestState {
  /** `null` until the headers of the answer are there. */
  readonly status: number | null;
  /** Where the answer came from. */
  readonly url: string;
  readonly contentType: string;
  /** The answer went on after what is kept. */
  readonly isCut: boolean;
  /** Nothing more will come. */
  readonly isSettled: boolean;
  /** It ended without its whole answer. */
  readonly isFailed: boolean;
  /** Characters of its text so far. */
  readonly length: number;
  /** Its text from the place asked for. */
  readonly tail: string;
}

/* eslint-disable @typescript-eslint/explicit-module-boundary-types --
   the return type is the list of operations itself; the driver derives its types from it */
export function pageLibrary(shadowEvent: string) {
  /** A request of ours, by its id: what came of it so far. */
  interface Sent {
    readonly abort: AbortController;
    status: number | null;
    url: string;
    contentType: string;
    text: string;
    isCut: boolean;
    isSettled: boolean;
    isFailed: boolean;
  }
  const MAX_ANSWER_CHARS = 1024 * 1024;
  const requests = new Map<string, Sent>();

  type Getter = (target: unknown) => unknown;
  const getter = (prototype: object, name: string): Getter => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with an explicit `this`
    const get = Object.getOwnPropertyDescriptor(prototype, name)?.get;
    if (get === undefined) {
      throw new Error("missing getter");
    }
    return (target) => get.call(target) as unknown;
  };
  const parentNodeOf = getter(Node.prototype, "parentNode") as (node: Node) => Node | null;
  const childNodesOf = getter(Node.prototype, "childNodes") as (node: Node) => NodeListOf<ChildNode>;
  const kindOf = getter(Node.prototype, "nodeType") as (node: Node) => number;
  const textIn = getter(Node.prototype, "textContent") as (node: Node) => string | null;
  const namespaceOf = getter(Element.prototype, "namespaceURI") as (element: Element) => string | null;
  const connected = getter(Node.prototype, "isConnected") as (node: Node) => boolean;
  const documentOf = getter(Node.prototype, "ownerDocument") as (node: Node) => Document | null;
  const baseOf = getter(Node.prototype, "baseURI") as (node: Node) => string;
  const nameOf = getter(Element.prototype, "localName") as (element: Element) => string;
  const slotOf = getter(Element.prototype, "assignedSlot") as (element: Element) => HTMLSlotElement | null;
  const shadowOf = getter(Element.prototype, "shadowRoot") as (element: Element) => ShadowRoot | null;
  const hostOf = getter(ShadowRoot.prototype, "host") as (root: Node) => Element | null;
  const activeInDocument = getter(Document.prototype, "activeElement") as (root: Document) => Element | null;
  const activeInShadow = getter(ShadowRoot.prototype, "activeElement") as (root: ShadowRoot) => Element | null;
  const rootElement = getter(Document.prototype, "documentElement") as (root: Document) => Element | null;
  const bodyOf = getter(Document.prototype, "body") as (root: Document) => Element | null;
  const scrollingElementOf = getter(Document.prototype, "scrollingElement") as (root: Document) => Element | null;
  const cookiesOf = getter(Document.prototype, "cookie") as (root: Document) => string;
  const formAction = getter(HTMLFormElement.prototype, "action") as (form: HTMLFormElement) => string;
  const formMethod = getter(HTMLFormElement.prototype, "method") as (form: HTMLFormElement) => string;
  const editable = getter(HTMLElement.prototype, "isContentEditable") as (element: HTMLElement) => boolean;
  const lengthOf = getter(Storage.prototype, "length") as (store: Storage) => number;
  const attribute = (element: Element, name: string): string | null => Element.prototype.getAttribute.call(element, name);
  const matches = (element: Element, selector: string): boolean => Element.prototype.matches.call(element, selector);

  const HTML = "http://www.w3.org/1999/xhtml";
  const SVG = "http://www.w3.org/2000/svg";
  const isElement = (node: Node | null): node is Element => node !== null && kindOf(node) === Node.ELEMENT_NODE;
  const isHtml = (node: Node | null): node is HTMLElement => isElement(node) && namespaceOf(node) === HTML;
  const isInput = (node: Node | null): node is HTMLInputElement => isHtml(node) && nameOf(node) === "input";
  const isButton = (node: Node | null): node is HTMLButtonElement => isHtml(node) && nameOf(node) === "button";
  const isSelect = (node: Node | null): node is HTMLSelectElement => isHtml(node) && nameOf(node) === "select";
  const isTextArea = (node: Node | null): node is HTMLTextAreaElement => isHtml(node) && nameOf(node) === "textarea";
  const isLabel = (node: Node | null): node is HTMLLabelElement => isHtml(node) && nameOf(node) === "label";
  const isForm = (node: Node | null): node is HTMLFormElement => isHtml(node) && nameOf(node) === "form";
  const isSvgLink = (node: Node | null): node is SVGAElement => isElement(node) && namespaceOf(node) === SVG && nameOf(node) === "a";
  const isShadow = (node: Node | null): node is ShadowRoot => {
    if (node === null || kindOf(node) !== Node.DOCUMENT_FRAGMENT_NODE) {
      return false;
    }
    try {
      return hostOf(node) !== null;
    } catch {
      return false; // Another kind of fragment.
    }
  };

  /** The parent as rendered: through slots and out of shadow roots. */
  const parentOf = (node: Node): Node | null => {
    if (isShadow(node)) {
      return hostOf(node);
    }
    return (isElement(node) ? slotOf(node) : null) ?? parentNodeOf(node);
  };

  /** The element and everything around it, innermost first. */
  function* around(start: Node): Generator<Element> {
    for (let node: Node | null = start; node !== null; node = parentOf(node)) {
      if (isElement(node)) {
        yield node;
      }
    }
  }

  type Native = HTMLInputElement | HTMLButtonElement | HTMLSelectElement | HTMLTextAreaElement;
  const isNative = (node: Node): node is Native => isInput(node) || isButton(node) || isSelect(node) || isTextArea(node);

  const typeOf = (element: Element): string | null => {
    if (!isInput(element) && !isButton(element)) {
      return null;
    }
    const type: unknown = element.type;
    if (typeof type !== "string") {
      throw new Error("unreadable type");
    }
    return type;
  };

  const isSubmit = (element: Element): boolean => {
    const type = typeOf(element);
    return type === "submit" || type === "image";
  };

  /** For an SVG link the animated value: that is the one a click follows. */
  const rawHref = (element: Element): string | null => {
    if (isSvgLink(element)) {
      const shown = element.href.animVal;
      const written = attribute(element, "href") ?? Element.prototype.getAttributeNS.call(element, "http://www.w3.org/1999/xlink", "href");
      return shown === "" ? written : shown;
    }
    return isHtml(element) && (nameOf(element) === "a" || nameOf(element) === "area") ? attribute(element, "href") : null;
  };

  const isLink = (element: Element): boolean => rawHref(element) !== null;

  /** Where a link leads: absolute, but only the fragment when it stays on its own document. */
  const hrefOf = (link: Element): string => {
    const raw = rawHref(link) ?? "";
    try {
      const url = new URL(raw, baseOf(link));
      const here = new URL(location.href);
      const samePlace = url.href.split("#", 1)[0] === here.href.split("#", 1)[0];
      if (samePlace && (raw.trim() === "" || url.href.includes("#"))) {
        return url.hash === "" ? "#" : url.hash;
      }
      return url.href;
    } catch {
      return raw;
    }
  };

  /**
   * The control a click on `element` really activates: a submit button around it, or the control
   * of the label around it, else itself.
   */
  const actingFor = (element: Element): Element => {
    let native: Element | null = isNative(element) || isLink(element) ? element : null;
    for (const node of around(element)) {
      if (isSubmit(node)) {
        return node;
      }
      if (native === null && isNative(node)) {
        native = node;
      }
      if (native === null && isLabel(node) && node.control !== null) {
        native = node.control;
        if (isSubmit(native)) {
          return native;
        }
      }
    }
    return native ?? element;
  };

  /** Fields once seen as secret: a password stays one when the page shows it as text. */
  const known = new WeakSet<Element>();

  // Matched against lower-case words without accents, "cardNumber" and "card_number" split.
  const SECRET_WORDS = new RegExp(
    "(?:^| )(?:" +
      "pass ?(?:word|phrase|code|wd)s?|pwd|passwd|mot de passe|mdp|pin|otp|totp|one time (?:code|password)|" +
      "(?:credit|debit|bank|payment|cc) ?card|card ?(?:number|num|no|nr|holder|code|verification|expiry|exp|cvv|cvc|csc)|" +
      "cc ?(?:number|num|no|nr|name|exp|month|year|csc|cvc|cvv)|ccnumber|" +
      "carte (?:bancaire|bleue|de credit|de paiement)|numero (?:de )?(?:la |votre )?carte|" +
      "cvv ?2?|cvc ?2?|csc|cvn|security ?code|secure ?code|cryptogramme(?: visuel)?|code de securite|" +
      "exp|expiry|expiration|expires|expire|exp ?(?:date|month|year|mm|yy|yyyy)|expiry ?(?:date|month|year)|" +
      "expiration ?(?:date|month|year)|valid thru|mm (?:yy|yyyy|aa|aaaa)" +
      ")(?: |$)",
    "u",
  );

  const wordsOf = (text: string): string =>
    text
      .slice(0, 300)
      .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
      .normalize("NFKD")
      .replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();

  /** Whether a text holds a card number: 13 to 19 digits with a valid check digit. */
  const holdsCard = (text: string): boolean =>
    (text.match(/\d(?:[ -]?\d){12,18}/gu) ?? []).some((run) => {
      const digits = Array.from(run.replace(/\D/gu, ""), Number).reverse();
      const sum = digits.reduce((total, digit, index) => {
        const doubled = index % 2 === 1 ? digit * 2 : digit;
        return total + (doubled > 9 ? doubled - 9 : doubled);
      }, 0);
      return sum % 10 === 0;
    });

  const labelsOf = (element: Native): string[] => {
    const texts = ["name", "id", "placeholder", "aria-label", "title"].map((name) => attribute(element, name) ?? "");
    for (const label of Array.from(element.labels ?? [])) {
      texts.push(textIn(label) ?? "");
    }
    const root = Node.prototype.getRootNode.call(element);
    for (const id of (attribute(element, "aria-labelledby") ?? "").split(/\s+/u)) {
      const prototype = isShadow(root) ? DocumentFragment.prototype : Document.prototype;
      const label = id === "" ? null : prototype.getElementById.call(root as Document & ShadowRoot, id);
      texts.push(label === null ? "" : (textIn(label) ?? ""));
    }
    return texts;
  };

  const VALUELESS = ["button", "submit", "reset", "image", "checkbox", "radio", "hidden", "file", "range", "color"];

  const looksSecret = (element: Element): boolean => {
    if (!isNative(element) || isButton(element)) {
      return false;
    }
    const type = typeOf(element) ?? "";
    if (type === "password") {
      return true;
    }
    if (VALUELESS.includes(type)) {
      return false;
    }
    const tokens = (attribute(element, "autocomplete") ?? "").toLowerCase().split(/\s+/u);
    if (tokens.some((token) => token.startsWith("cc-") || token.endsWith("-password") || token === "one-time-code")) {
      return true;
    }
    // A password box made of a text field that shows dots.
    const dots = getComputedStyle(element).getPropertyValue("-webkit-text-security");
    if (dots !== "" && dots !== "none") {
      return true;
    }
    return holdsCard(element.value) || labelsOf(element).some((text) => SECRET_WORDS.test(wordsOf(text)));
  };

  const isSecret = (element: Element): boolean => {
    if (!known.has(element) && looksSecret(element)) {
      known.add(element);
    }
    return known.has(element);
  };

  const formOf = (element: Element): HTMLFormElement | null => {
    if (isNative(element)) {
      return element.form; // Follows the form="id" attribute.
    }
    for (const node of around(element)) {
      if (isForm(node)) {
        return node;
      }
    }
    return null;
  };

  const TYPED = ["text", "search", "email", "tel", "url", "password", "number"];
  const isTyped = (element: Element): boolean =>
    isTextArea(element) || (isInput(element) && TYPED.includes(element.type));

  /** Whether sending `form` can only be a search: a GET to the same site with one thing typed. */
  const isSearchForm = (form: HTMLFormElement): boolean => {
    const staysHere = (address: string): boolean => {
      try {
        const url = new URL(address, location.href);
        return url.origin === new URL(location.href).origin && (url.protocol === "https:" || url.protocol === "http:");
      } catch {
        return false;
      }
    };
    if (formMethod(form) !== "get" || !staysHere(formAction(form))) {
      return false;
    }
    let typed = 0;
    // Not `form.elements`: it leaves out image buttons.
    const root = Node.prototype.getRootNode.call(form) as Document | ShadowRoot;
    const prototype = isShadow(root) ? DocumentFragment.prototype : Document.prototype;
    for (const field of prototype.querySelectorAll.call(root, "input,button,textarea,select")) {
      if (!isNative(field) || field.form !== form) {
        continue;
      }
      typed += isTyped(field) ? 1 : 0;
      // Enter goes through the form's first button, which can change where and how it is sent.
      if (isInput(field) && field.type === "file") {
        return false;
      }
      if (isSubmit(field)) {
        const method = attribute(field, "formmethod");
        const action = attribute(field, "formaction");
        if ((method !== null && method.toLowerCase() !== "get") || (action !== null && !staysHere(action))) {
          return false;
        }
      }
    }
    return typed === 1;
  };

  const isSearchField = (element: Element): boolean => {
    const type = isInput(element) ? element.type : null;
    if ((type !== "search" && type !== "text" && !isTextArea(element)) || isSecret(element)) {
      return false;
    }
    const roleIs = (node: Element, role: string): boolean =>
      (attribute(node, "role") ?? "").trim().toLowerCase().split(/\s+/u)[0] === role;
    let marked = type === "search" || roleIs(element, "searchbox");
    if (!marked) {
      for (const node of around(element)) {
        marked ||= roleIs(node, "search") || (isHtml(node) && nameOf(node) === "search");
      }
    }
    if (!marked) {
      return false;
    }
    const form = formOf(element);
    if (form === null || !isSearchForm(form)) {
      return form === null;
    }
    const names = `${attribute(element, "name") ?? ""} ${new URL(formAction(form), baseOf(form)).pathname}`;
    return /(?:^|[^a-z])(?:q|p|k|s|wd|query|search|recherche|find|keywords?|terms?)(?:[^a-z]|$)/iu.test(names);
  };

  const isExpandable = (element: Element): boolean => {
    const state = attribute(element, "aria-expanded");
    if (state === "true" || state === "false") {
      return true;
    }
    const parent = parentNodeOf(element);
    if (!isHtml(element) || nameOf(element) !== "summary" || !isHtml(parent) || nameOf(parent) !== "details") {
      return false;
    }
    // Only the first summary opens its details.
    return Array.from(childNodesOf(parent)).find((node) => isHtml(node) && nameOf(node) === "summary") === element;
  };

  const tagOf = (element: Element): string => (isHtml(element) || namespaceOf(element) === SVG ? nameOf(element) : "unknown");

  const isCurrent = (node: Node): boolean => connected(node) && documentOf(node) === document;

  const CONTROLS =
    "a[href],area[href],button,input,select,textarea,summary,iframe,frame,object,embed,audio,video,[contenteditable]," +
    "[role=button i],[role=link i],[role=checkbox i],[role=radio i],[role=switch i],[role=tab i],[role=option i]," +
    "[role=menuitem i],[role=menuitemcheckbox i],[role=menuitemradio i],[role=slider i],[role=textbox i],[role=combobox i]," +
    "[role=searchbox i],[role=spinbutton i],[role=treeitem i],[role=listbox i]";

  /** Whether a click that lands on `hit` is a click on `target`, and on no other control. */
  const accepts = (target: Element, hit: Node | null): boolean => {
    if (hit === null) {
      return false;
    }
    for (const node of around(hit)) {
      // What <use> draws is a copy, in a tree of its own: a link in it is followed and never seen
      // from here.
      if (isElement(node) && namespaceOf(node) === SVG && nameOf(node) === "use") {
        return false;
      }
      if (node === target) {
        return true;
      }
      if (isLabel(node)) {
        return node.control === target;
      }
      if (isLink(node) || matches(node, CONTROLS)) {
        return false;
      }
    }
    return false;
  };

  /** Events inside a closed shadow root are only seen on its host. */
  const isClosedHostOf = (target: Element, hit: EventTarget | null): boolean => {
    for (let node: Node | null = target; node !== null; node = parentOf(node)) {
      if (isShadow(node) && node.mode === "closed" && hostOf(node) === hit) {
        return true;
      }
    }
    return false;
  };

  const activeElement = (): Element | null => {
    let active = activeInDocument(document);
    for (let inner = active; inner !== null; ) {
      active = inner;
      const root = shadowOf(inner);
      inner = root === null ? null : activeInShadow(root);
    }
    return active === bodyOf(document) || active === rootElement(document) ? null : active;
  };

  const isEditable = (node: Node | null): node is HTMLElement => isHtml(node) && !isNative(node) && editable(node);

  const hasFocus = (element: Element): boolean => {
    const active = activeElement();
    if (active === element || isClosedHostOf(element, active)) {
      return true;
    }
    // The focus is on the outermost editable element.
    return isEditable(element) && isEditable(active) && Array.from(around(element)).includes(active);
  };

  /** What an event is for; `null` for the window. */
  const asNode = (target: EventTarget | null): Node | null => {
    try {
      return target !== null && kindOf(target as Node) > 0 ? (target as Node) : null;
    } catch {
      return null;
    }
  };

  interface Guard {
    readonly target: Element | null;
    readonly types: readonly string[];
    /** Lets events through that no element has the focus for. */
    readonly page: boolean;
    /** When it stops by itself, so that a driver that died does not block the user. */
    readonly until: number;
    hit: boolean;
    stray: boolean;
  }
  let armed: Guard | null = null;

  const watch = (event: Event): void => {
    if (event.isTrusted && (event.type === "pointerdown" || event.type === "keydown")) {
      // Before the page can act on "show password", or on what is typed in one.
      for (const part of event.composedPath()) {
        const node = asNode(part);
        if (isShadow(node)) {
          watchTypes(node);
        }
      }
    }
    const guard = armed;
    if (guard === null || !event.isTrusted || !guard.types.includes(event.type) || event.timeStamp > guard.until) {
      return;
    }
    let ok: boolean;
    try {
      const hit = event.composedPath()[0] ?? null;
      const node = asNode(hit);
      const { target } = guard;
      if (target === null) {
        ok = guard.page && (node === null || node === document || node === bodyOf(document) || node === rootElement(document));
      } else if (guard.types.includes("mousedown")) {
        ok = accepts(target, node) || isClosedHostOf(target, hit);
      } else {
        ok = node === target || isClosedHostOf(target, hit) || (isEditable(target) && isEditable(node) && hasFocus(target));
      }
    } catch {
      ok = false;
    }
    if (ok) {
      guard.hit = true;
    } else {
      guard.stray = true;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  /**
   * "Leave this page?" has nobody to answer it: with its dialogs off, the tab would stay on the
   * page for ever. So the page is not asked.
   */
  const leave = (event: Event): void => {
    event.stopImmediatePropagation();
  };

  /** Listens from the start of the document, so that it comes before the listeners of the page. */
  const listen = (): void => {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "beforeinput", "keydown", "keypress"]) {
      // Again when a guard is armed: `document.open()` removes it. Twice the same is once.
      EventTarget.prototype.addEventListener.call(globalThis, type, watch, { capture: true, passive: false });
    }
    EventTarget.prototype.addEventListener.call(globalThis, "beforeunload", leave, true);
  };

  // A password the page shows as text before the first snapshot.
  const revealed = new MutationObserver((changes) => {
    for (const { target, oldValue } of changes) {
      if (oldValue?.toLowerCase() === "password" && isInput(target)) {
        known.add(target);
      }
    }
  });
  const watched = new WeakSet<Node>();
  const watchTypes = (root: Document | ShadowRoot): void => {
    if (watched.has(root)) {
      return;
    }
    watched.add(root);
    revealed.observe(root, { subtree: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });
    const prototype = isShadow(root) ? DocumentFragment.prototype : Document.prototype;
    for (const field of Array.from(prototype.querySelectorAll.call(root, "input[type=password i]"))) {
      known.add(field);
    }
  };

  /** A page attached a shadow root (see `shadowHook`): to `host`, or to something inside it. */
  const onShadow = (host: Element): void => {
    const root = shadowOf(host);
    if (root === null || !watched.has(root)) {
      if (root !== null) {
        watchTypes(root);
      }
      return;
    }
    for (const inner of Array.from(DocumentFragment.prototype.querySelectorAll.call(root, "*"))) {
      const nested = shadowOf(inner);
      if (nested !== null) {
        if (watched.has(nested)) {
          onShadow(inner);
        } else {
          watchTypes(nested);
        }
      }
    }
  };
  listen();
  watchTypes(document);
  EventTarget.prototype.addEventListener.call(globalThis, shadowEvent, (event) => {
    const host = (event as MouseEvent).relatedTarget;
    const node = asNode(host);
    event.stopImmediatePropagation();
    if (isElement(node)) {
      onShadow(node);
    }
  }, true);

  const notify = (element: Element): void => {
    element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  };

  return {
    facts(element: Element): DomFacts | null {
      if (!isCurrent(element)) {
        return null;
      }
      const acting = actingFor(element);
      const link = Array.from(around(element)).find(isLink);
      return {
        tag: tagOf(acting),
        inputType: typeOf(acting),
        href: link === undefined ? null : hrefOf(link),
        inForm: formOf(acting) !== null,
        searchField: isSearchField(acting),
        secret: isSecret(element) || isSecret(acting),
        expandable: isExpandable(element),
      };
    },

    /** Whether a field is secret, and what it holds, so that it can be removed from any text. */
    field(element: Element, wasSecret: boolean): { readonly secret: boolean; readonly value: string } | null {
      if (!isCurrent(element)) {
        return null;
      }
      if (wasSecret) {
        known.add(element);
      }
      const secret = isSecret(element);
      return { secret, value: secret && isNative(element) ? element.value : "" };
    },

    /** The address of the document; for a frame written by its page, that page's site. */
    address(): string {
      const url = location.href;
      if (/^https?:/iu.test(url) || !/^https?:/iu.test(self.origin)) {
        return url;
      }
      const base = baseOf(document);
      return new URL(base).origin === self.origin ? base : `${self.origin}/`;
    },

    /**
     * The named meta tags and what the document stores, at most `limit` characters of each kind.
     * An entry that does not fit is left out, and `isComplete` is then false.
     */
    stores(limit: number): { readonly meta: [string, string][]; readonly local: [string, string][]; readonly session: [string, string][]; readonly isComplete: boolean } {
      const MAX_ENTRIES = 2000;
      let isComplete = true;
      const kept = (entries: Iterable<readonly [string | null, string | null]>): [string, string][] => {
        const found: [string, string][] = [];
        let left = limit;
        for (const [name, value] of entries) {
          if (name !== null && value !== null && name.length + value.length <= left) {
            left -= name.length + value.length;
            found.push([name, value]);
          } else if (value !== null) {
            isComplete = false;
          }
        }
        return found;
      };
      // Through the prototype: an entry named `getItem` would hide the method.
      function* entriesOf(open: () => Storage): Generator<[string | null, string | null]> {
        let store: Storage;
        try {
          store = open();
        } catch {
          return; // A document without storage, as in a sandbox.
        }
        isComplete &&= lengthOf(store) <= MAX_ENTRIES;
        for (let index = 0; index < Math.min(lengthOf(store), MAX_ENTRIES); index++) {
          const name = Storage.prototype.key.call(store, index);
          yield [name, name === null ? null : Storage.prototype.getItem.call(store, name)];
        }
      }
      const tags = Array.from(Document.prototype.querySelectorAll.call(document, "meta[name][content]")).slice(0, MAX_ENTRIES);
      const meta = kept(tags.map((tag) => [attribute(tag, "name"), attribute(tag, "content")] as const));
      const local = kept(entriesOf(() => localStorage));
      const session = kept(entriesOf(() => sessionStorage));
      return { meta, local, session, isComplete };
    },

    /** A value the document keeps, for a reference of a request. `null`: it has none, or an empty one. */
    reference(kind: string, name: string): string | null {
      const valueOf = (): string | null | undefined => {
        switch (kind) {
          case "meta": {
            const tags = Array.from(Document.prototype.querySelectorAll.call(document, "meta[name][content]"));
            const tag = tags.find((one) => attribute(one, "name") === name);
            return tag === undefined ? null : attribute(tag, "content");
          }
          case "cookie":
            return cookiesOf(document).split("; ").find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1);
          case "local":
            return Storage.prototype.getItem.call(localStorage, name);
          case "session":
            return Storage.prototype.getItem.call(sessionStorage, name);
          default:
            return null;
        }
      };
      try {
        const value = valueOf() ?? "";
        return value === "" ? null : value;
      } catch {
        return null; // A document without storage or cookies, as in a sandbox.
      }
    },

    /**
     * Sends a request, given as JSON, from this world: the page's own `fetch` is not called. It is
     * then known by `id`.
     */
    beginRequest(id: string, request: string): void {
      const { url, ...options } = JSON.parse(request) as { url: string } & RequestInit;
      const abort = new AbortController();
      const sent: Sent = { abort, status: null, url: "", contentType: "", text: "", isCut: false, isSettled: false, isFailed: false };
      requests.set(id, sent);
      const read = async (): Promise<void> => {
        const answer = await fetch(url, { ...options, cache: "no-store", redirect: "follow", signal: abort.signal });
        sent.url = answer.url;
        sent.contentType = answer.headers.get("content-type") ?? "";
        sent.status = answer.status;
        const reader = answer.body?.getReader();
        const decoder = new TextDecoder();
        for (let part = await reader?.read(); part?.done === false; part = await reader?.read()) {
          sent.text += decoder.decode(part.value, { stream: true });
          if (sent.text.length > MAX_ANSWER_CHARS) {
            sent.text = sent.text.slice(0, MAX_ANSWER_CHARS);
            sent.isCut = true;
            abort.abort();
            return;
          }
        }
        sent.text += decoder.decode();
      };
      void read()
        .catch(() => {
          sent.isFailed = true;
        })
        .finally(() => {
          sent.isSettled = true;
        });
    },

    /** How far a request is, with its text after the first `from` characters, or without for `null`. `null`: there is none of this id. */
    requestState(id: string, from: number | null): RequestState | null {
      const sent = requests.get(id);
      if (sent === undefined) {
        return null;
      }
      const { status, url, contentType, isCut, isSettled, isFailed, text } = sent;
      return { status, url, contentType, isCut, isSettled, isFailed, length: text.length, tail: from === null ? "" : text.slice(from) };
    },

    requestText(id: string): string {
      return requests.get(id)?.text ?? "";
    },

    abortRequest(id: string): void {
      requests.get(id)?.abort.abort();
    },

    /** Lets go of a request, and of its answer. */
    forgetRequest(id: string): void {
      requests.get(id)?.abort.abort();
      requests.delete(id);
    },

    viewport() {
      return { width: innerWidth, height: innerHeight, scrollX, scrollY, scale: devicePixelRatio };
    },

    place(element: Element): string {
      const box = Element.prototype.getBoundingClientRect.call(element);
      return `${String(Math.round(box.x + scrollX))},${String(Math.round(box.y + scrollY))}`;
    },

    accepts,

    isFrame(element: Element): boolean {
      return ["iframe", "frame", "object", "embed"].includes(nameOf(element));
    },

    disabled(element: Element): boolean {
      return matches(element, ":disabled");
    },

    label(element: Element): Element | null {
      return isInput(element) ? (element.labels?.[0] ?? null) : null;
    },

    /** Whether the user sees a password field here. Pages keep hidden ones ready. */
    asksPassword(element: Element): boolean {
      const box = Element.prototype.getBoundingClientRect.call(element);
      return isCurrent(element) && typeOf(element) === "password" && Element.prototype.checkVisibility.call(element, { visibilityProperty: true }) && box.width > 0 && box.height > 0;
    },

    active: activeElement,

    middle(): Element | null {
      return Document.prototype.elementFromPoint.call(document, innerWidth / 2, innerHeight / 2);
    },

    /** Scrolls what can still move around `start`, by most of its height. Whether it moved. */
    scroll(start: Element | null, down: boolean): boolean {
      const page = scrollingElementOf(document);
      for (const box of [...(start === null ? [] : around(start)), ...(page === null ? [] : [page])]) {
        if (box !== page && !/^(?:auto|scroll|overlay)$/u.test(getComputedStyle(box).overflowY)) {
          continue;
        }
        const before = box.scrollTop;
        (Element.prototype.scrollBy as (options: ScrollToOptions) => void).call(box, { top: box.clientHeight * (down ? 0.8 : -0.8), behavior: "instant" });
        if (box.scrollTop !== before) {
          return true;
        }
      }
      return false;
    },

    /** Whether `inner` is inside a closed shadow root of `host`. */
    hides(host: Element, inner: Element): boolean {
      return isClosedHostOf(inner, host);
    },

    /**
     * The visible text of the document, open shadow roots and generated content included.
     * `withFields` adds what the fields show. `complete` is false when text was cut, or is shown
     * and cannot be told: a counter, or a secret that is not just a number. With `region`, only the
     * text of that element; a frame inside it is then a missing part.
     */
    text(limit: number, withFields: boolean, region: Element | null): { readonly text: string; readonly complete: boolean } {
      const SKIPPED = ["script", "style", "noscript", "template", "head", "input", "textarea", "select", "datalist", "iframe"];
      const out: string[] = [];
      let size = 0;
      let complete = true;

      /** The text of a CSS `content`, strings and attributes; pictures say nothing. */
      const contentOf = (element: Element, content: string): string => {
        if (content === "none" || content === "normal" || content === "") {
          return "";
        }
        let text = "";
        // Strings, functions with their (nested once) arguments, words.
        for (const [part] of content.matchAll(/"(?:[^"\\]|\\[^])*"|[\w-]+\((?:"(?:[^"\\]|\\[^])*"|[^()"]|\([^()]*\))*\)|[^\s"]+/gu)) {
          const named = /^attr\(\s*([\w-]+)\s*\)$/u.exec(part)?.[1];
          if (part.startsWith('"')) {
            text += part.slice(1, -1).replace(/\\([^])/gu, "$1");
          } else if (named !== undefined) {
            text += attribute(element, named) ?? "";
          } else if (part === "/") {
            break; // What follows is only read aloud.
          } else if (!/^(?:url|image-set|[\w-]*gradient|cross-fade)\(|^(?:none|normal|(?:no-)?(?:open|close)-quote)$/u.test(part)) {
            complete = false;
          }
        }
        return text.replace(/\p{Co}/gu, ""); // The glyphs of icon fonts.
      };

      const generated = (element: Element, pseudo: string): string => {
        const style = getComputedStyle(element, pseudo);
        if (style.content === "none" || style.content === "normal" || style.display === "none" || style.visibility !== "visible") {
          return "";
        }
        const text = contentOf(element, style.content);
        return text === "" || style.display.startsWith("inline") ? text : `\n${text}\n`;
      };

      const shownBy = (field: Native): string => {
        if (isSelect(field)) {
          // A list shows all its options, a menu the chosen one.
          const all = field.multiple || field.size > 1;
          const options = Array.from(field.options).filter((option) => all || option.selected);
          return options.map((option) => option.label).join("\n");
        }
        const type = typeOf(field) ?? "";
        if (["hidden", "checkbox", "radio", "range", "color", "file"].includes(type)) {
          return "";
        }
        if (type === "image") {
          return attribute(field, "alt") ?? "";
        }
        const { value } = field;
        if (value === "") {
          return attribute(field, "placeholder") ?? "";
        }
        if (isSecret(field)) {
          // A card number or a code is no total. Anything else might be one, unless it shows as dots.
          complete &&= type === "password" || /^[\d\s/-]*$/u.test(value);
          return "•••";
        }
        return value;
      };

      if (region !== null && (!isCurrent(region) || Array.from(around(region)).some((element) => getComputedStyle(element).display === "none"))) {
        throw new Error("the region is gone");
      }
      const root = region ?? rootElement(document);
      const stack: (Node | string)[] = root === null ? [] : [root];
      for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
        if (size > limit) {
          return { text: out.join("").slice(0, limit), complete: false };
        }
        if (typeof item === "string") {
          out.push(item);
          size += item.length;
          continue;
        }
        if (kindOf(item) === Node.TEXT_NODE || kindOf(item) === Node.CDATA_SECTION_NODE) {
          const holder = parentNodeOf(item);
          const style = isElement(holder) ? getComputedStyle(holder) : null;
          if (style === null || style.visibility === "visible") {
            const data = style?.whiteSpace.startsWith("pre") === true ? (textIn(item) ?? "") : (textIn(item) ?? "").replace(/\s+/gu, " ");
            out.push(data);
            size += data.length;
          }
          continue;
        }
        if (!isElement(item)) {
          continue;
        }
        const name = nameOf(item);
        const style = getComputedStyle(item);
        const { display } = style;
        if (display === "none") {
          continue;
        }
        if (withFields && isNative(item) && !isButton(item)) {
          if (style.visibility === "visible") {
            stack.push(` ${shownBy(item)} `);
          }
          continue;
        }
        if (SKIPPED.includes(name)) {
          complete &&= region === null || name !== "iframe";
          continue;
        }
        if (name === "br") {
          out.push("\n");
          continue;
        }
        if (name === "img") {
          // The text shown in place of a picture that did not load.
          stack.push(isHtml(item) && (item as HTMLImageElement).naturalWidth === 0 ? ` ${attribute(item, "alt") ?? ""} ` : "");
          continue;
        }
        let ends = "";
        if (display === "table-cell") {
          stack.push("\t");
        } else if (name === "text" || !/^(?:inline|contents|ruby)/u.test(display)) {
          ends = "\n";
        }
        const slotted = isHtml(item) && name === "slot" ? (item as HTMLSlotElement).assignedNodes() : [];
        const children = slotted.length > 0 ? slotted : Array.from(childNodesOf(shadowOf(item) ?? item));
        const marker = style.listStyleType.startsWith('"') ? contentOf(item, style.listStyleType) : "";
        stack.push(ends, generated(item, "::after"));
        for (const child of children.reverse()) {
          stack.push(child);
        }
        stack.push(generated(item, "::before"), display === "list-item" ? marker + generated(item, "::marker") : "", ends);
      }
      const text = out.join("").replace(/[^\S\n]*\n[^\S\n]*/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
      return { text, complete };
    },

    /** Focuses a field and selects what it holds, ready to be replaced. */
    prepare(element: Element, text: string, isAccount = false): Preparation {
      if (!isCurrent(element)) {
        return { error: "the element is gone" };
      }
      if (isSecret(element) && !isAccount) {
        return { error: "this field is secret: only the user may fill it" };
      }
      const field = isInput(element) || isTextArea(element) ? element : null;
      if (field === null && !isEditable(element)) {
        return { error: "the element is not a text field" };
      }
      if (field !== null && (field.readOnly || matches(field, ":disabled"))) {
        return { error: "the field cannot be edited" };
      }
      if (isInput(field) && !TYPED.includes(field.type)) {
        if (!["date", "datetime-local", "month", "week", "time"].includes(field.type)) {
          return { error: "the element is not a text field" };
        }
        // These fields have no text to insert into.
        const before = field.value;
        field.value = text;
        if (field.value === "" && text !== "") {
          field.value = before;
          return { error: `not a valid value for a ${field.type} field` };
        }
        notify(field);
        return { done: true };
      }
      HTMLElement.prototype.focus.call(element);
      if (field !== null) {
        field.select();
      } else {
        getSelection()?.selectAllChildren(element);
      }
      if (!hasFocus(element) || (isSecret(element) && !isAccount)) {
        return { error: "the field did not take the focus" };
      }
      if (text === "") {
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only call that deletes as a user does
        Document.prototype.execCommand.call(document, "delete");
        return { done: true };
      }
      return { insert: isInput(field) ? text.replace(/[\r\n]+/gu, " ") : text };
    },

    choose(element: Element, wanted: string): string | null {
      if (!isCurrent(element)) {
        return "the element is gone";
      }
      if (!isSelect(element)) {
        return "the element is not a list of options: click it, then click an option";
      }
      if (isSecret(element)) {
        return "this field is secret: only the user may fill it";
      }
      if (matches(element, ":disabled")) {
        return "the list cannot be changed";
      }
      // By what the user reads, never by the hidden value: the user approves this very text.
      const shown = (label: string): string => label.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/\s+/gu, " ").trim().toLowerCase();
      const found = Array.from(element.options).filter((option) => shown(option.label) === shown(wanted));
      const [option] = found;
      if (option === undefined || found.length > 1) {
        return option === undefined ? "the list has no such option: give the label that is shown" : "several options have this label: ask the user to choose";
      }
      if (matches(option, ":disabled")) {
        return "this option cannot be chosen";
      }
      if (element.multiple) {
        option.selected = true;
      } else {
        element.selectedIndex = option.index;
      }
      notify(element);
      return null;
    },

    /**
     * Until `release`, stops every real event of these types that is not for `target` before the
     * page gets it: the page may move another control under the pointer, or the focus, after our
     * checks. `target` is null in the frames that must receive nothing.
     */
    guard(target: Element | null, types: readonly string[], page: boolean, forMs: number): void {
      listen();
      armed = { target, types, page, until: performance.now() + forMs, hit: false, stray: false };
    },

    release(): GuardResult {
      const guard = armed;
      armed = null;
      if (guard?.stray === true) {
        return guard.hit ? "mixed" : "stray";
      }
      return guard?.hit === true ? "hit" : "none";
    },

    /** Makes a field unreadable in a picture. Inline and important: page styles cannot win. */
    mask(element: Element): string | null {
      if (!isHtml(element)) {
        return null;
      }
      const { style } = element;
      const before = style.cssText;
      style.setProperty("transition", "none", "important");
      style.setProperty("filter", "contrast(0) blur(6px)", "important");
      return before;
    },

    unmask(element: Element, before: string): void {
      if (isHtml(element)) {
        element.style.cssText = before;
      }
    },
  };
}
/* eslint-enable */

/** The operations the driver may run in a page. */
export type PageOperations = ReturnType<typeof pageLibrary>;

/** A name no page can guess: the hook below tells our world of each new shadow root with it. */
const SHADOW_EVENT = `shadow-${randomUUID()}`;

/**
 * Runs in the page's own world. Mutations inside a shadow root are only seen by who observes that
 * root, and a page can show a password as text in the same script that makes the root, so we must
 * know of the root at once. A page can undo this, but it is there against accidents: a page that
 * wants to show a password can write it anywhere.
 */
function shadowHook(name: string): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with an explicit `this`
  const { dispatchEvent } = EventTarget.prototype;
  const { apply } = Reflect;
  const Carrier = MouseEvent;
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, "attachShadow");
  const native = descriptor?.value as (init: ShadowRootInit) => ShadowRoot;
  // A proxy still reads as native code, for pages that check.
  const attachShadow = new Proxy(native, {
    apply(target, host: Element, args: [ShadowRootInit]) {
      const root = apply(target, host, args);
      apply(dispatchEvent, window, [new Carrier(name, { relatedTarget: host })]);
      return root;
    },
  });
  Object.defineProperty(Element.prototype, "attachShadow", { ...descriptor, value: attachShadow });
}

/** Runs before the scripts of the page, in the page's world. */
export const SHADOW_HOOK_SOURCE = `(${shadowHook.toString()})("${SHADOW_EVENT}");`;

/**
 * The library, made once per document and kept under a symbol: a page can name an element after
 * any string, and `window.thatName` would then be the element.
 */
const LIBRARY = `(globalThis[Symbol.for("chipper-agent")]??=(${pageLibrary.toString()})("${SHADOW_EVENT}"))`;

/** Runs at the start of every document, before the scripts of the page. */
export const STARTUP_SOURCE = `${LIBRARY};`;

/** The text of a function that runs `operation`; its arguments travel beside it, never in it. */
export function operationSource(operation: keyof PageOperations): string {
  return `function(...args){if(this!==document)throw new Error("stale");return ${LIBRARY}.${operation}(...args)}`;
}
