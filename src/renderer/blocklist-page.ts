// Wrapped in a function so this classic script adds no globals (chrome.ts shares the compilation).
(() => {
  interface BlocklistApi {
    list(): Promise<string[]>;
    add(p: string): Promise<string[]>;
    remove(p: string): Promise<string[]>;
  }
  const api = (window as unknown as { shiperBlocklist?: BlocklistApi }).shiperBlocklist;
  const listEl = document.getElementById('list') as HTMLUListElement;
  const emptyEl = document.getElementById('empty') as HTMLParagraphElement;
  const errorEl = document.getElementById('error') as HTMLParagraphElement;
  const form = document.getElementById('form') as HTMLFormElement;
  const input = document.getElementById('input') as HTMLInputElement;

  function showError(msg: string): void {
    errorEl.textContent = msg;
    errorEl.hidden = msg === '';
  }

  function render(patterns: string[]): void {
    listEl.textContent = '';
    emptyEl.hidden = patterns.length > 0;
    for (const p of patterns) {
      const li = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = p;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Retirer';
      btn.addEventListener('click', () => {
        api!.remove(p).then(render, () => showError('Action impossible.'));
      });
      li.append(label, btn);
      listEl.appendChild(li);
    }
  }

  if (!api) {
    showError('Cette page n’est pas disponible dans cet onglet.');
    form.hidden = true;
    return;
  }
  api.list().then(render, () => showError('Impossible de charger la liste.'));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = input.value.trim();
    if (!v) return;
    showError('');
    api.add(v).then(
      (l) => {
        input.value = '';
        render(l);
      },
      () => showError('Ajout impossible.'),
    );
  });
})();
