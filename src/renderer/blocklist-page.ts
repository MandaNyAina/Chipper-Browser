// Wrapped in a function so this classic script adds no globals (chrome.ts shares the compilation).
(() => {
  interface Entry {
    pattern: string;
    enabled: boolean;
  }
  interface BlocklistApi {
    list(): Promise<Entry[]>;
    add(p: string): Promise<Entry[]>;
    remove(p: string): Promise<Entry[]>;
    setEnabled(p: string, enabled: boolean): Promise<Entry[]>;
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

  function render(entries: Entry[]): void {
    listEl.textContent = '';
    emptyEl.hidden = entries.length > 0;
    for (const entry of entries) {
      const li = document.createElement('li');
      if (!entry.enabled) li.className = 'off';
      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.checked = entry.enabled;
      toggle.title = 'Activer ou désactiver ce blocage';
      toggle.setAttribute('aria-label', 'Activer');
      toggle.addEventListener('change', () => {
        api!.setEnabled(entry.pattern, toggle.checked).then(render, () => showError('Action impossible.'));
      });
      const label = document.createElement('span');
      label.className = 'pattern';
      label.textContent = entry.pattern;
      const state = document.createElement('span');
      state.className = 'state';
      state.textContent = entry.enabled ? 'activé' : 'désactivé';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Retirer';
      btn.addEventListener('click', () => {
        api!.remove(entry.pattern).then(render, () => showError('Action impossible.'));
      });
      li.append(toggle, label, state, btn);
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
