import { $ } from './dom.ts';
import type { ScannedGame } from './types.ts';
import { S, libraryView } from './state.ts';
import { log, toast, handleAction } from './feedback.ts';
import { savePatch } from './config.ts';
import { showLibrary } from './workspace.ts';
import { executableSetting } from './settings.ts';

export function doFindExecutables() {
  const roots = (S.cfg.games_roots || []).filter(Boolean);
  if (!roots.length) { toast('Add a game folder before searching for launchers.'); return; }
  if (S.exePicker?.open) return;
  S.exePicker?.remove();
  const dialog = document.createElement('dialog');
  dialog.id = 'exe-picker';
  dialog.setAttribute('closedby', 'any');
  dialog.setAttribute('aria-labelledby', 'exe-heading');
  dialog.innerHTML = `<h2 id="exe-heading">Find executables</h2>
    <p class="muted">Search added folders up to 10 levels down, including utilities and uninstallers. Select the executables you want to work with in Shammes.</p>
    <p id="exe-summary" role="status" hidden></p>
    <div id="exe-results"></div>
    <div class="modal-foot"><button class="btn sm" id="exe-select-all" hidden>Select all</button>
      <button class="btn sm" id="exe-select-none" hidden>Select none</button><span class="spacer"></span>
      <button class="btn sm" id="exe-cancel">Cancel</button>
      <button class="btn sm primary" id="exe-search" hidden>Retry</button>
      <button class="btn sm primary" id="exe-add" hidden disabled>Show selected in Shammes</button></div>`;
  document.body.appendChild(dialog);
  S.exePicker = dialog;
  const q = (selector: string) => $<HTMLButtonElement>(selector, dialog);
  dialog.addEventListener('close', () => {
    if (S.exePicker === dialog) S.exePicker = null;
    dialog.remove();
  }, { once: true });
  q('#exe-cancel').onclick = () => dialog.close();
  const scan = handleAction('Executable search', async () => {
    const search = q('#exe-search');
    const summary = q('#exe-summary');
    const results = q('#exe-results');
    const add = q('#exe-add');
    const selectAll = q('#exe-select-all');
    const selectNone = q('#exe-select-none');
    search.disabled = true;
    summary.hidden = false;
    summary.textContent = 'Searching…';
    try {
      const claimed = (libraryView() === 'desktop' ? S.desktop.rows : S.rows).filter((r) => r.exe).map((r) => r.exe);
      const { games, truncated } = await window.api.findExecutables({ roots, claimed });
      if (!dialog.open) return;
      summary.textContent = `${games.length} executable(s) found. Already listed executables are excluded.`
        + (truncated ? ' Search limit reached. Search smaller folders to see more results.' : '');
      const selected = new Set<ScannedGame>();
      const choices: [HTMLInputElement, ScannedGame][] = [];
      const updateSelection = () => {
        add.disabled = !selected.size;
        add.textContent = selected.size ? `Show ${selected.size} in Shammes` : 'Show selected in Shammes';
      };
      const fragment = document.createDocumentFragment();
      for (const game of games) {
        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.onchange = () => {
          if (checkbox.checked) selected.add(game); else selected.delete(game);
          updateSelection();
        };
        const name = document.createElement('span');
        name.textContent = game.exePath;
        label.append(checkbox, name);
        fragment.appendChild(label);
        choices.push([checkbox, game]);
      }
      results.replaceChildren(fragment);
      search.hidden = true;
      selectAll.hidden = selectNone.hidden = false;
      selectAll.disabled = selectNone.disabled = !choices.length;
      selectAll.onclick = () => {
        for (const [checkbox, game] of choices) { checkbox.checked = true; selected.add(game); }
        updateSelection();
      };
      selectNone.onclick = () => {
        for (const [checkbox] of choices) checkbox.checked = false;
        selected.clear();
        updateSelection();
      };
      add.hidden = false;
      add.onclick = handleAction('Add executables', async () => {
        const setting = executableSetting();
        await savePatch({ [setting]: [...(S.cfg[setting] || []), ...selected] });
        dialog.close();
        await showLibrary();
        log(`Added ${selected.size} launcher(s).`, libraryView());
      });
    } catch (e) {
      if (!dialog.open) return;
      summary.textContent = 'Search failed. You can try again.';
      search.hidden = false;
      throw e;
    } finally {
      search.disabled = false;
    }
  });
  q('#exe-search').onclick = scan;
  dialog.showModal();
  scan();
}
