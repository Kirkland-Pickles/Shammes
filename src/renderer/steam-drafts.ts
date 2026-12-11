import { launchKey, pendingArtwork } from './identity.ts';
import type { SteamArtworkDraft, SteamRow } from './types.ts';
import { folderKey } from './dom.ts';
import { S } from './state.ts';
import { syncCfg } from './config.ts';

export function steamDraftScope() {
  return S.cfg.steam_path && S.cfg.steam_user_id
    ? JSON.stringify([folderKey(S.cfg.steam_path), String(S.cfg.steam_user_id)]) : null;
}
export function steamDraftKey(row: SteamRow) {
  if (row.source === 'steam') return `steam:${row.steamAppid}`;
  if (row.inSteam && row.appid != null) return `shortcut:${row.appid}`;
  if (row.source === 'folder') return `folder:${folderKey(row.folder)}`;
  return `exe:${launchKey(row.exe, row.launchOptions)}`;
}
export function insideGameFolder(file: string, folder: string) {
  const dir = folderKey(folder);
  const key = folderKey(file);
  return !!dir && !!key && (key === dir || key.startsWith(`${dir}\\`));
}
export function steamDraftKeys(row: SteamRow) {
  const key = steamDraftKey(row);
  const saved = S.cfg.steam_art_drafts?.[steamDraftScope()] || {};
  const originalExe = row.defaults?.exe || row.exe;
  const originalArgs = row.defaults?.launchOptions ?? row.launchOptions;
  const exeKey = launchKey(originalExe);
  const exact = exeKey && `exe:${launchKey(originalExe, originalArgs)}`;
  const legacy = exeKey && `exe:${exeKey}`;
  if (!saved[exact] && !saved[legacy] && row.source !== 'steam') return [key];
  const otherRows = !exeKey ? [] : S.rows.filter(other => other !== row && launchKey(other.defaults?.exe || other.exe) === exeKey);
  const keys = [key];
  const competingExact = otherRows.some(other => other.source === row.source &&
    launchKey(other.defaults?.exe || other.exe, other.defaults?.launchOptions ?? other.launchOptions) === exact?.slice(4));
  if (exact && saved[exact] && exact !== legacy && !competingExact) keys.push(exact);
  if (legacy && saved[legacy] && !otherRows.some(other => other.source === row.source ||
    launchKey(other.defaults?.exe || other.exe, other.defaults?.launchOptions ?? other.launchOptions) !== exeKey)) keys.push(legacy);
  if (row.source === 'steam' && row.startDir) {
    const candidates = Object.keys(saved).filter(draft => draft.startsWith('exe:') &&
      !draft.includes('\n') && insideGameFolder(draft.slice(4), row.startDir));
    if (candidates.length === 1) keys.push(candidates[0]);
  }
  return keys;
}
export function restoreSteamDraft(row: SteamRow) {
  const scope = steamDraftScope();
  // Account changes clear the previous account's in-memory choices.
  if (row.artDraftScope !== undefined && row.artDraftScope !== scope) {
    row.art = {}; row.pendingArt = false; row.artApplied = false;
    delete row.logoPosition;
  }
  row.artDraftScope = scope;
  const drafts = steamDraftKeys(row).map(key => S.cfg.steam_art_drafts?.[scope]?.[key])
    .filter(draft => draft?.art && typeof draft.art === 'object');
  if (!row.pendingArt && !Object.keys(row.art || {}).length && drafts.length) {
    row.art = JSON.parse(JSON.stringify(Object.assign({}, ...drafts.map(d => d.art).reverse())));
    row.pendingArt = Object.keys(row.art).length > 0;
    row.sgdbId = drafts[0].sgdbId ?? row.sgdbId;
    row.sgdbName = drafts[0].sgdbName || row.sgdbName;
  }
  if (drafts[0]?.logoPosition !== undefined) {
    row.logoPosition = drafts[0].logoPosition;
    row.pendingArt = true;
  }
  return row;
}
export async function saveSteamDrafts(rows: SteamRow[], removedKeys: string[] = []) {
  const scope = steamDraftScope();
  if (!scope) return;
  const updates: Record<string, SteamArtworkDraft | null> = {};
  for (const key of removedKeys) updates[key] = null;
  for (const row of rows) {
    if ((row.steamAccount ?? row.artDraftScope ?? scope) !== scope) continue;
    const art = pendingArtwork(row.art);
    for (const key of steamDraftKeys(row)) updates[key] = null;
    updates[steamDraftKey(row)] = row.pendingArt && (Object.keys(art).length || row.logoPosition !== undefined)
      ? { art, sgdbId: row.sgdbId, sgdbName: row.sgdbName,
        ...(row.logoPosition !== undefined ? { logoPosition: row.logoPosition } : {}) } : null;
  }
  await window.api.steamDraftsSave({ scope, updates });
  await syncCfg();
}
