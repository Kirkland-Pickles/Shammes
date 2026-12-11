import { addCard, gameNames, prepareCards } from './game-cards.ts';
import { collectionRows, clearScope, updateScopes } from './collection.ts';
import type { CoverSource, SteamRow } from './types.ts';
import { $, fmtMB, baseName, updateLauncherChoice } from './dom.ts';
import { S, libraryView } from './state.ts';
import { openFolders } from './settings.ts';
import { rowPayload, canRemoveSteamShortcut } from './steam-apply.ts';
import { reviewCandidates, missingShortcuts } from './review.ts';

const needsReview = (row: SteamRow) => row.source !== 'steam' && !row.sgdbId && row.idMethod === 'folder';

function visibleSteamRows() {
  const f = S.filter.trim().toLocaleLowerCase();
  return collectionRows('library', S.rows).filter((r) => {
    if (S.nonSteamOnly && r.source === 'steam') return false;
    if (f && !`${r.display} ${r.folder} ${r.exe || ''}`.toLocaleLowerCase().includes(f)) return false;
    // Hide-owned only trusts certain appids. Shortcut rows carry guesses,
    // so they never hide.
    if (S.hideOwned && r.source !== 'shortcut' && r.steamAppid != null && S.ownedAppids.has(r.steamAppid)) return false;
    return true;
  }).sort((a, b) => {
    const nameOrder = gameNames.compare(a.display, b.display);
    if (nameOrder) return nameOrder;
    return String(a.exe || a.folder).localeCompare(String(b.exe || b.folder), undefined, { sensitivity: 'base' });
  });
}

function cardSource(row: SteamRow) {
  if (row.source === 'steam') return 'Steam';
  if (row.source === 'shortcut') return 'Shortcut';
  return row.fromExecutableSearch ? 'Found launcher' : 'Game folder';
}

function cardSubtitle(row: SteamRow) {
  if (row.source === 'steam') return `Steam app ${row.steamAppid || ''}`.trim();
  const launcher = row.exe ? baseName(row.exe) : row.folderName || 'No launcher';
  return row.source === 'shortcut' && row.launchOptions ? `${launcher} · ${row.launchOptions}` : launcher;
}

function cardStatus(row: SteamRow) {
  if (row.pendingArt || row.pendingDetails) return ['Ready', 'pending'];
  if (row.error) return ['Issue', 'issue'];
  if (row.inSteam) return ['In Steam', ''];
  if (needsReview(row)) return ['Not matched', ''];
  return ['Not added', ''];
}

export function coverToken(row: SteamRow) {
  const art = row.art?.grid;
  return `${rowKey(row)}:${art?.appliedFile || art?.file || art?.id || art?.url || art?.thumb || 'current'}:${row.sgdbId || ''}`;
}

async function filePreview(file: string) {
  return window.api.artThumbnail(file).catch(() => window.api.artPreviewFile(file).catch((): null => null));
}

export async function cardCoverSource(row: SteamRow): Promise<CoverSource> {
  const art = row.art?.grid;
  const selected = async () => {
    const file = art?.appliedFile || art?.file;
    const local = file && await filePreview(file);
    if (local) return local;
    return art?.thumb ? { src: art.thumb, fallback: art.url } : art?.url;
  };
  if (art && !art.automatic) {
    const choice = await selected();
    if (choice) return choice;
  }
  const current = await window.api.artCurrent({ row: rowPayload(row), kind: 'grid', existsOnly: true }).catch((): null => null);
  if (current?.file) {
    const local = await filePreview(current.file);
    if (local) return local;
  }
  if (art?.automatic) {
    const choice = await selected();
    if (choice) return choice;
  }
  const appid = row.source === 'steam' ? row.steamAppid : null;
  const sgdbId = row.sgdbId || (row.source === 'steam' && S.cfg.api_key
    ? (await window.api.sgdbBySteam(row.steamAppid).catch((): null => null))?.id : null);
  if (sgdbId && S.previewCache[sgdbId]) return S.previewCache[sgdbId];
  const saved = await window.api.coverCacheGet({ sgdbId, appid }).catch((): null => null);
  if (!sgdbId || !S.cfg.api_key) return saved;
  const items = await window.api.artList({ sgdbId, kind: 'grid' }).catch((): [] => []);
  const preview = items[0]?.thumb || items[0]?.url || null;
  if (!preview) return saved;
  const source = { src: preview, fallback: items[0]?.url || null };
  S.previewCache[sgdbId] = source;
  window.api.coverCachePut({ sgdbId, appid, src: source.src, fallback: source.fallback }).catch(() => {});
  return source;
}

export function updateLibraryActions() {
  $('#btn-clear').disabled = S.applyingSteam || S.loadingLibrary || !S.rows.some(row => row.pendingArt || row.pendingDetails);
  if (libraryView() === 'library') updateHeaderActions();
}

export function updateHeaderActions() {
  const view = libraryView();
  const desktop = view === 'desktop';
  const busy = desktop ? S.desktop.busy : view === 'library' && (S.applyingSteam || S.loadingLibrary);
  const count = view === 'wallpaper' ? 0 : reviewCandidates(view).length;
  const missingCount = view === 'wallpaper' ? 0 : missingShortcuts(view).length;
  updateScopes(view, count, missingCount);
  const button = $('#btn-add');
  button.disabled = busy || (!count && !missingCount);
  $('#btn-refresh').disabled = busy;
  if (view === 'wallpaper') return;
  button.textContent = count ? `Review ${count} change${count === 1 ? '' : 's'}`
    : missingCount ? `Review ${missingCount} game${missingCount === 1 ? '' : 's'}` : 'Review changes';
}

export function renderEmptyLibrary(body: HTMLUListElement, message: string, action?: string, run?: () => void) {
  const content = document.createElement('li');
  content.className = 'empty-row list-empty';
  const copy = document.createElement('p');
  copy.textContent = message;
  content.append(copy);
  if (action) {
    const button = document.createElement('button');
    button.className = 'btn sm';
    button.textContent = action;
    button.addEventListener('click', (e) => { e.stopPropagation(); run(); });
    content.append(button);
  }
  body.append(content);
}

export function renderRows() {
  const visible = visibleSteamRows();
  const body = prepareCards('library', visible.length, S.rows.length);
  if (!visible.length) {
    if (S.loadingLibrary) renderEmptyLibrary(body, 'Loading games…');
    else if (S.rows.length) renderEmptyLibrary(body, 'No games match these filters.', 'Clear filters', () => {
      clearScope('library');
      $('#filter').value = S.filter = '';
      $('#source-filter').checked = S.nonSteamOnly = false;
      $('#hide-owned').checked = S.hideOwned = false;
      renderRows();
      $('#filter').focus();
    });
    else if (S.steamFound && S.cfg.steam_user_id) renderEmptyLibrary(body, 'No games found.', 'Add games', openFolders);
  }
  for (const row of visible) {
    addCard(body, row, rowKey(row), coverToken(row), cardSource(row), cardStatus(row), cardSubtitle(row));
  }
  updateLibraryActions();
}

export function rowKey(r: SteamRow) {
  return `${r.source}:${r.folder}`;
}

export function renderSteamGameSettings(row: SteamRow) {
  const editable = row.source === 'folder' || row.source === 'shortcut' && row.managed;
  $('#steam-game-settings .launcher-editor').hidden = !editable;
  $('#btn-remove').hidden = !canRemoveSteamShortcut(row);
  $('#d-name').value = row.display;
  const pick = $('#d-exe-pick');
  pick.innerHTML = '';
  if (row.source === 'steam') {
    const o = document.createElement('option');
    o.value = row.exe || '';
    o.textContent = 'Managed by Steam';
    pick.appendChild(o);
  } else if (row.candidates.length) {
    const names = new Map();
    for (const c of row.candidates) {
      const name = baseName(c.path).toLowerCase();
      names.set(name, (names.get(name) || 0) + 1);
    }
    row.candidates.forEach((c) => {
      const o = document.createElement('option');
      const rel = !row.fromExecutableSearch && c.path.startsWith(row.folder)
        ? c.path.slice(row.folder.length).replace(/^[\\/]/, '') : c.path;
      o.value = c.path;
      o.title = c.path;
      o.textContent = `${names.get(baseName(c.path).toLowerCase()) > 1 ? rel : baseName(c.path)} · ${fmtMB(c.size)}`;
      pick.appendChild(o);
    });
  }
  if (row.exe && ![...pick.options].some((o) => o.value === row.exe)) {
    const o = document.createElement('option');
    o.value = row.exe;
    o.textContent = baseName(row.exe);
    pick.appendChild(o);
  }
  if (!pick.options.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = 'No launcher found';
    pick.appendChild(o);
  }
  pick.value = row.exe || '';
  pick.closest<HTMLDetailsElement>('details').open = false;
  updateLauncherChoice(pick);
  const locked = !editable;
  $('#d-name').disabled = locked;
  pick.disabled = locked;
  $('#d-browse').disabled = locked;
  $('#steam-launch-settings').hidden = locked;
  $('#d-startdir').value = String(row.startDir || '').replace(/^"|"$/g, '');
  $('#d-args').value = row.launchOptions ?? '';
}
