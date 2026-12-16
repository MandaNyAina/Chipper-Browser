import * as fs from 'fs';
import * as path from 'path';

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
    let data: unknown;
    try {
      data = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch {
      return []; // missing or corrupt file
    }
    if (!Array.isArray(data)) return [];
    const out: Bookmark[] = [];
    for (const e of data) {
      if (e && typeof e === 'object' && typeof e.url === 'string' && typeof e.title === 'string') {
        out.push({ title: e.title, url: e.url });
      }
    }
    return out;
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
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(all, null, 2));
  }
}
