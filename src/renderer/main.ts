import './bridge';
import { $, esc } from './dom.ts';
import { S } from './state.ts';
import { log, status, setBar, handleAction } from './feedback.ts';
import { applyTheme } from './config.ts';
import { showLibrary } from './workspace.ts';
import { detectSteam } from './settings.ts';
import { wireToolbar } from './wire-toolbar.ts';
import { moveNavigation } from './navigation.ts';

function offerUpdate(update: Awaited<ReturnType<Window['api']['checkUpdate']>>) {
  if (!update) return;
  const dialog = $('#update-dialog');
  const button = $('#update-available');
  const notes = $('#update-notes');
  $('#update-version').textContent = `v${update.currentVersion} → ${update.version}`;
  let list;
  for (const line of update.notes.split(/\r?\n/).map(line => line.trim())) {
    if (/^[-*] /.test(line)) {
      if (!list) list = notes.appendChild(document.createElement('ul'));
      list.appendChild(document.createElement('li')).textContent = line.slice(2);
      continue;
    }
    list = null;
    if (!line || /^(?:\[|\*\*)?full changelog\b/i.test(line)) continue;
    const heading = /^#{1,6} +(.+)$/.exec(line);
    notes.appendChild(document.createElement(heading ? 'h3' : 'p')).textContent = heading?.[1] || line;
  }
  if (!notes.childElementCount) notes.textContent = 'Release notes are available on GitHub.';
  const release = $('#update-release');
  release.textContent = update.zipUrl ? 'Download ZIP' : 'View release';
  release.onclick = handleAction(release.textContent, () => window.api.openUrl(update.zipUrl || update.url));
  const install = $('#update-install');
  const close = $('#update-close');
  const status = $('#update-status');
  const progress = $('#update-progress');
  let ready = false;
  install.hidden = !update.canInstall;
  dialog.oncancel = event => { if (close.disabled) event.preventDefault(); };
  if (update.canInstall) window.api.onUpdateProgress(percent => {
    progress.value = percent;
    if (!progress.hidden) status.textContent = `Downloading… ${percent}%`;
  });
  install.onclick = async () => {
    install.disabled = true;
    close.disabled = ready;
    status.textContent = ready ? 'Restarting Shammes…' : 'Downloading…';
    try {
      if (ready) {
        await window.api.installUpdate();
      } else {
        progress.value = 0;
        progress.hidden = false;
        await window.api.downloadUpdate();
        ready = true;
        install.textContent = 'Restart to update';
        status.textContent = '';
      }
    } catch (error) {
      status.textContent = String(error.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '');
    } finally {
      progress.hidden = true;
      install.disabled = close.disabled = false;
    }
  };
  button.hidden = false;
  button.onclick = () => dialog.showModal();
  if (!S.modal && !$('dialog[open]')) dialog.showModal();
}

export async function boot() {
  window.api.appVersion().then(version => {
    const label = $('.app-version');
    label.textContent = `v${version}`;
    label.hidden = false;
    document.title = `Shammes ${label.textContent}`;
  }).catch(() => {});
  const update = window.api.checkUpdate?.().catch((): null => null);
  S.cfg = await window.api.cfgGet();
  applyTheme();
  try { await detectSteam(); }
  catch (error) { log(`Steam detection failed: ${error.message}`); }
  wireToolbar();
  window.api.onNav(direction => moveNavigation(direction === 'back' ? 'back' : 'fwd'));
  window.api.onProgress((p) => {
    setBar(p.current || 0, p.total || 0);
    if (p.label) status(p.label, S.desktop.applying ? 'desktop' : 'library');
  });
  await showLibrary();
  update?.then(offerUpdate);
}

document.addEventListener('DOMContentLoaded', () => {
  boot().catch((e) => {
    document.body.innerHTML = `<pre style="padding:20px">Failed to start: ${esc(e.message || e)}</pre>`;
  });
});
