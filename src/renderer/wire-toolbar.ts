import { wireHoverTips } from './hover-tip.ts';
import { $, $$, baseName, parentDir, renderChoiceList, updateLauncherChoice } from './dom.ts';
import { S, steamEditorRow } from './state.ts';
import { handleAction } from './feedback.ts';
import { savePatch, applyTheme } from './config.ts';
import { wireWorkspace } from './workspace.ts';
import { renderSettingsCards } from './settings.ts';
import type { GameCard } from './game-cards.ts';
import { renderRows } from './steam-library.ts';
import { doClear, doRemoveFromSteam, doPruneMissing } from './steam-apply.ts';
import { wireDesktop } from './windows-view.ts';
import { openArtModal, closeArtModal, renderLogoPosition, artStatus, renderArtTabs, closeArtPreview } from './art-dialog.ts';
import { openArtPreview, wireArtPreview } from './art-preview.ts';
import { openWallpaperOptions, wireWallpaperOptions } from './wallpaper.ts';
import { loadArtTabs, restoreArtKind, artSearch, artLoadId } from './art-choices.ts';
import { findArtworkForGame } from './art-finder.ts';
import { dismissTopPopup, moveNavigation } from './navigation.ts';

export function wireToolbar() {
  wireHoverTips();
  renderSettingsCards();
  $('#art-find-for-me').onclick = () => findArtworkForGame();
  $('#art-random').onclick = () => findArtworkForGame(true);
  document.addEventListener('click', event => {
    for (const menu of $$<HTMLDetailsElement>('#preferences[open], #art-filters[open]')) {
      if (!menu.contains(event.target as Node) && !(menu.id === 'preferences' && (event.target as HTMLElement).closest('[data-setup=key], #art-key-settings'))) menu.open = false;
    }
    if (!$('#art-matches').contains(event.target as Node)) $('#art-matches').hidden = true;
  });
  wireWorkspace();
  wireDesktop();
  $('#theme-cycle').onclick = handleAction('Theme change', async () => {
    await savePatch({ theme: document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark' });
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  const dock = $('#bottomdock');
  const dockToggle = $('#dock-toggle');
  dockToggle.addEventListener('click', () => {
    const collapsed = dock.classList.toggle('collapsed');
    dockToggle.setAttribute('aria-expanded', String(!collapsed));
    dockToggle.textContent = collapsed ? 'Show log' : 'Hide log';
  });
  $('#btn-remove').addEventListener('click', handleAction('Shortcut removal', doRemoveFromSteam));
  $('#btn-prune').addEventListener('click', handleAction('Prune', doPruneMissing));
  $('#btn-clear').addEventListener('click', handleAction('Clear', doClear));
  $('#hide-owned').addEventListener('change', (e) => {
    S.hideOwned = (e.target as HTMLInputElement).checked;
    renderRows();
  });
  $('#filter').addEventListener('input', (e) => { S.filter = (e.target as HTMLInputElement | HTMLSelectElement).value; renderRows(); });
  $('#source-filter').addEventListener('change', (e) => { S.nonSteamOnly = (e.target as HTMLInputElement).checked; renderRows(); });
  for (const list of $$('.game-list')) list.onclick = event => {
    const target = event.target as HTMLElement;
    const row = target.closest<GameCard>('.game-card-row')?.gameRow;
    if (!row) return;
    const artwork = row.source === 'desktop' ? 'icon' : 'grid';
    openArtModal(row, target.closest('.game-open') ? artwork : 'manage');
  };
  $('#d-exe-pick').addEventListener('change', e => updateLauncherChoice(e.target as HTMLSelectElement));
  $('#d-browse').addEventListener('click', async () => {
    const r = steamEditorRow();
    const p = await window.api.filesPickExe(r ? (r.fromExecutableSearch ? r.startDir : r.folder) : null);
    if (p) {
      const pick = $('#d-exe-pick');
      if (![...pick.options].some((o) => o.value === p)) {
        const o = document.createElement('option');
        o.value = p;
        o.textContent = baseName(p);
        pick.appendChild(o);
      }
      pick.value = p;
      updateLauncherChoice(pick);
    }
  });
  $('#d-open').addEventListener('click', () => {
    const r = steamEditorRow();
    if (!r) return;
    const folder = r.source === 'steam' ? r.startDir
      : r.source === 'shortcut' || r.fromExecutableSearch ? (r.startDir || parentDir(r.exe)) : r.folder;
    if (folder) window.api.shellOpen(folder);
  });
  // modal
  $('#art-search').addEventListener('click', () => artSearch(true));
  $('#art-q').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.repeat) return;
    e.preventDefault();
    $('#art-search').click();
  });
  const artId = $('#art-id');
  let artIdTimer: ReturnType<typeof setTimeout>;
  artId.addEventListener('input', () => {
    clearTimeout(artIdTimer);
    const modal = S.modal;
    if (!modal) return;
    const search = modal.search = (modal.search || 0) + 1;
    artIdTimer = setTimeout(() => {
      if (S.modal === modal && modal.search === search) artLoadId();
    }, 450);
  });
  artId.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    clearTimeout(artIdTimer);
    artLoadId();
  });
  $('#art-view-full').addEventListener('click', e => {
    const m = S.modal;
    if (m && m.tab !== 'manage') openArtPreview(m.sel[m.tab], e.currentTarget as HTMLElement);
  });
  wireArtPreview();
  $('#art-preview-wallpaper').onclick = () => openWallpaperOptions(S.modal?.preview);
  wireWallpaperOptions();
  const artGames = $('#art-games');
  artGames.addEventListener('change', async (e) => {
    const m = S.modal;
    const g = m?.games?.find((x) => String(x.id) === (e.target as HTMLSelectElement).value);
    if (g) {
      renderChoiceList(artGames);
      m.search = (m.search || 0) + 1;
      if (!S.cfg.api_key) { m.stock = {}; m.steamId = g.id; await loadArtTabs(); return; }
      m.matchSource = 'manual';
      m.sgdbId = g.id;
      $('#art-id').value = String(g.id);
      await loadArtTabs();
    }
  });
  const dismissMatches = () => {
    $('#art-matches').hidden = true;
    $('#art-search').focus();
  };
  artGames.nextElementSibling.addEventListener('click', event => {
    if ((event.target as HTMLElement).closest('button[data-index]')) dismissMatches();
  });
  $('#art-url').addEventListener('click', () => {
    const m = S.modal;
    if (!m || m.tab === 'manage') return;
    const selected = m.sel[m.tab];
    $('#art-url-input').value = selected?.custom ? selected.url || '' : '';
    $('#art-url-entry').hidden = false;
    $('#art-url-input').focus();
  });
  $('#art-url-cancel').addEventListener('click', () => { $('#art-url-entry').hidden = true; });
  $('#art-url-entry').addEventListener('submit', (e) => {
    e.preventDefault();
    const m = S.modal;
    const url = $('#art-url-input').value.trim();
    if (url && m && m.tab !== 'manage') {
      closeArtPreview();
      m.sel[m.tab] = { url, custom: true };
      renderArtTabs();
      artStatus(`${m.tab}: custom URL set.`);
    }
    $('#art-url-entry').hidden = true;
  });
  $('#art-file').addEventListener('click', handleAction('Artwork preview', async () => {
    const m = S.modal;
    if (!m || m.tab === 'manage') return;
    const kind = m.tab;
    const p = await (kind === 'icon' ? window.api.desktopPickIcon() : window.api.filesPickImage());
    if (p) {
      if (S.modal !== m || m.tab !== kind) return;
      closeArtPreview();
      m.sel[kind] = { file: p, custom: true };
      renderArtTabs();
      artStatus(`${kind}: local file set.`);
      await openArtPreview(m.sel[kind]);
    }
  }));
  $('#art-clear').addEventListener('click', () => {
    restoreArtKind(S.modal.tab);
    closeArtPreview();
  });
  $('#art-cancel').addEventListener('click', () => closeArtModal(false));
  $('#art-save').addEventListener('click', () => closeArtModal(true, true));
  $('#art-key-settings').addEventListener('click', () => {
    closeArtModal(false);
    $('#preferences').open = true;
    $('#settings-cards [data-r="key"]')?.focus();
  });
  $$('[data-logo-anchor]').forEach(button => {
    button.onclick = () => {
      const input = $('#art-logo-anchor');
      input.value = button.dataset.logoAnchor;
      input.dispatchEvent(new Event('change'));
      renderLogoPosition();
    };
  });
  $('#art-logo-anchor').addEventListener('change', () => {
    S.modal.logoPosition = { pinnedPosition: $('#art-logo-anchor').value };
  });
  $('#art-logo-reset').addEventListener('click', () => { S.modal.logoPosition = null; renderLogoPosition(); });
  let artOverlayPressed = false;
  $('#art-overlay').addEventListener('mousedown', e => { artOverlayPressed = (e.target as HTMLElement).id === 'art-overlay'; });
  $('#art-overlay').addEventListener('click', e => {
    if (artOverlayPressed && (e.target as HTMLElement).id === 'art-overlay') closeArtModal(false);
    artOverlayPressed = false;
  });
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    if (S.exePicker) return;
    if ($('#wallpaper-options').open) return;
    if (e.key === 'Escape' && dismissTopPopup()) { e.preventDefault(); return; }
    if (S.modal && e.key === 'Tab') {
      const focusable = $$('#art-modal button:not(:disabled), #art-modal input:not(:disabled), #art-modal select:not(:disabled), #art-modal summary, #art-modal .preview-image-wrap')
        .filter((element) => element.tabIndex >= 0 && !element.closest('[hidden]') && element.getClientRects().length);
      const at = focusable.findIndex(element => element === document.activeElement);
      if (e.shiftKey && at <= 0) { e.preventDefault(); focusable.at(-1)?.focus(); }
      else if (!e.shiftKey && at === focusable.length - 1) { e.preventDefault(); focusable[0]?.focus(); }
    }
    if (e.key === 'Escape' && S.modal) {
      if (!$('#art-url-entry').hidden) $('#art-url-entry').hidden = true;
      else if (S.modal.preview) closeArtPreview(true);
      else closeArtModal(false);
    }
    if (e.altKey && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      moveNavigation(e.key === 'ArrowLeft' ? 'back' : 'fwd');
    }
  });
}
