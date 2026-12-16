import * as fs from 'fs';
import { writeFileAtomicSync } from './fsutil';

export interface Bookmark {
  title: string;
  url: string;
}

function isHttpUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export class Bookmarks {
  constructor(private readonly filePath: string) {}

  list(): Bookmark[] {
    return this.read().items;
  }

  /** `corrupt` is true when the file exists but is not valid JSON / not a list / has bad entries. */
  private read(): { items: Bookmark[]; corrupt: boolean } {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return { items: [], corrupt: false }; // missing (or unreadable)
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return { items: [], corrupt: true };
    }
    if (!Array.isArray(data)) return { items: [], corrupt: true };
    const items: Bookmark[] = [];
    for (const e of data) {
      if (e && typeof e === 'object' && typeof e.url === 'string' && typeof e.title === 'string') {
        items.push({ title: e.title, url: e.url });
      }
    }
    return { items, corrupt: items.length !== data.length };
  }

  add(title: string, url: string): void {
    if (!isHttpUrl(url)) return;
    const all = this.list();
    if (all.some((b) => b.url === url)) return;
    all.push({ title: title.trim() || url, url });
    this.save(all);
  }

  remove(url: string): void {
    const all = this.list();
    const next = all.filter((b) => b.url !== url);
    if (next.length !== all.length) this.save(next);
  }

  private save(all: Bookmark[]): void {
    // Never silently overwrite a file we could not understand: keep it as .bak first.
    if (this.read().corrupt) {
      try {
        fs.renameSync(this.filePath, this.filePath + '.bak');
      } catch {
        /* best effort */
      }
    }
    writeFileAtomicSync(this.filePath, JSON.stringify(all, null, 2));
  }
}
