type Controls = HTMLElementTagNameMap
  & Record<'#update-available' | '#add-folders' | '#open-wallpaper-filters' | '#theme-cycle' | '#review-back' | '#review-apply' | '#wallpaper-cancel' | '#wallpaper-apply' | '#update-close' | '#update-release' | '#update-install' | '#close-wallpaper-filters' | '#close-add' | '#add-single' | '#add-collection' | '#find-overlooked' | '#close-steam-setup' | '#btn-refresh' | '#btn-add' | '#wallpaper-retry' | '#btn-prune' | '#btn-clear' | '#dock-toggle' | '#art-key-settings' | '#art-search' | '#art-filter-reset' | '#art-logo-reset' | '#art-find-for-me' | '#art-random' | '#d-browse' | '#d-open' | '#btn-remove' | '#art-preview-back' | '#art-preview-zoom' | '#art-preview-wallpaper' | '#art-url-cancel' | '#art-url' | '#art-file' | '#art-clear' | '#art-view-full' | '#art-cancel' | '#art-save' | '#art-more', HTMLElementTagNameMap['button']>
  & Record<'#page-review' | '#wallpaper-options' | '#update-dialog' | '#wallpaper-filters' | '#page-add' | '#steam-setup', HTMLElementTagNameMap['dialog']>
  & Record<'#wallpaper-form' | '#wallpaper-filter-form' | '#wallpaper-key-field' | '#wallpaper-search' | '#art-url-entry', HTMLElementTagNameMap['form']>
  & Record<'#source-filter' | '#hide-owned' | '#filter' | '#desktop-hide' | '#desktop-filter' | '#wallpaper-wallhaven' | '#wallpaper-sgdb' | '#art-q' | '#art-id' | '#art-logo-anchor' | '#d-name' | '#d-startdir' | '#d-args' | '#art-url-input', HTMLElementTagNameMap['input']>
  & Record<'#shortcut-location' | '#art-games' | '#d-exe-pick' | '#desktop-exe', HTMLElementTagNameMap['select']>
  & Record<'#preferences' | '#art-filters' | '#steam-launch-settings', HTMLElementTagNameMap['details']>
  & Record<'#art-preview-image', HTMLElementTagNameMap['img']>
  & Record<'#update-progress', HTMLElementTagNameMap['progress']>;

export function $<K extends keyof Controls>(selector: K, root?: ParentNode): Controls[K];
export function $<E extends Element = HTMLElement>(selector: string, root?: ParentNode): E;
export function $(selector: string, root: ParentNode = document) { return root.querySelector(selector); }

export const $$ = <E extends Element = HTMLElement>(selector: string, root: ParentNode = document) =>
  [...root.querySelectorAll<E>(selector)];
export const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fmtMB = (b: number) => (b >= 1024 * 1024 * 1024 ? `${(b / 1073741824).toFixed(1)} GB`
  : `${Math.max(1, Math.round(b / 1048576))} MB`);
export const baseName = (p: unknown) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
export const folderKey = (p: unknown) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
export function parentDir(p: unknown) {
  const value = String(p || '').replace(/[\\/]+$/, '');
  const cut = Math.max(value.lastIndexOf('\\'), value.lastIndexOf('/'));
  if (cut < 0) return '';
  return cut === 2 && /^[a-z]:/i.test(value) ? value.slice(0, 3) : value.slice(0, cut);
}

export function renderChoiceList(pick: HTMLSelectElement) {
  const list = pick.nextElementSibling as HTMLElement;
  const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.index : null;
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', pick.getAttribute('aria-label'));
  list.innerHTML = [...pick.options].map((option, index) => `<button type="button" data-index="${index}" aria-pressed="${option.selected}" tabindex="${option.selected || pick.selectedIndex < 0 && index === 0 ? 0 : -1}" ${option.title && option.title !== option.textContent ? `data-tip="${esc(option.title)}"` : ''}>${esc(option.textContent)}</button>`).join('');
  list.onclick = event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-index]');
    if (!button) return;
    const index = Number(button.dataset.index);
    const changed = index !== pick.selectedIndex;
    pick.selectedIndex = index;
    const choices = pick.closest<HTMLDetailsElement>('.launcher-candidates');
    if (choices) {
      choices.open = false;
      $('summary', choices).focus();
    }
    if (changed) pick.dispatchEvent(new Event('change', { bubbles: true }));
  };
  list.onkeydown = event => {
    const buttons = [...list.querySelectorAll<HTMLButtonElement>('button')];
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const to = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: buttons.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = buttons[Math.min(buttons.length - 1, Math.max(0, to))];
    buttons[index].tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  };
  if (focused != null && list.children[Number(focused)]) {
    (list.children[Number(focused)] as HTMLElement).focus({ preventScroll: true });
  }
}

export function updateLauncherChoice(pick: HTMLSelectElement) {
  const choices = pick.closest<HTMLDetailsElement>('.launcher-candidates');
  const summary = $('summary', choices);
  const multiple = pick.options.length > 1;
  $('span', summary).textContent = pick.selectedOptions[0]?.textContent || 'No launcher selected';
  summary.dataset.tip = pick.value;
  summary.tabIndex = multiple ? 0 : -1;
  summary.onclick = multiple ? null : event => event.preventDefault();
  choices.classList.toggle('has-alternatives', multiple);
  if (!multiple) choices.open = false;
  renderChoiceList(pick);
}
