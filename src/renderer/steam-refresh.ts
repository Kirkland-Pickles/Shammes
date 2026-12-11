import { launchKey, shortcutLookup, shortcutEditorState, steamEntryKey } from './identity.ts';
import type { InstalledSteamGame, ScannedGame, SteamEntry, SteamRow } from './types.ts';
import { baseName, folderKey, parentDir } from './dom.ts';
import { S } from './state.ts';
import { status } from './feedback.ts';
import { renderRows } from './steam-library.ts';
import { steamDraftScope, insideGameFolder, restoreSteamDraft } from './steam-drafts.ts';
import { steamPresentOrToast } from './steam-apply.ts';

function toRow(g: ScannedGame, useLegacy = false) {
  const folderName = baseName(g.fromExecutableSearch ? g.startDir : g.folder);
  const key = folderKey(g.folder);
  const title = (S.cfg.title_map && (S.cfg.title_map[key]
    || (useLegacy && S.cfg.title_map[folderName]))) || g.displayName;
  const sgdbKeys = [key, ...(useLegacy ? [folderName, title, g.displayName] : [])];
  const savedSgdb = sgdbKeys.map((k) => Number(S.cfg.sgdb_map[k] || S.cfg.sgdb_cache[k]))
    .find((id) => Number.isFinite(id) && id > 0) || null;
  const row: SteamRow = {
    folder: g.folder, folderName, display: title, exe: g.exePath, startDir: g.startDir,
    launchOptions: g.launchOptions || '', candidates: g.candidates || [], score: g.score || 0, reason: g.reason || '',
    query: title, steamAppid: g.steamAppid ?? null, idMethod: g.idMethod || 'folder',
    fromExecutableSearch: !!g.fromExecutableSearch,
    confidence: g.confidence || 0, source: 'folder',
    sgdbId: savedSgdb, sgdbName: savedSgdb ? '(cached)' : '',
    inSteam: false, managed: false, shortcutIdx: null, appid: null, steamAccount: steamDraftScope(), art: {},
    defaults: { folder: g.folder, folderName, display: g.displayName, query: g.displayName,
      exe: g.exePath, startDir: g.startDir, launchOptions: g.launchOptions || '', reason: g.reason || '' },
  };
  const savedExe = S.cfg.exe_map && (S.cfg.exe_map[key]
    || (useLegacy && S.cfg.exe_map[folderName]));
  if (savedExe) {
    const hit = row.candidates.find((c) =>
      folderKey(c.path) === folderKey(savedExe) || folderKey(c.path) === folderKey(g.folder + '\\' + savedExe));
    if (hit || /^[A-Za-z]:[\\/]|^[\\]{2}/.test(savedExe)) {
      row.exe = hit?.path || savedExe;
      row.startDir = parentDir(row.exe) || row.startDir;
      row.reason = `saved pick: ${baseName(row.exe)}`;
    }
  }
  const launch = S.cfg.steam_launch?.[key];
  if (launch) Object.assign(row, launch);
  row.pendingDetails = !!(launch || title !== g.displayName || row.exe !== g.exePath);
  return row;
}

// ------------------------------------------------------------------ steam library
// Steam's own rows: existing non-Steam shortcuts ('shortcut') and installed
// store games ('steam'). Steam rows replace duplicates from scanned folders.
export async function syncSteamLibrary(entries?: SteamEntry[], installed?: InstalledSteamGame[]) {
  if (!entries) { try { entries = await window.api.steamRead(); } catch { entries = []; } }
  if (!installed) { try { installed = await window.api.steamGames(); } catch { installed = []; } }
  const keep = new Map();
  for (const r of S.rows) {
    if (r.source === 'folder' || r.steamAccount !== steamDraftScope()) continue;
    keep.set(r.source === 'steam' ? `steam:${r.steamAppid}` : `shortcut:${r.appid}`, r);
  }
  S.rows = S.rows.filter((r) => r.source === 'folder');
  S.ownedAppids = new Set(installed.map((g) => g.appid));

  for (const e of entries) {
    const exe = String(e.exe || '').replace(/^"|"$/g, '');
    const name = String(e.appName || '(unnamed)');
    const folder = `shortcut://${e.appid ?? e.index}`;
    const old = keep.get(`shortcut:${e.appid}`);
    const sgdbId = old?.sgdbId || S.cfg.sgdb_map?.[folderKey(folder)] || S.cfg.sgdb_cache?.[folderKey(folder)] || null;
    let query = name;
    let steamAppid = null;
    try {
      const id = await window.api.resolveName(name);
      if (id && id.parsed) { query = id.title; steamAppid = id.steamAppid; }
    } catch { /* display-only guess. Matching does the real work. */ }
    const startDir = String(e.startDir || parentDir(exe)).replace(/^"|"$/g, '');
    const row: SteamRow = {
      folder, folderName: name, display: name,
      exe: exe || null, shortcutKey: steamEntryKey(e), startDir, launchOptions: e.launchOptions || '',
      candidates: exe ? [{ path: exe, size: 0, depth: 0, score: 0, reason: 'existing shortcut' }] : [],
      score: 0, reason: 'already in Steam as a non-Steam shortcut', query,
      steamAppid, idMethod: 'shortcut', confidence: 0.5, source: 'shortcut',
      sgdbId,
      sgdbName: old?.sgdbName || (sgdbId ? '(cached)' : ''), inSteam: true, managed: !!e.managed,
      shortcutIdx: e.index, appid: e.appid, steamAccount: e.steamAccount ?? steamDraftScope(), art: old ? old.art || {} : {},
      pendingArt: !!old?.pendingArt, artApplied: !!old?.artApplied, logoPosition: old?.logoPosition,
      artDraftScope: old?.artDraftScope,
      defaults: { display: name, query, exe: exe || null, startDir, launchOptions: e.launchOptions || '' },
    };
    S.rows.push(row.managed ? shortcutEditorState(row, S.cfg) : row);
  }
  for (const g of installed) {
    const old = keep.get(`steam:${g.appid}`);
    S.rows.push({
      folder: `steam:${g.appid}`, folderName: g.name, display: g.name,
      exe: null, startDir: g.installdir || '', launchOptions: '', candidates: [],
      score: 0, reason: 'installed Steam store game (managed by Steam)', query: g.name,
      steamAppid: g.appid, idMethod: 'steam', confidence: 1, source: 'steam',
      sgdbId: old ? old.sgdbId : (S.cfg.sgdb_map?.[`steam:${g.appid}`] || S.cfg.sgdb_cache?.[`steam:${g.appid}`] || null),
      sgdbName: old ? old.sgdbName : '', inSteam: true, managed: false,
      shortcutIdx: null, appid: null, steamAccount: steamDraftScope(), art: old ? old.art || {} : {},
      pendingArt: !!old?.pendingArt, artApplied: !!old?.artApplied, logoPosition: old?.logoPosition,
      artDraftScope: old?.artDraftScope,
    });
  }
  S.rows.forEach(restoreSteamDraft);
  // Shortcuts identify their executable. Native games identify their install folder.
  const shortcutByLaunch = new Map<string, SteamRow[]>();
  const nativeRows = S.rows.filter(row => row.source === 'steam' && row.startDir)
    .sort((a, b) => folderKey(b.startDir).length - folderKey(a.startDir).length);
  for (const row of S.rows) {
    if (row.source !== 'shortcut' || !row.exe) continue;
    const key = row.shortcutKey || launchKey(row.exe, row.launchOptions);
    if (!shortcutByLaunch.has(key)) shortcutByLaunch.set(key, []);
    shortcutByLaunch.get(key).push(row);
  }
  S.rows = S.rows.filter((row) => {
    if (row.source !== 'folder') return true;
    const matches = shortcutByLaunch.get(launchKey(row.exe, row.launchOptions));
    const owner = (!row.fromExecutableSearch && nativeRows.find(native => insideGameFolder(row.folder, native.startDir)))
      || (matches?.length === 1 ? matches[0] : undefined);
    if (!owner) return true;
    if (owner.source === 'shortcut') {
      const known = new Set(owner.candidates.map(candidate => folderKey(candidate.path)));
      for (const candidate of row.candidates || []) {
        const path = folderKey(candidate.path);
        if (known.has(path)) continue;
        owner.candidates.push(candidate);
        known.add(path);
      }
    }
    // Pending edits take priority over applied previews. Steam edits win ties.
    if ((!owner.pendingArt && row.pendingArt)
      || !Object.keys(owner.art || {}).length && Object.keys(row.art || {}).length) {
      owner.art = row.art;
      owner.pendingArt = row.pendingArt;
      owner.artApplied = row.artApplied;
      if (row.logoPosition !== undefined && owner.logoPosition === undefined) owner.logoPosition = row.logoPosition;
      owner.sgdbId = row.sgdbId;
      owner.sgdbName = row.sgdbName;
    }
    return false;
  });
  renderRows();
}

function scannedRows(games: ScannedGame[]) {
  const prev = new Map(S.rows.map((r) => [r.folder, r]));
  const folderCounts = new Map();
  for (const g of games) {
    const name = baseName(g.folder).toLowerCase();
    folderCounts.set(name, (folderCounts.get(name) || 0) + 1);
  }
  const rows = [];
  for (const g of games) {
    const old = prev.get(g.folder);
    const row = toRow(g, folderCounts.get(baseName(g.folder).toLowerCase()) === 1);
    if (old && (old.artDraftScope === undefined || old.artDraftScope === steamDraftScope())) {
      row.sgdbId = old.sgdbId;
      row.sgdbName = old.sgdbName;
      row.art = old.art || {};
      row.pendingArt = !!old.pendingArt;
      row.artApplied = !!old.artApplied;
      row.logoPosition = old.logoPosition ?? row.logoPosition;
    }
    // Rows without an exe or candidates cannot launch a game.
    if (!row.exe && !row.candidates.length) continue;
    if (!row.sgdbName && row.sgdbId) row.sgdbName = '(cached)';
    rows.push(row);
  }
  return rows;
}

export async function refreshSteamState(entries?: SteamEntry[]) {
  try {
    entries ||= await window.api.steamRead();
  } catch (e) {
    renderRows();
    return; // Steam not configured yet - fine on first run
  }
  const match = shortcutLookup(entries);
  for (const row of S.rows) {
    if (row.source !== 'folder') continue;
    const hit = match(row);
    row.inSteam = !!hit;
    row.managed = !!hit?.managed;
    row.shortcutIdx = hit?.index ?? null;
    row.appid = hit?.appid ?? null;
  }
  renderRows();
}

let libraryLoad: Promise<void> = null;
let loadedLibraryKey: string = null;
function libraryKey() {
  return JSON.stringify([S.cfg.games_roots, S.cfg.folder_depths, S.cfg.steam_path, S.cfg.steam_user_id, S.cfg.steam_executables]);
}
export function loadLibrary(force = false): Promise<void> {
  if (S.applyingSteam) return Promise.resolve();
  const key = libraryKey();
  if (libraryLoad) return libraryLoad.then(() => libraryKey() !== loadedLibraryKey ? loadLibrary() : undefined);
  if (!force && key === loadedLibraryKey) return Promise.resolve();
  libraryLoad = refreshLibrary(force).then(() => { loadedLibraryKey = key; }).finally(() => { libraryLoad = null; });
  return libraryLoad;
}
export async function doRefresh() {
  if (S.applyingSteam) return Promise.resolve();
  await steamPresentOrToast();
  return loadLibrary(true);
}

async function refreshLibrary(force = false) {
  S.loadingLibrary = true;
  S.cardArtCache.clear();
  renderRows();
  try {
    const roots = (S.cfg.games_roots || []).filter(Boolean);
    status('Refreshing library…');
    const catalog = window.api.steamGames();
    const [games, entries, installed] = await Promise.all([
      roots.length || S.cfg.steam_executables?.length ? window.api.scanStart({ roots, force }, catalog) : [],
      window.api.steamRead(), catalog,
    ]);
    S.rows = [...scannedRows(games), ...S.rows.filter((r) => r.source !== 'folder')];
    await syncSteamLibrary(entries, installed);
    await refreshSteamState(entries);
    status('Steam library refreshed.');
  } finally {
    S.loadingLibrary = false;
    renderRows();
  }
}
