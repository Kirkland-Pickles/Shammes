import { $, $$ } from './dom.ts';
import type { GameRow, LibraryView } from './types.ts';
import { savePatch } from './config.ts';
import { handleAction } from './feedback.ts';
import { S, libraryView } from './state.ts';
import { missingShortcuts, reviewCandidates } from './review.ts';

const scopes = { library: 'all', desktop: 'all' };

export function clearScope(view: keyof typeof scopes) {
  scopes[view] = 'all';
}

export function collectionRows<T extends GameRow>(view: keyof typeof scopes, rows: T[]) {
  const scope = scopes[view];
  if (scope === 'all') return rows;
  const matches = new Set<GameRow>(scope === 'ready' ? reviewCandidates(view) : missingShortcuts(view));
  return rows.filter(row => matches.has(row));
}

export function updateScopes(view: LibraryView, ready: number, missing: number) {
  $('#collection-filter').hidden = $('#layout').hidden = view === 'wallpaper';
  if (view === 'wallpaper') return;
  for (const button of $$('#collection-filter button')) {
    const scope = button.dataset.scope;
    button.setAttribute('aria-pressed', String(scope === scopes[view]));
    if (scope === 'all') continue;
    const count = scope === 'ready' ? ready : missing;
    button.hidden = !count && scope !== scopes[view];
    button.textContent = scope === 'ready' ? `${count} ready to apply`
      : `${count} missing shortcut${count === 1 ? '' : 's'}`;
  }
}

function firstVisible(list: HTMLElement) {
  const top = list.getBoundingClientRect().top;
  for (const item of list.children) if (item.getBoundingClientRect().bottom > top) return item;
}

export function wireCollection(render: () => void) {
  for (const button of $$('#collection-filter button')) button.onclick = () => {
    const view = libraryView();
    if (view === 'wallpaper') return;
    scopes[view] = scopes[view] === button.dataset.scope ? 'all' : button.dataset.scope;
    render();
  };
  for (const input of $$<HTMLInputElement>('#filter, #desktop-filter')) input.onkeydown = event => {
    if (event.isComposing || !['Enter', 'ArrowDown'].includes(event.key)) return;
    const first = $('.page.on .game-open');
    if (!first || first.closest('[inert]')) return;
    event.preventDefault();
    if (event.key === 'Enter') first.click();
    else first.focus();
  };
  for (const list of $$('.game-list')) list.onkeydown = event => {
    if (event.altKey || event.ctrlKey || !event.key.startsWith('Arrow')) return;
    const target = event.target as HTMLElement;
    const card = target.closest('li.game-card-row');
    if (!card) return;
    const columns = getComputedStyle(list).gridTemplateColumns.split(' ').length;
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[event.key];
    const index = Array.prototype.indexOf.call(list.children, card);
    const next = list.children[index + step];
    if (!next) return;
    event.preventDefault();
    next.querySelector<HTMLElement>(target.matches('.game-name') ? '.game-name' : '.game-open').focus();
  };
  const layouts = $$('#layout button');
  function setLayout(layout: string) {
    const collection = $('#collection');
    if (collection.dataset.layout === layout) return;
    const list = $('.page.on .game-list');
    const anchor = list?.scrollTop ? firstVisible(list) : null;
    collection.dataset.layout = layout;
    if (anchor) anchor.scrollIntoView({ block: 'start' });
    for (const button of layouts) button.setAttribute('aria-pressed', String(button.dataset.layout === layout));
  }
  setLayout(S.cfg.library_layout === 'list' ? 'list' : 'grid');
  for (const button of layouts) button.onclick = handleAction('Change layout', async () => {
    const layout = button.dataset.layout === 'list' ? 'list' : 'grid';
    setLayout(layout);
    try { await savePatch({ library_layout: layout }); }
    finally { setLayout(S.cfg.library_layout); }
  });
  document.addEventListener('keydown', event => {
    if (!event.ctrlKey || !['k', 'f'].includes(event.key.toLowerCase()) || $('dialog[open], #preferences[open], #confirm-overlay, #art-overlay:not([hidden])')) return;
    event.preventDefault();
    $<HTMLInputElement>('#page-nav .search-wrap:not([hidden]) input').select();
  });
}
