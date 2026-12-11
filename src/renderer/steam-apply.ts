import { canApplyExistingArtwork, canWriteShortcut, discardSteamEdits, launcherKey, pendingArtwork } from './identity.ts';
import type { SteamWriteRow } from './bridge.ts';
import type { ArtworkKind, ArtworkSet, SteamRow } from './types.ts';
import { $ } from './dom.ts';
import { S, steamEditorRow } from './state.ts';
import { log, status, toast, confirmDlg } from './feedback.ts';
import { syncCfg, savePatch } from './config.ts';
import { renderLibrarySetup } from './settings.ts';
import { updateLibraryActions, renderRows } from './steam-library.ts';
import { steamDraftKey, steamDraftScope, steamDraftKeys, saveSteamDrafts } from './steam-drafts.ts';
import { syncSteamLibrary, refreshSteamState, loadLibrary } from './steam-refresh.ts';
import { closeArtModal } from './art-dialog.ts';

export async function doClear() {
  if (S.applyingSteam || S.loadingLibrary) return;
  if (!await confirmDlg('Clear unapplied changes?',
    "Clear changes that haven't been applied to Steam?\n\nNames and launchers already in Steam will be kept. Artwork already written to Steam won't be deleted. Your selection will stay the same.",
    { confirmText: 'Clear' })) return;
  const changed = S.rows.filter(row => row.pendingArt || row.pendingDetails);
  await savePatch(discardSteamEdits(changed, S.cfg));
  await saveSteamDrafts([], changed.flatMap(steamDraftKeys));
  for (const row of changed) {
    if (row.pendingDetails) Object.assign(row, row.defaults);
    row.art = Object.fromEntries(Object.entries(row.art || {}).filter(([, image]) => image.appliedFile || image.current));
    row.pendingArt = row.pendingDetails = false;
    delete row.logoPosition;
  }
  await loadLibrary(true);
  status('Unapplied changes cleared.');
}

export function rowPayload(r: SteamRow): SteamWriteRow {
  return {
    folder: r.folder, display: r.display, exe: r.exe, startDir: r.startDir,
    launchOptions: r.launchOptions, sgdbId: r.sgdbId, art: pendingArtwork(r.art), steamAccount: r.steamAccount ?? r.artDraftScope ?? steamDraftScope(),
    source: r.source, shortcutIdx: r.shortcutIdx, appid: r.appid, steamAppid: r.steamAppid,
    ...(r.logoPosition !== undefined ? { logoPosition: r.logoPosition } : {}),
    ...(r.addOnly ? { addOnly: true } : { launchSettings: S.cfg.steam_launch?.[launcherKey(r)] }),
  };
}

interface ArtworkResult {
  art?: ArtworkSet;
  failedKinds?: ArtworkKind[];
  appliedKinds?: ArtworkKind[];
  logoPositionApplied?: boolean;
}
function mergeAppliedArtwork(row: SteamRow, result: ArtworkResult) {
  row.art = { ...row.art, ...result.art };
  for (const kind of result.appliedKinds || []) if (!result.art?.[kind]) delete row.art[kind];
  if (result.logoPositionApplied) delete row.logoPosition;
  row.pendingArt = !!result.failedKinds?.length || row.logoPosition !== undefined;
  row.artApplied ||= !!result.appliedKinds?.length;
}

async function writeArtwork(rows: SteamRow[], kinds: ArtworkKind[]) {
  const result = await window.api.artDownload({
    rows: rows.map(rowPayload),
    kinds,
  });
  const byFolder = new Map(result.rows.map((r) => [r.folder, r]));
  for (const r of S.rows) {
    const u = byFolder.get(r.folder);
    if (u) {
      mergeAppliedArtwork(r, u);
    }
  }
  S.cardArtCache.clear();
  result.lines.forEach(line => log(line));
  await saveSteamDrafts(S.rows.filter(r => byFolder.has(r.folder)));
  renderRows();
  return result;
}

function reportArtwork({ saved, failed, warning }: { saved: number; failed: number; warning?: string }, success: string) {
  const message = failed ? `${saved} artwork saved, ${failed} failed. Check the log.`
    : saved ? success : 'No artwork changed. Check the log for skipped images.';
  const entry = log(message);
  status(message);
  toast(warning ? `${message} ${warning}` : message, entry);
}

export async function doAddToSteam(targetRows: SteamRow[]) {
  if (S.applyingSteam || S.loadingLibrary) return;
  S.applyingSteam = true;
  updateLibraryActions();
  try {
    if (!await steamPresentOrToast()) return;
    await applyToSteam(targetRows);
  } finally { S.applyingSteam = false; updateLibraryActions(); }
}
async function applyToSteam(selected: SteamRow[]) {
  const nativeArt = selected.filter(canApplyExistingArtwork);
  const eligible = selected.filter(canWriteShortcut);
  const noExe = selected.filter((r) => !r.exe && !canApplyExistingArtwork(r));
  if (noExe.length) log(`Skipping ${noExe.length} without exe: ${noExe.slice(0, 5).map((r) => r.display).join(', ')}`);
  if (!eligible.length) {
    if (nativeArt.length) {
      status(`Applying artwork to ${nativeArt.length} Steam games…`);
      reportArtwork(await writeArtwork(nativeArt, []), 'Artwork applied to Steam.');
      return;
    }
    toast('No selected games with a .exe.'); return;
  }
  status(`Adding ${eligible.length} games to Steam…`);
  log(`Adding ${eligible.length} games…`);
  let writeCompleted = false;
  try {
    const draftKeys = eligible.map(steamDraftKey);
    const { rows: back, nativeRows = [], lines, added, updated, artworkSaved, artworkFailed = 0, warning } = await window.api.steamAdd({
      rows: eligible.map(rowPayload),
      nativeRows: nativeArt.map(rowPayload),
      kinds: [],
    });
    writeCompleted = true;
    const byFolder = new Map(back.map((r) => [r.folder, r]));
    for (const r of S.rows) {
      const u = byFolder.get(r.folder);
      if (u) {
        r.shortcutIdx = u.shortcutIdx;
        r.appid = u.appid;
        r.managed = u.managed;
        if (r.source === 'shortcut') {
          r.folder = `shortcut://${u.appid}`;
        }
        r.inSteam = true;
        r.pendingDetails = false;
        mergeAppliedArtwork(r, u);
      }
    }
    await syncCfg();
    S.cardArtCache.clear();
    lines.forEach(line => log(line));
    for (const row of nativeRows) {
      const original = S.rows.find(r => r.folder === row.folder);
      if (original) mergeAppliedArtwork(original, row);
    }
    if (!eligible.every(row => row.addOnly) || nativeArt.length) await saveSteamDrafts([...eligible, ...nativeArt], draftKeys);
    renderRows();
    const failed = artworkFailed;
    const changed = added + updated + artworkSaved;
    const message = changed || failed ? `${added} added, ${updated} updated, ${artworkSaved} artwork saved.`
      + (failed ? ` ${failed} failed. Check the log.` : '')
      : 'No changes were made. Check the log.';
    const entry = log(message);
    status(message);
    toast(warning ? `${message} ${warning}` : message, entry);
  } catch (e) {
    const message = writeCompleted ? 'Steam write completed, but the library could not update' : 'Write failed';
    const feedback = `${message}: ${e.message || e}`;
    toast(feedback, log(feedback));
  }
}

export function canRemoveSteamShortcut(row: SteamRow) {
  return !!row?.inSteam && (row.source === 'shortcut' || row.managed);
}

export async function doRemoveFromSteam() {
  const row = steamEditorRow();
  const rows = canRemoveSteamShortcut(row) ? [row] : [];
  if (!rows.length || S.applyingSteam || S.loadingLibrary) return;
  const names = rows.slice(0, 12).map((r) => `• ${r.display}`).join('\n')
    + (rows.length > 12 ? `\n… and ${rows.length - 12} more` : '');
  if (!await confirmDlg('Remove from Steam',
    `Remove ${rows.length} shortcuts?\n\n${names}\n\nArt files are left alone. Steam will close and reopen if it is running.`)) return;
  const { removed, backup, warning } = await window.api.steamRemove({
    rows: rows.map(rowPayload),
  });
  for (const r of rows) {
    r.inSteam = false;
    r.managed = false;
    r.shortcutIdx = null;
    r.appid = null;
  }
  await closeArtModal(false);
  await refreshSteamState();
  await syncSteamLibrary(); // drop shortcut rows whose entries just vanished
  log(`Removed ${removed} shortcuts. Backup: ${backup || 'none'}.`);
  status(`Removed ${removed}.`);
  if (warning) toast(warning, log(warning));
}

export async function steamPresentOrToast() {
  if (!S.cfg.steam_path) return true;
  const ok = await window.api.steamVerify(S.cfg.steam_path).catch(() => false);
  if (!ok) {
    S.steamFound = false;
    if ($('#library-setup')?.nodeType) renderLibrarySetup();
    toast('Steam was not found at the saved path. Use Connect Steam to update it.');
  }
  return ok;
}

export async function doPruneMissing() {
  let stale;
  try {
    stale = await window.api.steamPrune();
  } catch (e) {
    toast(e.message || String(e));
    return;
  }
  if (!stale.length) {
    toast('No missing games found.');
    log('Prune check: nothing stale.');
    return;
  }
  const names = stale.slice(0, 12).map((s) => `• ${s.display}`).join('\n')
    + (stale.length > 12 ? `\n… and ${stale.length - 12} more` : '');
  if (!await confirmDlg('Prune missing games',
    `${stale.length} shortcut(s) the app added point at exes that no longer exist:\n\n${names}\n\nRemove them? Art files are left alone. Steam will close and reopen if it is running.`)) return;
  const { removed, backup, warning } = await window.api.steamRemove({
    rows: stale,
  });
  await refreshSteamState();
  await syncSteamLibrary();
  log(`Pruned ${removed} stale shortcuts. Backup: ${backup || 'none'}.`);
  status(`Pruned ${removed}.`);
  if (warning) toast(warning, log(warning));
}
