/**
 * Our code that runs inside a page, in an isolated world: the page shares the DOM with it but not
 * its objects, so overriding `Element.prototype.getAttribute` in the page changes nothing here.
 *
 * What still reaches it is DOM clobbering: `<input name="parentNode">` replaces `form.parentNode`
 * in every world. So every DOM property is read through its prototype's getter, never on the node.
 *
 * `pageLibrary` is sent as text (`toString()`): it may use nothing from outside its own body.
 */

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

/** What a guard saw: whether the first event it watched was for its element. */
export type GuardResult = "hit" | "stray" | "none";

export type Preparation = { readonly insert: string } | { readonly done: true } | { readonly error: string };

/* eslint-disable @typescript-eslint/explicit-module-boundary-types --
   the return type is the list of operations itself; the driver derives its types from it */
export function pageLibrary() {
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
  const connected = getter(Node.prototype, "isConnected") as (node: Node) => boolean;
  const documentOf = getter(Node.prototype, "ownerDocument") as (node: Node) => Document | null;
  const baseOf = getter(Node.prototype, "baseURI") as (node: Node) => string;
  const nameOf = getter(Element.prototype, "localName") as (element: Element) => string;
  const slotOf = getter(Element.prototype, "assignedSlot") as (element: Element) => HTMLSlotElement | null;
  const shadowOf = getter(Element.prototype, "shadowRoot") as (element: Element) => ShadowRoot | null;
  const activeInDocument = getter(Document.prototype, "activeElement") as (root: Document) => Element | null;
  const activeInShadow = getter(ShadowRoot.prototype, "activeElement") as (root: ShadowRoot) => Element | null;
  const rootElement = getter(Document.prototype, "documentElement") as (root: Document) => Element | null;
  const bodyOf = getter(Document.prototype, "body") as (root: Document) => Element | null;
  const scrollingElementOf = getter(Document.prototype, "scrollingElement") as (root: Document) => Element | null;
  const formAction = getter(HTMLFormElement.prototype, "action") as (form: HTMLFormElement) => string;
  const formMethod = getter(HTMLFormElement.prototype, "method") as (form: HTMLFormElement) => string;
  const editable = getter(HTMLElement.prototype, "isContentEditable") as (element: HTMLElement) => boolean;
  const attribute = (element: Element, name: string): string | null => Element.prototype.getAttribute.call(element, name);
  const matches = (element: Element, selector: string): boolean => Element.prototype.matches.call(element, selector);

  const isElement = (node: Node | null): node is Element => node instanceof Element;

  /** The parent as rendered: through slots and out of shadow roots. */
  const parentOf = (node: Node): Node | null => {
    if (node instanceof ShadowRoot) {
      return node.host;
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
  const isNative = (node: Node): node is Native =>
    node instanceof HTMLInputElement ||
    node instanceof HTMLButtonElement ||
    node instanceof HTMLSelectElement ||
    node instanceof HTMLTextAreaElement;

  const typeOf = (element: Element): string | null =>
    element instanceof HTMLInputElement || element instanceof HTMLButtonElement ? element.type : null;

  const isSubmit = (element: Element): boolean => {
    const type = typeOf(element);
    return type === "submit" || type === "image";
  };

  const isLink = (element: Element): boolean =>
    (element instanceof HTMLAnchorElement || element instanceof HTMLAreaElement || element instanceof SVGAElement) && rawHref(element) !== null;

  const rawHref = (element: Element): string | null =>
    attribute(element, "href") ??
    (element instanceof SVGAElement ? Element.prototype.getAttributeNS.call(element, "http://www.w3.org/1999/xlink", "href") : null);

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
      if (native === null && node instanceof HTMLLabelElement && node.control !== null) {
        native = node.control;
        if (isSubmit(native)) {
          return native;
        }
      }
    }
    return native ?? element;
  };

  const isSecret = (element: Element): boolean => {
    if (element instanceof HTMLInputElement && element.type === "password") {
      return true;
    }
    if (!isNative(element) || element instanceof HTMLButtonElement) {
      return false;
    }
    const tokens = (attribute(element, "autocomplete") ?? "").toLowerCase().split(/\s+/u);
    if (tokens.some((token) => token.startsWith("cc-") || token.endsWith("-password") || token === "one-time-code")) {
      return true;
    }
    // A password box made of a text field that shows dots.
    const dots = getComputedStyle(element).getPropertyValue("-webkit-text-security");
    return dots !== "" && dots !== "none";
  };

  const formOf = (element: Element): HTMLFormElement | null => {
    if (isNative(element)) {
      return element.form; // Follows the form="id" attribute.
    }
    for (const node of around(element)) {
      if (node instanceof HTMLFormElement) {
        return node;
      }
    }
    return null;
  };

  const TYPED = ["text", "search", "email", "tel", "url", "password", "number"];
  const isTyped = (element: Element): boolean =>
    element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement && TYPED.includes(element.type));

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
    const prototype = root instanceof ShadowRoot ? DocumentFragment.prototype : Document.prototype;
    for (const field of prototype.querySelectorAll.call(root, "input,button,textarea,select")) {
      if (!isNative(field) || field.form !== form) {
        continue;
      }
      typed += isTyped(field) ? 1 : 0;
      // Enter goes through the form's first button, which can change where and how it is sent.
      if (field instanceof HTMLInputElement && field.type === "file") {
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
    const type = element instanceof HTMLInputElement ? element.type : null;
    if ((type !== "search" && type !== "text" && !(element instanceof HTMLTextAreaElement)) || isSecret(element)) {
      return false;
    }
    const roleIs = (node: Element, role: string): boolean =>
      (attribute(node, "role") ?? "").trim().toLowerCase().split(/\s+/u)[0] === role;
    let marked = type === "search" || roleIs(element, "searchbox");
    if (!marked) {
      for (const node of around(element)) {
        marked ||= roleIs(node, "search") || (node instanceof HTMLElement && nameOf(node) === "search");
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
    if (!(element instanceof HTMLElement) || nameOf(element) !== "summary" || !(parent instanceof HTMLDetailsElement)) {
      return false;
    }
    // Only the first summary opens its details.
    return Array.from(childNodesOf(parent)).find((node) => node instanceof HTMLElement && nameOf(node) === "summary") === element;
  };

  const tagOf = (element: Element): string => {
    const known = element instanceof HTMLElement || element instanceof SVGElement;
    return known ? nameOf(element) : "unknown";
  };

  const isCurrent = (node: Node): boolean => connected(node) && documentOf(node) === document;

  const CONTROLS =
    "a[href],area[href],button,input,select,textarea,summary,iframe,frame,object,embed,audio,video,[contenteditable]," +
    "[role=button i],[role=link i],[role=checkbox i],[role=radio i],[role=switch i],[role=tab i],[role=option i]," +
    "[role=menuitem i],[role=menuitemcheckbox i],[role=menuitemradio i],[role=slider i],[role=textbox i],[role=combobox i]";

  /** Whether a click that lands on `hit` is a click on `target`, and on no other control. */
  const accepts = (target: Element, hit: Node | null): boolean => {
    if (hit === null) {
      return false;
    }
    for (const node of around(hit)) {
      if (node === target) {
        return true;
      }
      if (node instanceof HTMLLabelElement) {
        return node.control === target;
      }
      if (matches(node, CONTROLS)) {
        return false;
      }
    }
    return false;
  };

  /** Events inside a closed shadow root are only seen on its host. */
  const isClosedHostOf = (target: Element, hit: EventTarget | null): boolean => {
    for (let node: Node | null = target; node !== null; node = parentOf(node)) {
      if (node instanceof ShadowRoot && node.mode === "closed" && node.host === hit) {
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

  const isEditable = (node: Node | null): node is HTMLElement => node instanceof HTMLElement && !isNative(node) && editable(node);

  const hasFocus = (element: Element): boolean => {
    const active = activeElement();
    if (active === element || isClosedHostOf(element, active)) {
      return true;
    }
    // The focus is on the outermost editable element.
    return isEditable(element) && isEditable(active) && Array.from(around(element)).includes(active);
  };

  const globals = globalThis as unknown as { chipperGuard?: () => GuardResult };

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
    field(element: Element): { readonly secret: boolean; readonly value: string } | null {
      if (!isCurrent(element)) {
        return null;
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

    viewport() {
      return { width: innerWidth, height: innerHeight, scrollX, scrollY, scale: devicePixelRatio };
    },

    place(element: Element): string {
      const box = Element.prototype.getBoundingClientRect.call(element);
      return `${String(Math.round(box.x + scrollX))},${String(Math.round(box.y + scrollY))}`;
    },

    accepts,

    disabled(element: Element): boolean {
      return matches(element, ":disabled");
    },

    label(element: Element): Element | null {
      return element instanceof HTMLInputElement ? (element.labels?.[0] ?? null) : null;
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

    /** The visible text of the document, open shadow roots included, field contents left out. */
    text(limit: number): { readonly text: string; readonly complete: boolean } {
      const SKIPPED = ["script", "style", "noscript", "template", "head", "input", "textarea", "select", "datalist", "iframe", "object", "embed"];
      const out: string[] = [];
      let size = 0;
      const root = rootElement(document);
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
        if (item instanceof Text) {
          const holder = parentNodeOf(item);
          const style = isElement(holder) ? getComputedStyle(holder) : null;
          if (style === null || style.visibility === "visible") {
            const data = style?.whiteSpace.startsWith("pre") === true ? item.data : item.data.replace(/\s+/gu, " ");
            out.push(data);
            size += data.length;
          }
          continue;
        }
        let children: Node[];
        let ends = "";
        if (isElement(item)) {
          const name = nameOf(item);
          const display = getComputedStyle(item).display;
          if (display === "none" || SKIPPED.includes(name)) {
            continue;
          }
          if (name === "br") {
            out.push("\n");
            continue;
          }
          if (display === "table-cell") {
            stack.push("\t");
          } else if (name === "text" || !/^(?:inline|contents|ruby)/u.test(display)) {
            ends = "\n";
          }
          const slotted = item instanceof HTMLSlotElement ? item.assignedNodes() : [];
          children = slotted.length > 0 ? slotted : Array.from(childNodesOf(shadowOf(item) ?? item));
        } else {
          children = [];
        }
        stack.push(ends);
        for (const child of children.reverse()) {
          stack.push(child);
        }
        stack.push(ends);
      }
      const text = out.join("").replace(/[^\S\n]*\n[^\S\n]*/gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
      return { text, complete: true };
    },

    /** Focuses a field and selects what it holds, ready to be replaced. */
    prepare(element: Element, text: string): Preparation {
      if (!isCurrent(element)) {
        return { error: "the element is gone" };
      }
      if (isSecret(element)) {
        return { error: "this field is secret: only the user may fill it" };
      }
      const field = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element : null;
      if (field === null && !isEditable(element)) {
        return { error: "the element is not a text field" };
      }
      if (field !== null && (field.readOnly || matches(field, ":disabled"))) {
        return { error: "the field cannot be edited" };
      }
      if (field instanceof HTMLInputElement && !TYPED.includes(field.type)) {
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
      if (!hasFocus(element) || isSecret(element)) {
        return { error: "the field did not take the focus" };
      }
      if (text === "") {
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only call that deletes as a user does
        Document.prototype.execCommand.call(document, "delete");
        return { done: true };
      }
      return { insert: field instanceof HTMLInputElement ? text.replace(/[\r\n]+/gu, " ") : text };
    },

    choose(element: Element, wanted: string): string | null {
      if (!isCurrent(element)) {
        return "the element is gone";
      }
      if (!(element instanceof HTMLSelectElement)) {
        return "the element is not a list of options: click it, then click an option";
      }
      if (isSecret(element)) {
        return "this field is secret: only the user may fill it";
      }
      if (matches(element, ":disabled")) {
        return "the list cannot be changed";
      }
      const found = Array.from(element.options).filter((option) => option.label.trim() === wanted.trim() || option.value === wanted);
      const [option] = found;
      if (option === undefined || found.length > 1) {
        return option === undefined ? "the list has no such option" : "several options match";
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
     * page's elements get it: the page may move another control under the pointer, or the focus,
     * after our checks. `target` is null in the frames that must receive nothing; `page` lets
     * events through that no element has the focus for.
     */
    guard(target: Element | null, types: readonly string[], page: boolean): void {
      globals.chipperGuard?.();
      let first: GuardResult = "none";
      const pointer = types.includes("mousedown");
      const watch = (event: Event): void => {
        if (!event.isTrusted) {
          return;
        }
        const hit = event.composedPath()[0] ?? null;
        const node = hit instanceof Node ? hit : null;
        let ok: boolean;
        if (target === null) {
          ok = page && (node === null || node === document || node === bodyOf(document) || node === rootElement(document));
        } else if (pointer) {
          // A press on the target released on it clicks it; the common ancestor is not another control.
          ok = accepts(target, node) || isClosedHostOf(target, hit);
        } else {
          ok = node === target || isClosedHostOf(target, hit) || (isEditable(target) && node !== null && isEditable(node) && hasFocus(target));
        }
        if (first === "none") {
          first = ok ? "hit" : "stray";
        }
        if (!ok) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      };
      for (const type of types) {
        addEventListener(type, watch, { capture: true, passive: false });
      }
      globals.chipperGuard = () => {
        for (const type of types) {
          removeEventListener(type, watch, { capture: true });
        }
        delete globals.chipperGuard;
        return first;
      };
    },

    release(): GuardResult {
      return globals.chipperGuard?.() ?? "none";
    },

    /** Makes a field unreadable in a picture. Inline and important: page styles cannot win. */
    mask(element: Element): string | null {
      if (!(element instanceof HTMLElement)) {
        return null;
      }
      const { style } = element;
      const before = style.cssText;
      style.setProperty("transition", "none", "important");
      style.setProperty("filter", "contrast(0) blur(6px)", "important");
      return before;
    },

    unmask(element: Element, before: string): void {
      if (element instanceof HTMLElement) {
        element.style.cssText = before;
      }
    },
  };
}
/* eslint-enable */

/** The operations the driver may run in a page. */
export type PageOperations = ReturnType<typeof pageLibrary>;

/** The text of a function that runs `operation`; its arguments travel beside it, never in it. */
export function operationSource(operation: keyof PageOperations): string {
  return `function(...args){if(this!==document)throw new Error("stale");return (${pageLibrary.toString()})().${operation}(...args)}`;
}
