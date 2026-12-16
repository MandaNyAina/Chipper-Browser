export function resolveInput(input: string): string {
  const v = input.trim();
  if (!v) return 'about:blank';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v) || /^(about|data|mailto|file):/i.test(v)) return v;
  if (/^localhost(:\d+)?([/?#].*)?$/i.test(v)) return 'http://' + v;
  if (!/\s/.test(v) && v.includes('.')) return 'https://' + v;
  return 'https://duckduckgo.com/?q=' + encodeURIComponent(v);
}
