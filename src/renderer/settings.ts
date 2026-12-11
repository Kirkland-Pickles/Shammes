import type { Config, SteamUser } from './types.ts';
import { $, $$, esc, folderKey, renderChoiceList } from './dom.ts';
import { S, libraryView } from './state.ts';
import { log, status, toast, handleAction, confirmDlg } from './feedback.ts';
import { syncCfg, savePatch } from './config.ts';
import { showLibrary } from './workspace.ts';
import { syncSteamLibrary, refreshSteamState } from './steam-refresh.ts';

export async function detectSteam() {
  const result = await window.api.steamDetect(S.cfg.steam_path || null);
  await syncCfg();
  S.steamUsers = result.users || [];
  S.steamFound = !!result.path;
  renderSteamAccounts();
  if (result.path && folderKey(result.path) !== lastDetectedSteamPath) log(`Steam found at ${result.path}`);
  lastDetectedSteamPath = folderKey(result.path);
}
let keyNoticeDismissed = false;
export function renderLibrarySetup() {
  const panel = $('#library-setup');
  const steamView = libraryView() === 'library';
  const needsSteam = steamView && (!S.steamFound || !S.cfg.steam_user_id);
  const needsKey = !needsSteam && libraryView() !== 'wallpaper' && !S.cfg.api_key && !keyNoticeDismissed;
  panel.hidden = !needsKey && !needsSteam;
  panel.innerHTML = '';
  if (panel.hidden) return;
  panel.innerHTML = `<div><h2 id="setup-title">${needsSteam ? 'Connect Steam' : 'Browse artwork'}</h2><p>${needsSteam
    ? S.steamFound ? 'Sign in to Steam once, then refresh to load your library.' : 'Choose your Steam installation to load your games.'
    : 'You can use your own images without a key.'}</p></div>
    <div class="setup-actions">${needsSteam && !S.steamFound ? '<button class="btn sm" id="connect-steam">Connect Steam</button>' : ''}
    ${needsSteam && S.steamFound ? '<button class="btn sm" data-setup="refresh">Check again</button>' : ''}
    ${needsKey ? '<button class="btn sm" data-setup="key">Add SteamGridDB key</button><button class="text-btn setup-dismiss" data-setup="dismiss" aria-label="Dismiss">&times;</button>' : ''}</div>`;
  const dismiss = $('[data-setup=dismiss]', panel);
  if (dismiss) dismiss.onclick = () => { keyNoticeDismissed = true; renderLibrarySetup(); };
  const connect = $('#connect-steam', panel);
  if (connect) connect.onclick = openSteamSetup;
  const key = $('[data-setup="key"]', panel);
  if (key) key.onclick = () => { $('#preferences').open = true; $('#settings-cards [data-r="key"]').focus(); };
  const refresh = $('[data-setup="refresh"]', panel);
  if (refresh) refresh.onclick = handleAction('Check Steam', async () => { await detectSteam(); await showLibrary(); });
}
let lastDetectedSteamPath = '';
function steamCard() {
  const d = document.createElement('div');
  d.className = 'card settings-block';
  // No Detect button by design: detection runs itself on boot and every time
  // this card appears. Browse is the only manual action.
  d.innerHTML = `<h3>Steam installation</h3>
    <div class="row"><input type="text" data-r="path" style="flex:1" placeholder="detecting…">
    <button class="btn sm" data-r="browse">Browse…</button></div>
    <div class="row"><span class="muted">User:</span>
    <select data-r="user" aria-label="Steam account" hidden></select><div class="choice-list"></div></div>
    <div class="status-line" data-r="status">Detecting…</div>
    <div class="note">Steam closes while changes are applied and reopens afterward if it was running.</div>`;
  const controls = {
    path: $<HTMLInputElement>('[data-r=path]', d),
    user: $<HTMLSelectElement>('[data-r=user]', d),
    browse: $('button[data-r=browse]', d),
    status: $('[data-r=status]', d),
  };
  let detecting = false;
  const userLabel = (u: SteamUser) => (u.name && u.name !== u.id ? `${u.name} (${u.id})` : u.id);
  // Shown with steam.exe on the end (same as manual picking). Stored as a
  // folder, normalize() bridges the two.
  const steamDisplay = (p: string) => {
    const s = String(p || '').replace(/\\+$/, '');
    if (!s) return '';
    return /steam\.exe$/i.test(s) ? s : `${s}\\steam.exe`;
  };
  const paintUsers = () => {
    controls.user.parentElement.hidden = S.steamUsers.length <= 1;
    controls.user.innerHTML = S.steamUsers.map((u) =>
      `<option value="${esc(u.id)}"${u.id === S.cfg.steam_user_id ? ' selected' : ''}>${esc(userLabel(u))}</option>`).join('');
    renderChoiceList(controls.user);
  };
  // Status always reflects a live steam.exe check - never a saved string,
  // so a stale/invalid path can no longer show "Found".
  const paint = async () => {
    const ok = await window.api.steamVerify(controls.path.value.trim()).catch(() => false);
    controls.status.textContent = ok
      ? `Found users: ${S.steamUsers.map(userLabel).join(', ') || 'none yet - log into Steam once'}`
      : 'Not detected yet - Browse to it manually.';
    controls.status.className = `status-line${ok ? ' ok' : ''}`;
  };
  controls.path.value = steamDisplay(S.cfg.steam_path);
  paintUsers();
  detectInto();
  controls.path.addEventListener('change', async () => {
    await savePatch({ steam_path: controls.path.value.trim() });
    await detectInto();
  });
  controls.user.addEventListener('change', () => savePatch({ steam_user_id: controls.user.value }));
  controls.browse.addEventListener('click', async () => {
    const r = await window.api.steamBrowse();
    if (r && r.error) { toast(r.error); return; }
    if (r && r.path) {
      await savePatch({ steam_path: r.path });
      controls.path.value = steamDisplay(r.path);
      await detectInto();
    }
  });
  async function detectInto() {
    // One detect at a time per card (settings rebuilds on every visit).
    // Any failure lands on a real status - never stuck on "Detecting…".
    if (detecting) return;
    detecting = true;
    controls.status.textContent = 'Detecting…';
    controls.status.className = 'status-line';
    try {
      await detectSteam();
      controls.path.value = steamDisplay(S.cfg.steam_path);
      paintUsers();
      renderLibrarySetup();
    } catch (e) {
      log(`Steam detect failed: ${e.message || e}`);
    } finally {
      detecting = false;
      if (d.isConnected) await paint();
    }
  }
  return d;
}

export function keyEntry(provider: string, url: string) {
  const entry = document.createElement('div');
  entry.className = 'key-entry';
  entry.innerHTML = `<div class="key-field"><input type="password" data-r="key" aria-label="${provider} API key" placeholder="paste key…" autocomplete="off">
    <button type="button" class="btn sm key-eye" aria-label="Show API key" aria-pressed="false"><svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/><path class="eye-slash" d="m4 4 16 16"/></svg></button></div>
    <button type="button" class="btn sm" data-r="get">Get key</button>`;
  const input = $('input', entry);
  const eye = $('.key-eye', entry);
  eye.onclick = () => {
    const visible = input.type === 'password';
    input.type = visible ? 'text' : 'password';
    eye.setAttribute('aria-label', visible ? 'Hide API key' : 'Show API key');
    eye.setAttribute('aria-pressed', String(visible));
  };
  $('[data-r="get"]', entry).onclick = () => window.api.openUrl(url);
  return entry;
}

function keyCard() {
  const d = document.createElement('div');
  d.className = 'card settings-block';
  d.innerHTML = `<h3>SteamGridDB API key</h3>
    <div class="status-line key-feedback" data-r="status" role="status"></div>`;
  $('h3', d).after(keyEntry('SteamGridDB', 'https://www.steamgriddb.com/profile/preferences/api'));
  const input = $('input', d);
  const feedback = $('[data-r=status]', d);
  input.value = S.cfg.api_key || '';
  const paint = (result: Config['api_key_check']) => {
    feedback.className = 'status-line key-feedback' + (result ? (result.ok ? ' ok' : ' bad') : '');
    feedback.textContent = result?.ok ? 'Key valid'
      : result ? 'Could not verify the key. It is saved.' : '';
  };
  paint(input.value ? S.cfg.api_key_check : null);
  let timer: ReturnType<typeof setTimeout>;
  const checking = new Map();
  const validate = handleAction('Check artwork key', async () => {
    const key = input.value.trim();
    if (checking.has(key) && key === S.cfg.api_key) return;
    if (key === S.cfg.api_key && (!key || S.cfg.api_key_check)) {
      paint(key ? S.cfg.api_key_check : null);
      return;
    }
    const request = {};
    checking.set(key, request);
    try {
      if (key !== S.cfg.api_key) {
        await savePatch({ api_key: key });
        renderLibrarySetup();
      }
      if (!key || input.value.trim() !== key) return;
      feedback.textContent = 'Checking key…';
      const result = await window.api.keyValidate(key);
      if (checking.get(key) !== request || input.value.trim() !== key || S.cfg.api_key !== key) return;
      S.cfg.api_key_check = result;
      paint(result);
    } finally { if (checking.get(key) === request) checking.delete(key); }
  });
  input.addEventListener('input', () => {
    clearTimeout(timer);
    paint(null);
    timer = setTimeout(validate, 650);
  });
  input.addEventListener('change', () => {
    clearTimeout(timer);
    validate();
  });
  if (input.value && !S.cfg.api_key_check) timer = setTimeout(validate, 650);
  return d;
}

export function executableSetting() {
  return libraryView() === 'desktop' ? 'desktop_executables' : 'steam_executables';
}
function renderFoundLaunchers() {
  const host = $('#found-launchers');
  const setting = executableSetting();
  const launchers = S.cfg[setting] || [];
  host.replaceChildren();
  host.hidden = !launchers.length;
  if (!launchers.length) return;
  const header = document.createElement('div');
  header.className = 'found-launchers-head';
  header.innerHTML = `<strong>Found launchers (${launchers.length})</strong><button class="btn sm">Remove all from library</button>`;
  host.appendChild(header);
  const remove = async (path?: string) => {
    if (host.inert) return;
    host.inert = true;
    try {
      const remaining = path ? (S.cfg[setting] || []).filter(game => folderKey(game.exePath) !== folderKey(path)) : [];
      await savePatch({ [setting]: remaining });
      renderFoundLaunchers();
      await showLibrary();
    } finally { host.inert = false; }
  };
  $('button', header).onclick = handleAction('Remove found launchers', () => remove());
  const list = document.createElement('div');
  list.className = 'found-launchers-list';
  for (const { exePath, displayName } of launchers) {
    const row = document.createElement('div');
    row.className = 'folder-entry';
    row.innerHTML = `<span>${esc(displayName || exePath)}<small>${esc(exePath)}</small></span><button class="btn sm">Remove</button>`;
    $('button', row).onclick = handleAction('Remove launcher', () => remove(exePath));
    list.appendChild(row);
  }
  host.appendChild(list);
}

export function renderSources() {
  renderFoundLaunchers();
  const host = $('#source-folders');
  host.replaceChildren();
  for (const folder of S.cfg.games_roots || []) {
    const row = document.createElement('div');
    row.className = 'folder-entry';
    row.innerHTML = `<span>${esc(folder)}</span><button class="btn sm">Remove</button>`;
    $('button', row).onclick = handleAction('Remove folder', async () => {
      const depths = { ...S.cfg.folder_depths };
      delete depths[folderKey(folder)];
      await savePatch({ games_roots: S.cfg.games_roots.filter(path => path !== folder), folder_depths: depths });
      renderSources();
      await showLibrary();
    });
    host.appendChild(row);
  }
}
export function openFolders() {
  $('#import-status').textContent = '';
  $('#library-import').hidden = libraryView() === 'desktop';
  renderSources();
  $('#page-add').showModal();
}
function openSteamSetup() {
  $('#steam-connection').replaceChildren(steamCard());
  $('#steam-setup').showModal();
}

// --------------------------------------------------------------- settings
export function renderSettingsCards() {
  const key = keyCard();
  const host = $('#settings-cards');
  const theme = $('#theme-cycle');
  host.innerHTML = '';
  const header = document.createElement('div');
  header.className = 'preferences-heading';
  header.append($('h3', key), theme);
  key.prepend(header);
  host.appendChild(key);
  const danger = document.createElement('div');
  danger.className = 'card settings-block';
  danger.innerHTML = `<h3>Danger zone</h3>
    <div class="row"><button class="btn danger sm" data-r="purge">Purge</button>
    <button class="btn danger sm" data-r="wipe">Delete app data</button></div>`;
  danger.querySelector('[data-r="purge"]').addEventListener('click', handleAction('Purge', doPurge));
  danger.querySelector('[data-r="wipe"]').addEventListener('click', doWipeData);
  host.appendChild(danger);
  renderSteamAccounts();
}

function renderSteamAccounts() {
  const host = $('#settings-cards');
  if (!host.lastElementChild) return;
  $('.steam-accounts', host)?.remove();
  if (S.steamUsers.length > 1) {
    const accounts = document.createElement('fieldset');
    accounts.className = 'steam-accounts';
    accounts.innerHTML = `<legend>Steam account</legend><div class="account-options">${S.steamUsers.map((user, index) =>
      `<label><input type="radio" name="steam-account" value="${esc(user.id)}"${user.id === S.cfg.steam_user_id ? ' checked' : ''}><span>${esc(user.name && user.name !== user.id ? user.name : `Account ${index + 1}`)}</span></label>`).join('')}</div>`;
    accounts.addEventListener('change', handleAction('Steam account', async () => {
      const selected = $<HTMLInputElement>('input:checked', accounts).value;
      accounts.disabled = true;
      try {
        if (S.applyingSteam || S.loadingLibrary) throw new Error('Wait for the current operation to finish before switching accounts.');
        await savePatch({ steam_user_id: selected });
        S.rows = [];
        await showLibrary();
      } finally {
        $$<HTMLInputElement>('input', accounts).forEach(input => { input.checked = input.value === S.cfg.steam_user_id; });
        accounts.disabled = false;
      }
    }));
    host.insertBefore(accounts, host.lastElementChild);
  }
}

async function doWipeData() {
  if (!await confirmDlg('Delete app data',
    'Delete all app data? This keeps your games and Steam shortcuts, but deletes settings, saved matches, and the change journal.\n\n'
    + 'Purge first if you want to undo changes made to Steam. The app will close.')) return;
  try {
    await window.api.appWipeData();
  } catch (e) {
    toast(e.message || String(e));
  }
}

async function doPurge() {
  let plan;
  try {
    plan = await window.api.steamPurge({ dryRun: true });
  } catch (e) {
    toast(e.message || String(e));
    return;
  }
  if (!plan.removeAppids.length && !plan.restoreFields.length && !plan.deleteFiles.length && !plan.restoreFiles.length) {
    toast('Nothing to purge');
    log('Purge check: nothing to undo.');
    return;
  }
  const sample = plan.names.slice(0, 8).map((n) => `• ${n}`).join('\n')
    + (plan.names.length > 8 ? `\n… and ${plan.names.length - 8} more` : '');
  const msg = `Remove everything this app changed in Steam?\n\n`
    + `${plan.removeAppids.length} shortcut(s), ${plan.restoreFields.length} restored shortcut setting(s), `
    + `${plan.deleteFiles.length} art file(s), ${plan.restoreFiles.length} restored art file(s)`
    + (plan.skippedFiles.length ? `, ${plan.skippedFiles.length} user-changed file(s) kept` : '')
    + (sample ? `\n\n${sample}` : '')
    + `\n\nShortcuts are backed up before changes. Your games and Steam itself are untouched. Steam will close and reopen if it is running.`;
  if (!await confirmDlg('Purge everything', msg)) return;
  const res = await window.api.steamPurge({ dryRun: false });
  (res.lines || []).forEach(line => log(line));
  await refreshSteamState();
  await syncSteamLibrary();
  status('Purge complete.');
  toast(res.warning || 'Purge complete.');
}
