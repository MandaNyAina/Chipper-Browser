/**
 * The list under the address bar: the toolbar says what was typed and where the field is, the
 * rows are computed here from what the browser knows, and the list page only draws them and
 * reports a press as a row number. So a press can only load an address this module handed out.
 */

import { inlineCompletion, type KnownLinks, placement, suggest, SuggestList } from "../shared/suggest";

/** The view over the page that draws the list. */
export interface SuggestView {
  show(bounds: { x: number; y: number; width: number; height: number }): void;
  hide(): void;
  send(event: unknown): void;
}

export interface SuggestionsDeps {
  readonly history: { all(): KnownLinks["history"] };
  readonly bookmarks: { list(): KnownLinks["bookmarks"] };
  readonly isBlocked: (url: string) => boolean;
  readonly view: SuggestView;
  readonly windowWidth: () => number;
  /** Loads an address the user chose in the tab in front. */
  readonly load: (url: string) => void;
  /** Tells the toolbar the list is gone because a row was pressed. */
  readonly picked: () => void;
  readonly now: () => number;
}

export class Suggestions {
  private readonly list = new SuggestList();

  constructor(private readonly deps: SuggestionsDeps) {}

  /** The reply for the toolbar. Read at each keystroke, so nothing forgotten can come back. */
  suggest({ text, x, y, width }: { readonly text: string; readonly x: number; readonly y: number; readonly width: number }): string {
    const { history, bookmarks, isBlocked, view, windowWidth, now } = this.deps;
    const typed = text.trim();
    const items = suggest(typed, { history: history.all(), bookmarks: bookmarks.list() }, now(), isBlocked);
    this.list.show(items);
    const bounds = placement({ x, bottom: y, width }, items.length, windowWidth());
    if (bounds === null) {
      view.hide();
    } else {
      view.send({ type: "suggest.render", items, selected: null, query: typed });
      view.show(bounds);
    }
    return JSON.stringify({ items, completion: inlineCompletion(typed, items) });
  }

  select(index: number | null): void {
    if (this.list.select(index)) {
      this.deps.view.send({ type: "suggest.select", selected: this.list.selected });
    }
  }

  /** The field let go. The rows stay a moment: the press that took the focus may be on one. */
  hide(): void {
    this.list.hide(this.deps.now());
    this.deps.view.hide();
  }

  /** What was listed no longer holds (history forgotten, another tab): nothing of it can be picked. */
  close(): void {
    this.list.clear();
    this.deps.view.hide();
  }

  pick(index: number): void {
    const url = this.list.pick(index, this.deps.now());
    if (url !== null) {
      this.deps.view.hide();
      this.deps.picked();
      this.deps.load(url);
    }
  }
}
