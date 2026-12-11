import { desktopLaunchKey, groupDesktopDestinations, launchKey } from './identity.ts';
import type { DesktopChoice, DesktopOverride, DesktopRow } from './types.ts';
import { $ } from './dom.ts';
import { S } from './state.ts';
import { log, status, toast, confirmDlg } from './feedback.ts';
import { syncCfg, savePatch } from './config.ts';
import { renderDesktop } from './windows-view.ts';

let desktopSave = Promise.resolve();
export const desktopEditFields = ['display', 'exe', 'args', 'admin', 'iconChoice', 'sgdbId', 'sgdbName'] as const;
const desktopChoiceFields = [...desktopEditFields, 'icon', 'iconIndex'] as const;
function desktopGameMembers(row: DesktopRow) {
  return S.desktop.groupByRow?.get(row) || [row];
}
export function desktopMembers(row: DesktopRow) {
  const destination = S.cfg?.desktop_destination || 'both';
  return desktopGameMembers(row).filter(member => destination === 'both' || member.destination === destination);
}
function desktopChoiceKey(row: DesktopRow) {
  return desktopLaunchKey(row);
}
function desktopChoiceState(choice: DesktopChoice, applied = false) {
  return { ...choice, draft: applied ? null : choice || null,
    art: choice?.iconChoice ? { icon: choice.iconChoice } : {}, saved: applied };
}
export function desktopCards() {
  return S.desktop.groups?.map(group => group[0]) || S.desktop.rows;
}
export function desktopLocationState(members: DesktopRow[]) {
  if (members.every(member => member.shortcut)) return 'Existing';
  const existing = members.find(member => member.shortcut);
  return existing ? existing.destination === 'start-menu' ? 'Start menu only' : 'Desktop only' : 'Not added';
}
function desktopApplyRows(cards: DesktopRow[], reviewed: boolean) {
  return cards.flatMap(row => {
    const choice = S.cfg?.desktop_choices?.[desktopChoiceKey(row)];
    return desktopMembers(row)
      .filter(member => !reviewed || member.draft || !member.shortcut)
      .map(member => choice ? { ...member, ...choice, choiceRevision: choice.revision } : member);
  });
}
export function saveDesktopDraft(row: DesktopRow, update: DesktopRow = row) {
  const members = desktopGameMembers(row);
  const key = desktopChoiceKey(row);
  const edits = Object.fromEntries(desktopChoiceFields.map(field => [field, update[field]]));
  desktopSave = desktopSave.catch(() => {}).then(async () => {
    const choice = { ...edits, revision: (S.cfg.desktop_choices?.[key]?.revision || 0) + 1 };
    await savePatch({ desktop_choices: { ...S.cfg.desktop_choices, [key]: choice } });
    for (const member of members) {
      Object.assign(member, desktopChoiceState(choice), { choiceKey: key });
    }
  });
  return desktopSave;
}

export async function refreshDesktop(force = true) {
  const d = S.desktop;
  if (d.loading) {
    await d.loading;
    return refreshDesktop(force);
  }
  if (d.busy) return;
  const key = JSON.stringify([S.cfg.games_roots, S.cfg.folder_depths, S.cfg.steam_path, S.cfg.desktop_executables]);
  if (!force && d.loadedKey === key) return;
  d.loading = readDesktop(force, key).finally(() => { d.loading = null; });
  return d.loading;
}

async function readDesktop(force: boolean, key: string) {
  const d = S.desktop;
  if (force) S.cardArtCache.clear();
  d.busy = true;
  renderDesktop();
  try {
    await desktopSave;
    const old = new Map(d.rows.map((row) => [row.id, row]));
    const result = await window.api.desktopScan(force);
    const scanned: DesktopRow[] = result.rows.map(row => {
      const record = S.cfg.desktop_overrides[row.id];
      return { ...row, source: 'desktop',
        choiceKey: record?.signature === row.signature && record?.choiceKey ? record.choiceKey : row.choiceKey };
    });
    const groups = groupDesktopDestinations(scanned);
    const byExe = new Map<string, Set<string>>();
    for (const group of groups) {
      const row = group[0];
      const exe = launchKey(row.exePath || row.exe);
      if (!byExe.has(exe)) byExe.set(exe, new Set());
      byExe.get(exe).add(desktopChoiceKey(row));
    }
    const choices = { ...S.cfg.desktop_choices };
    let migrated = false;
    for (const group of groups) {
      const key = desktopChoiceKey(group[0]);
      for (const member of group) member.choiceKey = key;
      if (choices[key]) continue;
      const row = group[0];
      const exe = launchKey(row.exePath || row.exe);
      if (byExe.get(exe)?.size === 1 && key !== exe && choices[exe] && launchKey(row.exePath || row.exe, choices[exe].args) === key) {
        choices[key] = choices[exe];
        delete choices[exe];
        migrated = true;
        continue;
      }
      const legacy = group.map(member => ({ member, draft: S.cfg.desktop_overrides[member.id] }))
        .find(({ member, draft }) => draft && Object.hasOwn(draft, 'args') && draft.signature === member.signature);
      if (!legacy) continue;
      const saved = { ...legacy.member, ...legacy.draft };
      choices[key] = { ...Object.fromEntries(desktopChoiceFields.map(field => [field, saved[field]])), revision: 1 };
      migrated = true;
    }
    if (migrated) await savePatch({ desktop_choices: choices });
    d.rows = groups.flat().map((row) => {
      const previous = old.get(row.id);
      const choice = S.cfg.desktop_choices?.[row.choiceKey];
      const record = S.cfg.desktop_overrides[row.id];
      if (choice) {
        const applied = record?.choiceRevision === choice.revision && record.signature === row.signature;
        return { ...row, ...desktopChoiceState(choice, applied), source: 'desktop', error: '' };
      }
      let draft: DesktopOverride = previous?.draft || record;
      if (draft?.display === '(cached)' && draft.sgdbName === '(cached)' && row.query) {
        draft = { ...draft, display: row.query, sgdbName: row.query, exe: row.exe, args: row.args };
      }
      const stale = draft && draft.signature !== row.signature;
      const pending = draft && Object.hasOwn(draft, 'args');
      const sameGame = previous && desktopChoiceKey(previous) === desktopChoiceKey(row);
      const match = stale && sameGame ? { sgdbId: draft.sgdbId, sgdbName: draft.sgdbName } : {};
      return { ...row, ...match, ...(stale ? {} : draft), source: 'desktop',
        draft: stale || !pending ? null : draft, art: draft?.iconChoice && !stale ? { icon: draft.iconChoice } : {},
        saved: !stale && previous?.saved, error: '' };
    });
    const byId = new Map(d.rows.map(row => [row.id, row]));
    d.groups = groups.map(group => group.map(row => byId.get(row.id)));
    d.groupByRow = new Map();
    for (const group of d.groups) {
      for (const member of group) d.groupByRow.set(member, group);
      const match = group.find(row => row.sgdbId);
      if (match && !group[0].sgdbId) Object.assign(group[0], { sgdbId: match.sgdbId, sgdbName: match.sgdbName });
    }
    result.warnings.forEach(line => log(line, 'desktop'));
    d.loadedKey = key;
    status(d.rows.length ? 'Windows library refreshed.' : 'No Windows games found.', 'desktop');
  } finally { d.busy = false; renderDesktop(); }
}

export async function applyDesktopShortcuts(rowsOverride: DesktopRow[], options: { reviewed?: boolean } = {}) {
  const d = S.desktop;
  if (d.busy) return;
  d.busy = true; renderDesktop();
  try {
    await desktopSave;
    const rows = desktopApplyRows(rowsOverride, !!options.reviewed);
    if (!rows.length) return;
    const updates = rows.filter((row) => row.shortcut).length;
    const title = (rowsOverride && $('#desktop-game-apply')?.textContent) || $('#btn-add').textContent;
    const creates = rows.length - updates;
    if (!options.reviewed && !await confirmDlg(title, `Create ${creates} shortcut${creates === 1 ? '' : 's'} and update ${updates} existing shortcut${updates === 1 ? '' : 's'}?`)) return;
    d.applying = true;
    rows.forEach((row) => { d.rows.find(member => member.id === row.id).saving = true; });
    renderDesktop();
    const results = await window.api.desktopApply(rows);
    await syncCfg();
    for (const result of results) {
      const row = d.rows.find((item) => item.id === result.id);
      if (result.ok || result.refreshed) {
        const choice = S.cfg.desktop_choices?.[desktopChoiceKey(row)];
        Object.assign(row, result.row || { shortcut: null, signature: undefined },
          desktopChoiceState(choice, result.ok), { error: '' });
      } else row.error = result.error;
      log(`${row.display}: ${result.ok ? 'Shortcut saved.' : result.error}`, 'desktop');
      if (result.warning) log(result.warning, 'desktop');
    }
    const refreshed = results.filter((result) => result.refreshed).length;
    const saved = results.filter(result => result.ok).length;
    status(`${saved} shortcut${saved === 1 ? '' : 's'} saved, ${results.filter((result) => !result.ok && !result.refreshed).length} failed.`, 'desktop');
    if (refreshed) toast('Shortcut refreshed. Review changes and apply again.');
  } finally {
    d.busy = false; d.applying = false;
    d.rows.forEach((row) => { row.saving = false; });
    renderDesktop();
  }
}
