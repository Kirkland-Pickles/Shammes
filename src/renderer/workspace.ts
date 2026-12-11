import { wireCollection } from './collection.ts';
import { ART_DIMENSIONS } from './art-filters.ts';
import type { Config, DesktopDestination, SteamRow } from './types.ts';
import { $, $$, folderKey } from './dom.ts';
import { S, libraryView } from './state.ts';
import { renderLog, renderStatus, toast, handleAction } from './feedback.ts';
import { savePatch } from './config.ts';
import { detectSteam, renderLibrarySetup, keyEntry, renderSources, openFolders } from './settings.ts';
import { updateHeaderActions, renderRows } from './steam-library.ts';
import { steamDraftScope } from './steam-drafts.ts';
import { loadLibrary, doRefresh } from './steam-refresh.ts';
import { doFindExecutables } from './launcher-search.ts';
import { refreshDesktop } from './windows-library.ts';
import { renderDesktop } from './windows-view.ts';
import { wallpaperBrowse, cancelWallpaperPreview, loadWallpapers } from './wallpaper.ts';
import { openReview, wireReview } from './review.ts';

export async function showLibrary(switching = false) {
  const view = libraryView();
  const desktop = view === 'desktop';
  const wallpaper = view === 'wallpaper';
  const load = desktop ? () => refreshDesktop(false) : loadLibrary;
  for (const group of $$('[data-for]')) group.hidden = group.dataset.for !== view;
  updateHeaderActions();
  renderStatus();
  $('#steam-shortcut-actions').hidden = view !== 'library';
  $('#add-folders').hidden = wallpaper;
  $('#open-wallpaper-filters').hidden = !wallpaper;
  const tabs = $('#desktop-destination');
  const destination = view === 'library' ? 'steam' : view;
  const buttons = $$('button', tabs);
  const previous = buttons.findIndex(button => button.getAttribute('aria-pressed') === 'true');
  const index = buttons.findIndex(button => button.dataset.destination === destination);
  buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
  $('#shortcut-location').value = S.cfg.desktop_destination || 'desktop';
  renderLibrarySetup();
  const next = $(`#page-${view}`);
  for (const page of $$('.page')) page.classList.toggle('on', page === next);
  tabs.style.setProperty('--tab-left', buttons[index].offsetLeft + 'px');
  tabs.style.setProperty('--tab-width', buttons[index].offsetWidth + 'px');
  if (switching && previous !== index) next.style.setProperty('--slide', index > previous ? '14px' : '-14px');
  renderLog();

  if (wallpaper) {
    if (!wallpaperBrowse.page && !wallpaperBrowse.loading) loadWallpapers(wallpaperBrowse.query);
    return;
  }
  cancelWallpaperPreview();
  if (!switching) {
    if (desktop) renderDesktop(); else renderRows();
  }
  await load();
}

// ---------------------------------------------------------- shared cards

export function wireWorkspace() {
  wireReview();
  $('#wallpaper-key-field').append(keyEntry('Wallhaven', 'https://wallhaven.cc/settings/account'));
  const resolutions = ['1920x1080', '2560x1440', '3840x2160', '2560x1080', '3440x1440', '5120x1440', ...ART_DIMENSIONS.hero];
  $('#wallpaper-resolutions').innerHTML = resolutions.map(size =>
    `<label class="check"><input type="radio" name="size" value="${size}">${size.replace('x', ' × ')}</label>`).join('');
  const results = $('.wallpaper-results');
  const nextPage = (retryFailed = false) => {
    if (libraryView() === 'wallpaper' && !wallpaperBrowse.loading) loadWallpapers(wallpaperBrowse.query, wallpaperBrowse.page + 1, retryFailed);
  };
  wallpaperBrowse.observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting) && !$('#wallpaper-end').hidden) nextPage();
  }, { root: results });
  $('#wallpaper-retry').onclick = () => nextPage(true);
  const reloadWallpapers = () => loadWallpapers($<HTMLInputElement>('#wallpaper-search input').value.trim());
  $('#wallpaper-wallhaven').onchange = $('#wallpaper-sgdb').onchange = reloadWallpapers;
  $('#wallpaper-filters').onchange = (event) => {
    const target = event.target as HTMLInputElement;
    if (target.value === 'nsfw' && target.name === 'purity' && $('#wallpaper-wallhaven').checked && !$<HTMLInputElement>('#wallpaper-key-field input').value.trim()) {
      $('#wallpaper-key-field').hidden = !target.checked;
      return;
    }
    reloadWallpapers();
  };
  $('#wallpaper-filter-form').onreset = () => queueMicrotask(reloadWallpapers);
  $('#wallpaper-filters').onclose = () => {
    const nsfw = $<HTMLInputElement>('#wallpaper-filter-form [value=nsfw]').checked;
    if ($('#wallpaper-sgdb').checked && S.cfg.api_key && nsfw !== wallpaperBrowse.purity?.includes('nsfw')) reloadWallpapers();
  };
  $('#wallpaper-search').onsubmit = $('#wallpaper-filters').onsubmit = event => { event.preventDefault(); reloadWallpapers(); };
  $('#btn-refresh').onclick = handleAction('Refresh', () => {
    if (libraryView() === 'wallpaper') return reloadWallpapers();
    return libraryView() === 'desktop' ? refreshDesktop() : doRefresh();
  });
  $('#btn-add').onclick = () => openReview(libraryView());
  const preferences = $('#preferences');
  preferences.addEventListener('toggle', handleAction('Check Steam accounts', async () => {
    if (!preferences.open || S.applyingSteam || S.loadingLibrary) return;
    const scope = steamDraftScope();
    await detectSteam();
    if (scope !== steamDraftScope()) {
      S.rows = [];
      if (libraryView() === 'library') await showLibrary();
    }
    renderLibrarySetup();
  }));
  wireCollection(() => libraryView() === 'desktop' ? renderDesktop() : renderRows());
  $('#add-folders').onclick = openFolders;
  $('#open-wallpaper-filters').onclick = () => {
    cancelWallpaperPreview();
    $('#wallpaper-filters').showModal();
  };
  $('#close-wallpaper-filters').onclick = () => $('#wallpaper-filters').close();
  $('#close-add').onclick = () => $('#page-add').close();
  $('#close-steam-setup').onclick = () => { $('#steam-setup').close(); handleAction('Refresh Steam', doRefresh)(); };
  $('#steam-setup').addEventListener('cancel', () => handleAction('Refresh Steam', doRefresh)());
  const picker = $('#desktop-destination');
  picker.onclick = event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-destination]');
    if (!button || button.getAttribute('aria-pressed') === 'true' || picker.inert) return;
    return handleAction('Change destination', async () => {
      picker.inert = $('#center').inert = true;
      S.artReturn = S.reviewReturn = null;
      try {
        await savePatch({ startup_library: button.dataset.destination as Config['startup_library'] });
        $('#center').inert = false;
        await showLibrary(true);
      } finally {
        picker.inert = $('#center').inert = false;
        if (document.activeElement === document.body) button.focus({ preventScroll: true });
      }
    })();
  };
  const location = $('#shortcut-location');
  location.onchange = handleAction('Change shortcut location', async () => {
    const destination = location.value as DesktopDestination;
    location.disabled = true;
    try {
      await savePatch({ desktop_destination: destination });
      S.artReturn = S.reviewReturn = null;
    } finally {
      location.value = S.cfg.desktop_destination || 'desktop';
      renderDesktop();
    }
  });
  for (const [id, depth] of [['add-single', 0], ['add-collection', 1]] as const) {
    $('#' + id).onclick = handleAction('Add games', async () => {
      const folder = await window.api.foldersBrowse();
      if (!folder) return;
      await savePatch({ games_roots: [...new Set([...(S.cfg.games_roots || []), folder])],
        folder_depths: { ...S.cfg.folder_depths, [folderKey(folder)]: depth } });
      renderSources();
      await showLibrary();
    });
  }
  let importRequest = 0;
  const dialog = $('#page-add');
  const sources = $('#library-import');
  dialog.addEventListener('close', () => { importRequest++; sources.inert = false; });
  for (const source of $$<HTMLButtonElement>('#library-import button')) {
    source.onclick = handleAction('Import games', async () => {
      const request = ++importRequest;
      const status = $('#import-status');
      sources.inert = true;
      status.textContent = `Looking for ${source.textContent} games…`;
      try {
        const [games, entries] = await Promise.all([window.api.findLibraryGames(source.value), window.api.steamRead()]);
        if (!dialog.open || request !== importRequest || libraryView() === 'desktop') return;
        const existing = new Set(entries.map(entry => entry.shortcutKey));
        const rows: SteamRow[] = games.filter(game => !existing.has(game.shortcutKey)).map(game => ({
          folder: `${source.value}://${game.id}`, display: game.displayName, exe: game.exePath, startDir: game.startDir,
          launchOptions: game.launchOptions, source: 'folder', art: {}, addOnly: true,
        }));
        if (!rows.length) { status.textContent = games.length ? 'These games are already in Steam.' : `No installed games found in ${source.textContent}.`; return; }
        if (S.loadingLibrary) await loadLibrary();
        if (!dialog.open || request !== importRequest || S.applyingSteam) return;
        dialog.close();
        openReview('library', rows);
      } catch (error) {
        if (request === importRequest) status.textContent = String(error.message || error);
      } finally {
        if (request === importRequest) sources.inert = false;
      }
    });
  }
  $('#find-overlooked').onclick = handleAction('Find missing games', async () => {
    if (!S.cfg.games_roots?.some(Boolean)) {
      toast('Add a game folder before searching for launchers.');
      return;
    }
    const desktop = libraryView() === 'desktop';
    $('#page-add').close();
    if (desktop) await refreshDesktop(false); else await loadLibrary();
    doFindExecutables();
  });
}
