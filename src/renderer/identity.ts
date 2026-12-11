import { folderKey } from './dom.ts';
import type { ArtworkSet, Config, DesktopRow, SteamEntry, SteamRow } from './types.ts';

export function launchKey(exe: string, args = '') {
  const path = folderKey(String(exe || '').replace(/^"|"$/g, ''));
  const options = args.trim();
  return path && options ? path + '\n' + options : path;
}

export function steamEntryKey(entry: SteamEntry) {
  return launchKey(entry.exe, entry.launchOptions);
}

export function shortcutLookup(entries: SteamEntry[]) {
  const index = new Map<string | number, SteamEntry>();
  for (const entry of entries) {
    for (const key of [entry.appid, steamEntryKey(entry)]) {
      if (key) index.set(key, index.has(key) ? undefined : entry);
    }
  }
  return (row: SteamRow) => index.get(row.appid != null && row.inSteam
    ? row.appid : launchKey(row.exe, row.launchOptions));
}

export function launcherKey(row: SteamRow) {
  const key = folderKey(row.folder);
  return row.source === 'shortcut' && row.steamAccount ? row.steamAccount + '\n' + key : key;
}

export function shortcutEditorState(row: SteamRow, cfg: Pick<Config, 'title_map' | 'exe_map' | 'steam_launch'>): SteamRow {
  const key = launcherKey(row);
  const display = cfg.title_map[key] || row.display;
  const saved = cfg.exe_map[key];
  const exe = saved && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(saved) ? saved : row.exe;
  const launch = cfg.steam_launch?.[key];
  const startDir = launch?.startDir ?? row.startDir;
  const launchOptions = launch?.launchOptions ?? row.launchOptions ?? '';
  return { ...row, display, query: display === row.display ? row.query : display, exe, startDir, launchOptions,
    pendingDetails: display !== row.display || folderKey(exe) !== folderKey(row.exe) ||
      launchKey(exe, launchOptions) !== launchKey(exe, row.launchOptions) ||
      folderKey(startDir?.replace(/^"|"$/g, '')) !== folderKey(row.startDir?.replace(/^"|"$/g, '')) };
}

export function pendingArtwork(art: ArtworkSet = {}): ArtworkSet {
  return Object.fromEntries(Object.entries(art).filter(([, image]) =>
    image && !image.current && !image.automatic && !image.appliedFile));
}

export function desktopLaunchKey(row: DesktopRow) {
  return row.choiceKey || launchKey(row.exePath || row.exe, row.args);
}

export function groupDesktopDestinations(rows: DesktopRow[]): DesktopRow[][] {
  const groupsByLaunch = new Map<string, DesktopRow[][]>();
  const sourceRows = rows.map(row => ({ ...row, destination: row.destination || 'desktop' }) as DesktopRow);
  const byLaunch = new Map<string, DesktopRow[]>();
  for (const row of sourceRows) {
    const key = desktopLaunchKey(row) || row.id;
    const matches = byLaunch.get(key);
    if (matches) matches.push(row); else byLaunch.set(key, [row]);
  }
  for (const [key, matches] of byLaunch) {
    const existing = matches.filter(row => row.shortcut);
    const members = existing.length ? existing : matches;
    const desktop = members.filter(row => row.destination === 'desktop');
    const start = members.filter(row => row.destination === 'start-menu');
    const groups = desktop.map(row => {
      const sameName = start.findIndex(other => other.display.toLowerCase() === row.display.toLowerCase());
      const other = sameName === -1 ? (desktop.length === 1 && start.length === 1 ? start.shift() : null) : start.splice(sameName, 1)[0];
      return other ? [row, other] : [row];
    });
    groupsByLaunch.set(key, [...groups, ...start.map(row => [row])]);
  }
  const assigned = new Set([...groupsByLaunch.values()].flat(2).map(row => row.id));
  return [...groupsByLaunch].flatMap(([key, groups]) => groups.map(group => {
    group.sort((a, b) => Number(a.destination === 'start-menu') - Number(b.destination === 'start-menu'));
    const source = group[0];
    const choiceKey = groups.length > 1 ? key + '\nshortcut:' + source.id : key;
    for (const destination of ['desktop', 'start-menu'] as const) {
      if (group.some(row => row.destination === destination)) continue;
      const placeholder = byLaunch.get(key).find(row => !row.shortcut && !assigned.has(row.id) &&
        row.destination === destination);
      if (placeholder) assigned.add(placeholder.id);
      group.push({ ...source, id: placeholder?.id || `paired:${destination}:${source.id}`,
        destination, shortcut: null, signature: undefined });
    }
    return group.map(row => ({ ...row, choiceKey }));
  }));
}

export function canWriteShortcut(row: SteamRow) {
  return !!row.exe && row.source !== 'steam' && (!row.inSteam || row.managed);
}

export function canApplyExistingArtwork(row: SteamRow) {
  const existing = row.source === 'steam' ? row.steamAppid != null : row.inSteam && row.appid != null;
  return !!existing && !canWriteShortcut(row) &&
    (row.logoPosition !== undefined || Object.keys(pendingArtwork(row.art)).length > 0);
}

export function discardSteamEdits(rows: SteamRow[], cfg: Pick<Config, 'title_map' | 'exe_map' | 'steam_launch'>) {
  const patch = { title_map: { ...cfg.title_map }, exe_map: { ...cfg.exe_map }, steam_launch: { ...cfg.steam_launch } };
  for (const row of rows) {
    if (!row.pendingDetails) continue;
    for (const key of new Set([launcherKey(row), folderKey(row.defaults?.folder)])) {
      if (!key) continue;
      delete patch.title_map[key];
      delete patch.exe_map[key];
      delete patch.steam_launch[key];
    }
    if (row.source === 'folder' && row.defaults) {
      const legacyTitle = cfg.title_map[row.defaults.folderName];
      const legacyExe = cfg.exe_map[row.defaults.folderName];
      const key = folderKey(row.defaults.folder || row.folder);
      if (legacyTitle) patch.title_map[key] = row.defaults.display;
      if (legacyExe && row.defaults.exe) patch.exe_map[key] = row.defaults.exe;
    }
  }
  return patch;
}
