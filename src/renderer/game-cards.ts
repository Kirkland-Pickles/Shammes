import { $, esc } from './dom.ts';
import { S } from './state.ts';
import type { GameRow } from './types.ts';
import { cardCoverSource } from './steam-library.ts';
import { desktopCardCoverSource } from './windows-view.ts';

function initials(name: string) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? `${parts[0][0]}${parts[1][0]}` : (parts[0] || '?').slice(0, 2)).toUpperCase();
}

export const gameNames = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

const waiting = new Set<GameCard>();
let active = 0;
function drainCovers() {
  for (const card of waiting) {
    if (active === 4) break;
    waiting.delete(card);
    if (!card.isConnected) continue;
    (card.gameRow.source === 'desktop' ? S.desktop : S).coverObserver.unobserve(card);
    active++;
    loadCardCover(card.gameRow, card).finally(() => { active--; drainCovers(); });
  }
}

async function loadCardCover(row: GameRow, card: Element) {
  const image = $<HTMLImageElement>('.game-cover', card);
  const fallback = $('.cover-fallback', card);
  const token = image.dataset.coverToken;
  const cached = S.cardArtCache.get(token);
  const request = cached || (row.source === 'desktop' ? desktopCardCoverSource(row) : cardCoverSource(row));
  if (!cached) S.cardArtCache.set(token, request);
  let alternate: string;
  image.onload = () => {
    if (!image.isConnected || image.dataset.coverToken !== token) return;
    image.hidden = false;
    fallback.hidden = true;
  };
  image.onerror = () => {
    if (alternate && image.getAttribute('src') !== alternate) { image.src = alternate; alternate = null; return; }
    image.hidden = true;
    fallback.hidden = false;
    S.cardArtCache.delete(token);
    if (row.sgdbId) delete S.previewCache[row.sgdbId];
  };
  try {
    const source = await request;
    if (!image.isConnected || image.dataset.coverToken !== token) return;
    if (!source) { S.cardArtCache.delete(token); return; }
    alternate = typeof source === 'string' ? null : source.fallback;
    image.src = typeof source === 'string' ? source : source.src;
  } catch { S.cardArtCache.delete(token); }
}

export interface GameCard extends HTMLLIElement { gameRow: GameRow }

export function prepareCards(view: 'library' | 'desktop', visible: number, total: number) {
  const owner = view === 'library' ? S : S.desktop;
  const body = $<HTMLUListElement>(`#page-${view} .game-list`);
  body.replaceChildren();
  $(`#${view}-count`).textContent = visible === total ? `${total} game${total === 1 ? '' : 's'}` : `${visible} of ${total}`;
  owner.coverObserver?.disconnect();
  owner.coverObserver = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const card = entry.target as GameCard;
      if (entry.isIntersecting) waiting.add(card);
      else waiting.delete(card);
    }
    drainCovers();
  }, { root: body, rootMargin: '420px 0px' });
  return body;
}

export function addCard(body: HTMLUListElement, row: GameRow, key: string, token: string,
  source: string, [state, style]: string[], detail: string) {
  const desktop = row.source === 'desktop';
  const card = document.createElement('li') as GameCard;
  card.className = 'game-card-row';
  card.dataset.key = key;
  card.gameRow = row;
  const name = esc(row.display);
  card.innerHTML = `
    <button class="game-open" type="button" aria-label="Choose ${desktop ? 'icon' : 'artwork'} for ${name}">
      <div class="cover-wrap">
        <div class="cover-fallback">${esc(initials(row.display))}</div>
        <img class="game-cover${desktop ? ' desktop-cover' : ''}" data-cover-token="${esc(token)}" alt="" decoding="async" hidden>
      </div>
    </button>
    <div class="game-card-copy">
      <button class="game-name" type="button" aria-label="Manage ${name}" data-tip>${name}</button>
      <span class="game-meta"><span>${esc(source)}</span>${state ? `<span class="game-state ${style}">${esc(state)}</span>` : ''}</span>
      <span class="game-subtitle" data-tip>${esc(detail)}</span>
    </div>
  `;
  body.append(card);
  (desktop ? S.desktop : S).coverObserver.observe(card);
}
