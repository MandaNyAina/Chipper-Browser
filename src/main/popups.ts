import { isBlockedUrl } from './blocklist';

export function decideOpen(url: string, patterns: string[]): 'deny' | 'open-tab' {
  return isBlockedUrl(url, patterns) ? 'deny' : 'open-tab';
}

export function shouldCloseTab(currentUrl: string, patterns: string[]): boolean {
  return isBlockedUrl(currentUrl, patterns);
}
