import { launchKey, launcherKey } from './identity.ts';
import type { SteamRow } from './types.ts';
import { $, folderKey, parentDir } from './dom.ts';
import { S, steamEditorRow } from './state.ts';
import { log, toast } from './feedback.ts';
import { savePatch } from './config.ts';
import { refreshSteamState } from './steam-refresh.ts';

export function steamLauncherChanged(row: SteamRow) {
  return $('#d-name').value.trim() !== row.display || $('#d-exe-pick').value.trim() !== (row.exe || '')
    || $('#d-startdir').value.trim() !== (S.cfg.steam_launch?.[launcherKey(row)]?.startDir ?? String(row.startDir || '').replace(/^"|"$/g, ''))
    || $('#d-args').value !== (S.cfg.steam_launch?.[launcherKey(row)]?.launchOptions ?? row.launchOptions ?? '');
}

export async function saveSteamLauncher() {
  const r = steamEditorRow();
  if (!r) return false;
  if (r.source === 'steam') { toast('Steam store games cannot be edited here - Steam manages them.'); return false; }
  const oldLaunch = S.cfg.steam_launch?.[launcherKey(r)];
  const oldStartDir = oldLaunch?.startDir ?? String(r.startDir || '').replace(/^"|"$/g, '');
  const oldArgs = oldLaunch?.launchOptions ?? r.launchOptions ?? '';
  const name = $('#d-name').value.trim();
  const exe = $('#d-exe-pick').value.trim();
  let startDir = $('#d-startdir').value.trim();
  if (exe !== r.exe && folderKey(startDir) === folderKey(parentDir(r.exe || ''))) startDir = parentDir(exe);
  const fieldsChanged = (!!name && name !== r.display) || (!!exe && exe !== r.exe)
    || startDir !== oldStartDir || $('#d-args').value !== oldArgs;
  if (r.fromExecutableSearch && exe && folderKey(exe) !== folderKey(r.folder)) {
    if (S.rows.some((other) => other !== r && other.exe && launchKey(other.exe, other.launchOptions) === launchKey(exe, $('#d-args').value))) {
      toast('That executable is already listed.');
      return false;
    }

  }
  if (name) {
    r.display = name;
    r.query = name;
    S.cfg.title_map[launcherKey(r)] = name;
  }
  if (exe) {
    const launcherChanged = exe !== r.exe;
    r.exe = exe;
    if (launcherChanged) r.startDir = parentDir(exe);
    S.cfg.exe_map[launcherKey(r)] = r.source === 'shortcut' || r.fromExecutableSearch || !folderKey(exe).startsWith(folderKey(r.folder) + '\\')
      ? exe : exe.slice(r.folder.length).replace(/^[\\/]/, '');
  }
  r.reason = 'manual';
  S.cfg.steam_launch ||= {};
  S.cfg.steam_launch[launcherKey(r)] = { startDir: startDir || parentDir(r.exe), launchOptions: $('#d-args').value };
  r.startDir = startDir || parentDir(r.exe);
  r.launchOptions = $('#d-args').value;
  if (fieldsChanged) r.pendingDetails = true;
  await savePatch({ title_map: S.cfg.title_map, exe_map: S.cfg.exe_map,
    sgdb_map: S.cfg.sgdb_map, sgdb_cache: S.cfg.sgdb_cache, steam_launch: S.cfg.steam_launch });
  await refreshSteamState();
  log(`Updated '${r.display}'.`);
  return true;
}
