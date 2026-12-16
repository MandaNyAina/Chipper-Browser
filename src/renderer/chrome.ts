interface TabInfo {
  id: number;
  title: string;
  url: string;
  active: boolean;
}

interface ShiperApi {
  newTab(): void;
  closeTab(id: number): void;
  activateTab(id: number): void;
  navigate(id: number, input: string): void;
  goBack(id: number): void;
  goForward(id: number): void;
  reload(id: number): void;
  toggleOsFullscreen(): void;
  onTabs(cb: (tabs: TabInfo[]) => void): void;
  onFocusAddress(cb: () => void): void;
}

const api = (window as unknown as { shiper: ShiperApi }).shiper;
const tabsEl = document.getElementById('tabs') as HTMLDivElement;
const address = document.getElementById('address') as HTMLInputElement;
let activeId = -1;

function activeUrl(tabs: TabInfo[]): string {
  const url = tabs.find((t) => t.active)?.url ?? '';
  return url === 'about:blank' ? '' : url;
}

api.onTabs((tabs) => {
  const prev = activeId;
  activeId = tabs.find((t) => t.active)?.id ?? -1;
  tabsEl.textContent = '';
  for (const t of tabs) {
    const el = document.createElement('div');
    el.className = 'tab' + (t.active ? ' active' : '');
    const title = document.createElement('span');
    title.textContent = t.title;
    const close = document.createElement('button');
    close.textContent = '×';
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      api.closeTab(t.id);
    });
    el.append(title, close);
    el.addEventListener('click', () => api.activateTab(t.id));
    tabsEl.appendChild(el);
  }
  const plus = document.createElement('button');
  plus.id = 'plus';
  plus.textContent = '+';
  plus.addEventListener('click', () => api.newTab());
  tabsEl.appendChild(plus);
  if (document.activeElement !== address || prev !== activeId) address.value = activeUrl(tabs);
});

address.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && activeId !== -1) {
    api.navigate(activeId, address.value);
    address.blur();
  }
});
document.getElementById('back')!.addEventListener('click', () => api.goBack(activeId));
document.getElementById('forward')!.addEventListener('click', () => api.goForward(activeId));
document.getElementById('reload')!.addEventListener('click', () => api.reload(activeId));
document.getElementById('fullscreen')!.addEventListener('click', () => api.toggleOsFullscreen());
api.onFocusAddress(() => {
  address.focus();
  address.select();
});
