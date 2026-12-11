import { pendingArtwork } from './identity.ts';
import { desktopEditFields } from './windows-library.ts';
import type { ArtworkTab, GameRow, PickerState } from './types.ts';
import { $, $$, folderKey } from './dom.ts';
import { S } from './state.ts';
import { log, toast } from './feedback.ts';
import { savePatch } from './config.ts';
import { coverToken, renderRows, rowKey, renderSteamGameSettings } from './steam-library.ts';
import { saveSteamDrafts } from './steam-drafts.ts';
import { rowPayload } from './steam-apply.ts';
import { saveDesktopDraft } from './windows-library.ts';
import { renderDesktop, renderDesktopGameSettings } from './windows-view.ts';
import { renderArtFilters } from './art-filters.ts';
import type { ArtworkCell } from './art-choices.ts';
import { loadArtTabs, isPicked, artSearch } from './art-choices.ts';
import { steamLauncherChanged, saveSteamLauncher } from './steam-launcher.ts';
import { reviewCandidates } from './review.ts';

export const ART_TABS: [Exclude<ArtworkTab, 'manage'>, string][] = [['grid', 'Cover'], ['wide', 'Wide cover'], ['hero', 'Background'], ['logo', 'Logo'], ['icon', 'Icon']];
export const ART_PAGE_SIZE = 30;
export const modalTabs = (): [ArtworkTab, string][] => S.modal?.row.source === 'desktop' ? [['icon', 'Icon'], ['manage', 'Manage']] : [...ART_TABS, ['manage', 'Manage']];
let artModalMotion = 0;

function animateArtModal(open: boolean) {
  const overlay = $('#art-overlay');
  const modal = $('#art-modal');
  const motion = ++artModalMotion;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const opacity = overlay.hidden || reduced ? 0 : getComputedStyle(overlay).opacity;
  const transform = overlay.hidden || reduced ? 'scale(.94)' : getComputedStyle(modal).transform;
  overlay.getAnimations({ subtree: true }).forEach(animation => animation.cancel());
  overlay.inert = !open;
  if (reduced) {
    overlay.hidden = !open;
    return;
  }
  overlay.hidden = false;
  const card = S.modal?.returnFocus?.closest('.game-card-row')?.getBoundingClientRect();
  if (open) modal.style.transformOrigin = card
    ? `${100 * (card.left + card.width / 2) / innerWidth}% ${100 * (card.top + card.height / 2) / innerHeight}%`
    : 'center';
  const duration = open ? 250 : 165;
  const options: KeyframeAnimationOptions = { duration, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'both' };
  const animations = [
    overlay.animate([{ opacity }, { opacity: open ? 1 : 0 }], options),
    modal.animate([{ transform }, { transform: open ? 'none' : 'scale(.965)' }], options),
  ];
  const finished = Promise.allSettled(animations.map(animation => animation.finished));
  let timer: ReturnType<typeof setTimeout>;
  const fallback = new Promise((resolve) => { timer = setTimeout(resolve, duration + 250); });
  finished.then(() => clearTimeout(timer));
  Promise.race([finished, fallback]).then(() => {
    if (motion !== artModalMotion) return;
    overlay.hidden = !open;
    animations.forEach(animation => animation.cancel());
  });
}

export async function openArtModal(row: GameRow, focusKind?: ArtworkTab) {
  if (S.modal || S.applyingSteam || S.desktop.busy) return;
  S.artReturn = S.reviewReturn = null;
  S.modal = {
    row, tab: focusKind || 'grid',
    returnFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null,
    sgdbId: row.sgdbId || null,
    steamId: row.source === 'steam' ? row.steamAppid : null,
    cache: {},           // `${sgdbId}:${kind}` -> items
    current: {},
    stock: {},
    sel: { ...(row.art || {}) },
    initialLogoPosition: row.source === 'desktop' ? undefined : row.logoPosition,
    finderClicks: 0,
    typeFilters: {},
    games: [],
  };
  $('#art-filters').open = false;
  $('#art-title').textContent = row.display;
  $('.thumbScroll').scrollTop = 0;
  const desktop = row.source === 'desktop';
  $('#art-finder').hidden = !S.cfg.api_key;
  $('#art-find-for-me').disabled = $('#art-random').disabled = false;
  $('#art-find-for-me').textContent = desktop ? 'Find missing icon' : 'Find missing artwork';
  $('#steam-game-settings').hidden = desktop;
  $('#desktop-game-settings').hidden = !desktop;
  $('#game-settings-title').textContent = row.source === 'steam' ? 'Game actions' : 'Shortcut settings';
  if (desktop) renderDesktopGameSettings(row);
  else {
    renderSteamGameSettings(row);
    $<HTMLDetailsElement>('#steam-game-settings .launcher-editor').open = true;
  }
  const keyless = !S.cfg.api_key;
  $('.art-id-advanced').hidden = keyless;
  $('#art-q').placeholder = keyless ? 'Search Steam' : 'Search SteamGridDB';
  $('#art-q').setAttribute('aria-label', keyless ? 'Search Steam' : 'Search SteamGridDB');
  $('#art-key-notice').hidden = !keyless;
  if (keyless) $('#art-key-notice-text').textContent = 'Search Steam for official artwork, or choose your own images.';
  $('#art-url').hidden = row.source === 'desktop';
  $('#art-clear').hidden = row.source === 'desktop';
  $('#art-q').value = row.query || row.display;
  $('#art-id').value = String(row.sgdbId || '');
  $('#art-matches').hidden = true;
  $('#art-games').innerHTML = '';
  for (const id of ['art-q', 'art-search', 'art-games', 'art-id']) $<HTMLInputElement>('#' + id).disabled = keyless && id === 'art-id';
  $('#art-url-entry').hidden = true;
  closeArtPreview();
  $('#art-grid').replaceChildren();
  renderArtTabs();
  renderArtFilters();
  animateArtModal(true);
  if (row.source !== 'desktop') {
    const m = S.modal;
    window.api.artLogoPosition(rowPayload(row)).then(position => {
      if (S.modal !== m || m.logoPosition !== undefined || row.logoPosition !== undefined) return;
      m.initialLogoPosition = position;
      renderLogoPosition();
    }).catch(e => log(`Logo position: ${e.message}`));
  }
  const focusTarget = S.modal.tab === 'manage' ? $('#game-settings-title') : $('#art-q');
  focusTarget.focus({ preventScroll: true });
  if (keyless || row.sgdbId) await loadArtTabs();
  else await Promise.all([loadArtTabs(), findInitialArtworkMatch(S.modal)]);
}

async function findInitialArtworkMatch(m: PickerState) {
  const row = m.row;
  if (row.source === 'steam') {
    const search = m.search;
    artStatus('Matching Steam AppID…');
    const game = await window.api.sgdbBySteam(row.steamAppid).catch((): null => null);
    if (S.modal !== m || m.search !== search) return;
    if (game) {
      m.sgdbId = game.id;
      m.games = [game];
      $('#art-id').value = String(game.id);
      await loadArtTabs();
    } else await artSearch();
  } else await artSearch();
}

export function artworkSelectionChanged(modal: PickerState) {
  return modal.sgdbId !== (modal.row.sgdbId || null)
    || JSON.stringify(modal.sel) !== JSON.stringify(modal.row.art || {});
}

export async function closeArtModal(save: boolean, remind = false) {
  const m = S.modal;
  if (!m || m.applying) return;
  if (save && m.row.source !== 'desktop') {
    m.applying = true;
    $('#art-modal').inert = true;
    try {
      if (m.row.source !== 'steam' && (m.row.source === 'folder' || m.row.managed) && steamLauncherChanged(m.row) && !await saveSteamLauncher()) return;
      await saveSteamDrafts([{ ...m.row, art: m.sel,
        logoPosition: m.logoPosition !== undefined ? m.logoPosition : m.row.logoPosition,
        pendingArt: m.logoPosition !== undefined || m.row.logoPosition !== undefined || Object.keys(pendingArtwork(m.sel)).length > 0,
        sgdbId: m.sgdbId, sgdbName: m.games.find(game => game.id === m.sgdbId)?.name || m.row.sgdbName }]);
    } catch (error) {
      artStatus(`Choices could not be saved: ${error.message || error}`);
      return;
    } finally { m.applying = false; $('#art-modal').inert = false; }
  }
  if (save && m.row.source === 'desktop') {
    m.applying = true;
    $('#art-modal').inert = true;
    const match = m.games.find(game => game.id === m.sgdbId);
    const updated = { ...m.row, iconChoice: m.sel.icon || null, art: { ...m.sel }, sgdbId: m.sgdbId,
      ...(match && m.sgdbId !== m.row.sgdbId
        ? { display: m.renamedShortcut || m.matchSource === 'finder' ? m.row.display : match.name, sgdbName: match.name } : {}) };
    try { await saveDesktopDraft(m.row, updated); Object.assign(m.row, Object.fromEntries(([...desktopEditFields, 'art'] as const).map(key => [key, updated[key]])));  }
    catch (error) { artStatus(`Choices could not be saved: ${error.message || error}`); return; }
    finally { m.applying = false; $('#art-modal').inert = false; }
  }
  m.moreObserver?.disconnect();
  if (m.preview) closeArtPreview();
  $('#art-url-entry').hidden = true;
  S.modal = null;
  $('#game-settings').hidden = true;
  animateArtModal(false);
  if (save) {
    if (m.row.source === 'desktop') {
      renderDesktop();
      if (remind && reviewCandidates('desktop').length) toast('Ready to review');
      restoreArtFocus(m);
      return;
    }
    if (m.sgdbId && m.sgdbId !== m.row.sgdbId) {
      m.row.sgdbId = m.sgdbId;
      m.row.sgdbName = m.games.find((game) => game.id === m.sgdbId)?.name || '(picked)';
      S.cfg.sgdb_map[folderKey(m.row.folder)] = m.sgdbId;
      await savePatch({ sgdb_map: S.cfg.sgdb_map });
    }
    m.row.art = { ...m.sel };
    if (m.logoPosition !== undefined) { m.row.logoPosition = m.logoPosition; m.row.pendingArt = true; }
    m.row.pendingArt = m.row.logoPosition !== undefined || Object.keys(pendingArtwork(m.row.art)).length > 0;
    S.cardArtCache.delete(coverToken(m.row));
    renderRows();
    if (remind && reviewCandidates('library').length) toast('Ready to review');
    log(`'${m.row.display}': artwork selection updated.`);
  }
  restoreArtFocus(m);
}

export function renderLogoPosition() {
  const m = S.modal;
  $('#art-logo-position').hidden = !m || m.row.source === 'desktop' || m.tab !== 'logo';
  const position = m?.logoPosition !== undefined ? m.logoPosition : m?.initialLogoPosition;
  $('#art-logo-anchor').value = position?.pinnedPosition || 'BottomLeft';
  $$('[data-logo-anchor]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.logoAnchor === $('#art-logo-anchor').value)));
}

function restoreArtFocus(m: PickerState) {
  const target = m.returnFocus?.isConnected ? m.returnFocus
    : $$(m.row.source === 'desktop' ? '#desktop-games .game-card-row' : '#games .game-card-row')
      .find(card => card.dataset.key === (m.row.source === 'desktop' ? m.row.id : rowKey(m.row)))?.querySelector<HTMLButtonElement>('.game-open');
  if (target?.isConnected) target.focus({ preventScroll: true });
}

export function artStatus(t: string) { $('#art-status').textContent = t; }

export function renderArtTabs() {
  const m = S.modal;
  const host = $('#art-tabs');
  renderLogoPosition();
  $('#game-settings').hidden = m.tab !== 'manage';
  const tabs = modalTabs();
  const previous = host.querySelector('.on');
  const index = tabs.findIndex(([kind]) => kind === m.tab);
  if (previous && host.children[index] !== previous && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const dx = index > [...host.children].indexOf(previous) ? 10 : -10;
    $('.thumbScroll').animate([{ opacity: .6, transform: `translateX(${dx}px)` }, { opacity: 1, transform: 'none' }],
      { duration: 160, easing: 'cubic-bezier(.2,.75,.25,1)' });
  }
  host.innerHTML = '';
  for (const [kind, label] of tabs) {
    const b = document.createElement('button');
    b.className = `tab${m.tab === kind ? ' on' : ''}`;
    b.textContent = label;
    const picked = kind === 'manage' ? undefined : m.sel[kind];
    if (picked) {
      b.classList.add('has-choice');
      b.setAttribute('aria-label', `${label}, ${picked.reset ? 'restore default selected' : 'artwork selected'}`);
    }
    b.addEventListener('click', () => {
      const restoreFocus = document.activeElement === b;
      $('#art-url-entry').hidden = true;
      m.tab = kind;
      renderArtTabs();
      if (restoreFocus) $('.tab.on', host)?.focus({ preventScroll: true });
      renderArtFilters();
      loadArtTabs();
    });
    host.appendChild(b);
  }
  $$<ArtworkCell>('#art-grid .thumb').forEach((cell) => {
    const picked = isPicked(m.tab, cell._art);
    cell.classList.toggle('picked', picked);
    $('.thumb-select', cell)?.setAttribute('aria-pressed', String(picked));
  });
  const selected = m.tab === 'manage' ? undefined : m.sel[m.tab];
  $('#art-view-full').hidden = !(selected?.file || selected?.url);
}

export function closeArtPreview(restoreFocus = false) {
  const preview = S.modal?.preview;
  if (preview?.loader) preview.loader.removeAttribute('src');
  if (S.modal) S.modal.preview = null;
  if (restoreFocus && preview) S.modal.previewReturn = preview;
  const wallpaperOptions = $('#wallpaper-options');
  if (wallpaperOptions?.open) wallpaperOptions.close();
  $('#art-preview').hidden = true;
  $('#art-grid').hidden = false;
  $('#game-settings').hidden = S.modal?.tab !== 'manage';
  const image = $('#art-preview-image');
  image.classList.remove('loading');
  image.hidden = true;
  image.removeAttribute('src');
  if (preview) $('.thumbScroll').scrollTop = preview.galleryScroll;
  if (restoreFocus && preview?.trigger?.isConnected) {
    preview.trigger.focus({ preventScroll: true });
    preview.trigger.closest('.thumb')?.scrollIntoView({ block: 'nearest' });
  }
}
