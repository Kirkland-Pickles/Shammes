import type { CoverSource, DesktopRow } from './types.ts';
import type { ArtworkCell } from './art-choices.ts';
import { $, $$, esc, baseName, parentDir, updateLauncherChoice } from './dom.ts';
import { S, libraryView } from './state.ts';
import { handleAction } from './feedback.ts';
import { openFolders } from './settings.ts';
import { updateHeaderActions, renderEmptyLibrary } from './steam-library.ts';
import { desktopMembers, desktopCards, desktopLocationState, saveDesktopDraft, applyDesktopShortcuts } from './windows-library.ts';
import { artworkSelectionChanged, closeArtModal } from './art-dialog.ts';
import { sameArtwork, artThumb } from './art-choices.ts';
import { collectionRows, clearScope } from './collection.ts';
import { addCard, gameNames, prepareCards } from './game-cards.ts';

function desktopVisible() {
  const query = $('#desktop-filter').value.toLocaleLowerCase();
  return collectionRows('desktop', desktopCards()).filter((row) => (!$('#desktop-hide').checked || desktopMembers(row).some(member => !member.shortcut))
    && `${row.display} ${row.exe} ${row.shortcut || ''} ${row.args}`.toLocaleLowerCase().includes(query))
    .sort((a, b) => gameNames.compare(a.display, b.display));
}

export async function desktopCardCoverSource(row: DesktopRow): Promise<CoverSource> {
  const choice = row.iconChoice || row.art?.icon;
  if (choice?.exeIcon) return window.api.desktopIcon(row.exe).catch((): null => null);
  if (choice?.file) return /\.(exe|dll)$/i.test(choice.file)
    ? window.api.desktopIcon(choice.file, 0).catch((): null => null)
    : window.api.artThumbnail(choice.file).catch(() => window.api.artPreviewFile(choice.file).catch((): null => null));
  if (choice?.thumb) return { src: choice.thumb, fallback: choice.url };
  if (choice?.url) return choice.url;
  return desktopIconPreview(row).catch((): null => null);
}

export function renderDesktop() {
  const d = S.desktop;
  const visible = desktopVisible();
  if (libraryView() === 'desktop') updateHeaderActions();
  const body = prepareCards('desktop', visible.length, desktopCards().length);
  if (!visible.length) {
    if (d.busy) renderEmptyLibrary(body, 'Loading Windows games…');
    else if (d.rows.length) renderEmptyLibrary(body, 'No games match these filters.', 'Clear filters', () => {
      clearScope('desktop');
      $('#desktop-filter').value = '';
      $('#desktop-hide').checked = false;
      renderDesktop();
      $('#desktop-filter').focus();
    });
    else renderEmptyLibrary(body, 'No games found for Windows shortcuts.', 'Add games', openFolders);
  }
  for (const row of visible) {
    const members = desktopMembers(row);
    const state = members.some(member => member.error) ? ['Issue', 'issue'] : members.some(member => member.saving) ? ['Saving…', 'pending']
      : members.some(member => member.draft) ? ['Ready', 'pending'] : members.every(member => member.saved) ? ['Applied', '']
        : [desktopLocationState(members), ''];
    const destination = members.length > 1 ? 'Desktop + Start menu' : row.destination === 'start-menu' ? 'Start menu'
      : row.destination === 'both' ? 'Desktop + Start menu' : 'Desktop';
    const subtitle = [baseName(row.exe) || 'No launcher', row.args || ''].filter(Boolean).join(' · ');
    addCard(body, row, row.id, desktopCoverToken(row), destination, state, subtitle);
  }
  $('#shortcut-location').disabled = d.busy;
  $('#desktop-games').inert = d.busy && !d.applying;
  for (const id of ['desktop-hide']) $<HTMLInputElement>('#' + id).disabled = d.busy && !d.applying;
}

function desktopCoverToken(row: DesktopRow) {
  return `desktop:${JSON.stringify([row.id, row.exe, row.icon, row.iconIndex, row.signature, row.iconChoice || row.art?.icon])}`;
}
export function desktopIconPreview(row: DesktopRow) {
  if (/\.(ico|png|jpe?g|webp|bmp)$/i.test(row.icon || '')) return window.api.artPreviewFile(row.icon);
  if (/\.(exe|dll)$/i.test(row.icon || '')) return window.api.desktopIcon(row.icon, row.iconIndex || 0);
  return window.api.desktopIcon(row.icon ? row.shortcut || row.icon : row.exe);
}

export function localArtPreview(file: string) {
  return /\.(exe|dll)$/i.test(file) ? window.api.desktopIcon(file, 0) : window.api.artPreviewFile(file);
}

export function renderDesktopGameSettings(row: DesktopRow) {
  const host = $('#desktop-game-settings');
  const members = desktopMembers(row);
  const exes = [...new Set([row.exe, ...(row.candidates || []).map(item => item.path)])];
  host.innerHTML = `<details class="launcher-editor" open><summary>Name and launcher</summary><label class="fld"><span>Shortcut name</span><input type="text" data-field="display" value="${esc(row.display)}"></label>
    <label class="field-label" for="desktop-exe">Executable</label><div class="launcher-choice"><details class="launcher-candidates"><summary><span></span></summary><select id="desktop-exe" aria-label="Executable choices" data-field="exe" hidden>${exes.map(exe => `<option value="${esc(exe)}" ${exe === row.exe ? 'selected' : ''}>${esc(baseName(exe))}</option>`).join('')}</select><div class="choice-list"></div></details>
    <button class="btn sm" data-desktop="browse" type="button">Browse</button></div>
    <label class="fld"><span>Launch arguments</span><input type="text" data-field="args" value="${esc(row.args)}"></label>
    <label class="check desktop-admin"><input type="checkbox" data-field="admin" ${row.admin ? 'checked' : ''}> Run as administrator</label>
    <div class="status-line">${members.map(member => esc(member.error || member.shortcut || '')).filter(Boolean).join('<br>')}</div></details>
    <div class="manage-actions"><button class="btn sm" id="desktop-game-apply" type="button">${S.cfg.desktop_destination === 'start-menu' ? 'Apply to Start menu' : S.cfg.desktop_destination === 'both' ? 'Apply shortcuts' : 'Apply to Desktop'}</button></div>`;
  updateLauncherChoice($('#desktop-exe', host));
  $('#desktop-game-apply', host).onclick = handleAction('Add to Desktop', async () => {
    const modal = S.modal;
    await closeArtModal(artworkSelectionChanged(modal));
    if (!S.modal) await applyDesktopShortcuts([row]);
  });
  for (const input of $$<HTMLInputElement | HTMLSelectElement>('[data-field]', host)) input.onchange = handleAction('Save Desktop changes', async () => {
    if (input.dataset.field === 'display' && S.modal?.row === row) S.modal.renamedShortcut = true;
    if (input instanceof HTMLSelectElement) { row.exe = input.value; updateLauncherChoice(input); }
    else if (input.type === 'checkbox') row.admin = input.checked;
    else if (input.dataset.field === 'args') row.args = input.value;
    else row.display = input.value;
    await saveDesktopDraft(row);
    renderDesktop();
    if (S.modal?.row === row) $('#art-title').textContent = row.display;
  });
  $('[data-desktop="browse"]', host).onclick = handleAction('Choose launcher', async () => {
    const modal = S.modal;
    const exe = await window.api.filesPickExe(parentDir(row.exe));
    if (!exe || S.modal !== modal) return;
    row.exe = exe;
    await saveDesktopDraft(row);
    renderDesktop();
    if (S.modal === modal) renderDesktopGameSettings(row);
  });
}

export async function renderDesktopIconChoices() {
  const m = S.modal;
  if (m.row.source !== 'desktop') return;
  const slot = $('#art-stock');
  const exe = await window.api.desktopIcon(m.row.exe).catch((): null => null);
  if (S.modal !== m || !slot.isConnected) return;
  slot.hidden = !exe;
  slot.replaceChildren(...(exe ? [artThumb({ url: exe, width: 256, height: 256 }, 'Executable icon', { exeIcon: true, current: !m.row.icon })] : []));
  const choice = m.row.iconChoice;
  const url = choice?.file ? await localArtPreview(choice.file).catch((): null => null) : choice?.url
    || (m.row.icon ? await desktopIconPreview(m.row).catch((): null => null) : null);
  if (S.modal !== m || !slot.isConnected || !url || choice?.exeIcon) return;
  const current = $('#art-choice');
  current.hidden = false;
  current.replaceChildren(artThumb({ ...choice, url, width: 256, height: 256 }, 'Current icon', choice || { current: true, keepIcon: true }));
  $$<ArtworkCell>('#art-grid > .thumb').forEach((cell) => { cell.hidden = cell._broken || sameArtwork(choice, cell._art); });
}

export function wireDesktop() {
  $('#desktop-filter').addEventListener('input', () => renderDesktop());
  $('#desktop-hide').addEventListener('change', () => renderDesktop());
}
