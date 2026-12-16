import * as path from 'path';
import { fileURLToPath } from 'url';

/**
 * True when `url` is the toolbar page (our own file:// index.html). Compared as file paths,
 * decoded, so `%20` vs a literal space (packaged "Shiper Browser.app") cannot cause a mismatch;
 * query and hash are ignored.
 */
export function isToolbarUrl(url: string, toolbarPath: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'file:' || (u.hostname !== '' && u.hostname !== 'localhost')) return false;
    return path.normalize(fileURLToPath(u)) === path.normalize(toolbarPath);
  } catch {
    return false;
  }
}
