'use strict';
/* Main-process window and IPC handlers. */
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const { app, BrowserWindow, dialog, ipcMain, Menu, shell, nativeTheme, nativeImage, screen } = require('electron');

if (app.isPackaged) Menu.setApplicationMenu(null);

const store = require('./store');
const steam = require('./steam');
const scanner = require('./scanner');
const { discoverLibrary } = require('./libraries');
const resolveMod = require('./resolve');
const strips = require('./strips');
const sgdbMod = require('./sgdb');
const images = require('./images');
const { setWallpaper, searchWallpapers } = require('./wallpaper');
const { installedScope, prepareUpdate, launchUpdate } = require('./update');
const { createDesktop } = require('./desktop');
const { elevateShortcut, runShortcutHelper } = require('./desktop-elevation');
const desktop = createDesktop({ app, shell, nativeImage, elevate: (row) => elevateShortcut(app, row) });

let win = null;
let cfg = store.load();
cfg.steam_path = steam.normalizeSteamPath(cfg.steam_path);

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}
function progress(current, total, label) {
  send('job:progress', { current, total, label: label || '' });
}
function windowColors() {
  const light = cfg.theme === 'light' || (cfg.theme !== 'dark' && !nativeTheme.shouldUseDarkColors);
  return light ? { background: '#eaeaea', text: '#1d2524' } : { background: '#151515', text: '#efefef' };
}
function updateWindowTheme() {
  if (!win || win.isDestroyed()) return;
  const colors = windowColors();
  win.setBackgroundColor(colors.background);
  if (process.platform !== 'darwin') win.setTitleBarOverlay({ symbolColor: colors.text });
}
function createWindow() {
  const colors = windowColors();
  win = new BrowserWindow({
    width: 1280,
    height: 830,
    minWidth: 1060,
    minHeight: 660,
    title: `Shammes v${app.getVersion()}`,
    icon: path.join(__dirname, '..', 'assets', 'app-icon.ico'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: colors.text, height: 38 },
    backgroundColor: colors.background,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Mouse back/forward buttons (and friends) drive the in-app history router.
  win.on('app-command', (e, cmd) => {
    if (cmd === 'browser-backward') { send('nav:cmd', 'back'); e.preventDefault(); }
    else if (cmd === 'browser-forward') { send('nav:cmd', 'fwd'); e.preventDefault(); }
  });
}

// ---------------------------------------------------------------- config
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('cfg:get', () => cfg);
ipcMain.handle('steam:drafts-save', (_e, { scope, updates }) => {
  const currentScope = JSON.stringify([store.folderKey(cfg.steam_path), String(cfg.steam_user_id || '')]);
  if (!cfg.steam_path || !cfg.steam_user_id || scope !== currentScope) {
    throw new Error('Steam account changed. Artwork choices were not saved.');
  }
  const drafts = { ...cfg.steam_art_drafts };
  const account = { ...drafts[scope] };
  for (const [key, draft] of Object.entries(updates || {})) {
    if (!/^(exe:|folder:|shortcut:|steam:)/.test(key)) continue;
    if (draft) account[key] = draft;
    else delete account[key];
  }
  if (Object.keys(account).length) drafts[scope] = account;
  else delete drafts[scope];
  const next = { ...cfg, steam_art_drafts: drafts };
  store.save(next);
  Object.assign(cfg, next);
});
ipcMain.handle('cfg:set', (_e, patch) => {
  const clean = store.sanitizePatch(patch);
  delete clean.api_key_check;
  if (Object.hasOwn(clean, 'api_key') && clean.api_key !== cfg.api_key) clean.api_key_check = null;
  if (steamWriteBusy && ['steam_path', 'steam_user_id'].some(key => Object.hasOwn(clean, key) && clean[key] !== cfg[key])) {
    throw new Error('Steam changes are already being applied.');
  }
  if (Object.prototype.hasOwnProperty.call(clean, 'steam_path')) {
    clean.steam_path = steam.normalizeSteamPath(clean.steam_path);
  }
  const next = { ...cfg, ...clean };
  store.save(next);
  Object.assign(cfg, next);
  if (clean.theme !== undefined) updateWindowTheme();
  return cfg;
});

// ----------------------------------------------------------------- steam
ipcMain.handle('steam:detect', async (_e, hint) => {
  if (steamWriteBusy) throw new Error('Steam changes are already being applied.');
  const found = await steam.findSteamPath(hint || cfg.steam_path || null);
  if (steamWriteBusy) throw new Error('Steam changes are already being applied.');
  if (found) {
    const users = steam.getUserPersonas(found);
    let userId = cfg.steam_user_id;
    if (users.length && !users.some((u) => u.id === userId)) {
      const active = await steam.getActiveUserId();
      if (steamWriteBusy) throw new Error('Steam changes are already being applied.');
      const preferred = users.find((u) => u.id === active)
        || users.find((u) => fs.existsSync(steam.shortcutsPath(found, u.id))) || users[0];
      userId = preferred.id;
    }
    if (found !== cfg.steam_path || userId !== cfg.steam_user_id) {
      const next = { ...cfg, steam_path: found, steam_user_id: userId };
      store.save(next);
      Object.assign(cfg, next);
    }
    return { path: found, users };
  }
  return { path: null, users: [] };
});

ipcMain.handle('steam:browse', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Point at steam.exe',
    defaultPath: cfg.steam_path || 'C:\\Program Files (x86)\\Steam',
    filters: [{ name: 'Steam', extensions: ['exe'] }],
    properties: ['openFile'],
  });
  if (r.canceled) return { path: null };
  if (path.basename(r.filePaths[0]).toLowerCase() !== 'steam.exe') {
    return { path: null, error: 'that is not steam.exe - please pick the Steam executable itself😊' };
  }
  return { path: steam.normalizeSteamPath(r.filePaths[0]) };
});

ipcMain.handle('steam:verify', (_e, steamPath) => steam.hasSteamExe(steam.normalizeSteamPath(steamPath)));

ipcMain.handle('steam:prune', async () => {
  if (!cfg.steam_path || !cfg.steam_user_id) throw new Error('Connect Steam and choose an account in Add games.');
  return steam.findStaleShortcuts(steam.loadEntries(cfg.steam_path, cfg.steam_user_id));
});

ipcMain.handle('steam:read', () => {
  if (!cfg.steam_path || !cfg.steam_user_id) return [];
  return steam.loadEntries(cfg.steam_path, cfg.steam_user_id)
    .map((e, i) => ({
      index: i, appid: e.appid, appName: e.AppName, exe: e.Exe,
      shortcutKey: steam.shortcutKey(e.Exe, e.LaunchOptions), startDir: e.StartDir, launchOptions: e.LaunchOptions, icon: e.icon, managed: steam.isManagedEntry(e),
    }));
});

ipcMain.handle('steam:games', () => {
  if (!cfg.steam_path) return [];
  return steam.listInstalledGames(cfg.steam_path);
});

/** Self-uninstall of app data: delete config + Chromium profile, then quit.
 *  Steam and the games are untouched (that's Purge's job).
 *  Order matters: the config FILES go first, individually, because they are
 *  never locked - the live Chromium profile around them always is, so a
 *  whole-dir delete dies on locked files and used to leave config.json
 *  behind (the wipe that never wiped). Profile leftovers are inert now. */
function wipeData() {
  const removed = [];
  const skipped = [];
  for (const f of store.dataFiles()) {
    try {
      if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); removed.push(f); }
    } catch (e) {
      skipped.push(`${f} (${e.message || e})`);
    }
  }
  // Forget in memory too, so any save between here and quit writes defaults.
  cfg = store.load();
  const dirs = [...new Set([...store.dataDirs(), app.getPath('userData')])];
  for (const d of dirs) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
      removed.push(d);
    } catch (e) {
      skipped.push(`${d} (${e.message || e})`);
    }
  }
  return { removed, skipped, cfg };
}

ipcMain.handle('app:wipe-data', () => {
  if (steamWriteBusy) throw new Error('Steam changes are already being applied.');
  const result = wipeData();
  setImmediate(() => { try { app.quit(); } catch { /* already going down */ } });
  return result;
});

function purgeSteam(opts) {
  // Cleanup defaults to a preview unless dryRun is explicitly false.
  const dryRun = !opts || opts.dryRun !== false;
  if (!cfg.steam_path || !cfg.steam_user_id) throw new Error('Connect Steam and choose an account in Add games.');
  const sp = cfg.steam_path;
  const uid = cfg.steam_user_id;
  const entries = steam.loadEntries(sp, uid);
  const changes = store.loadChanges();
  const plan = steam.planPurge(entries, changes, [steam.gridDir(sp, uid)]);
  if (dryRun) return { ...plan, executed: false };
  const lines = [];
  const byAppid = new Map(entries.map((e) => [Number(e.appid), e]));
  for (const f of plan.restoreFields) {
    const e = byAppid.get(Number(f.appid));
    if (e) {
      e[f.field] = f.before;
      lines.push(`  restored ${f.field} on '${e.AppName}'`);
    }
  }
  const removeSet = new Set(plan.removeAppids.map(Number));
  const kept = entries.filter((e) => !removeSet.has(Number(e.appid)));
  const bak = removeSet.size || plan.restoreFields.length ? steam.saveEntries(sp, uid, kept) : null;
  if (bak) lines.push(`shortcuts.vdf backed up -> ${path.basename(bak)}`);
  lines.push(`Removed ${entries.length - kept.length} shortcut(s).`);
  let deleted = 0;
  const failedFiles = [];
  for (const f of plan.restoreFiles) {
    try {
      fs.copyFileSync(f.before, f.path);
      lines.push(`  restored ${f.path}`);
    } catch {
      lines.push(`  could not restore ${f.path}`);
      failedFiles.push(changes.files.find((entry) => entry.path === f.path));
    }
  }
  for (const f of plan.deleteFiles) {
    try {
      fs.unlinkSync(f.path);
      deleted++;
    } catch {
      lines.push(`  could not delete ${f.path}`);
      failedFiles.push(changes.files.find((entry) => entry.path === f.path) || { path: f.path });
    }
  }
  for (const s of plan.skippedFiles) lines.push(`  kept ${s.path} - ${s.why}`);
  lines.push(`Deleted ${deleted} art file(s), kept ${plan.skippedFiles.length} changed-by-user.`);
  store.saveChanges({ ...store.blankChanges(), files: failedFiles });
  for (const f of changes.files) {
    if (f.before && !failedFiles.includes(f)) {
      try { fs.unlinkSync(f.before); } catch {}
    }
  }
  return { ...plan, lines, failedFiles, executed: true, backup: bak ? path.basename(bak) : null };
}

ipcMain.handle('steam:purge', (_e, opts) => opts?.dryRun === false
  ? withSteamClosed(() => purgeSteam(opts)) : purgeSteam(opts));

async function uninstallCleanup() {
  if (process.argv.includes('--purge-steam')) {
    if (await steam.isSteamRunning()) throw new Error('Close Steam completely, then run the uninstaller again.');
    const result = purgeSteam({ dryRun: false });
    if (result.failedFiles.length) throw new Error('Some artwork could not be removed. The undo history was kept. Close any programs using it and try again.');
  }
  if (process.argv.includes('--delete-desktop-icons')) {
    let failures;
    try { failures = await desktop.cleanup(); }
    catch (e) { failures = [e.message]; }
    if (failures.length) await dialog.showMessageBox({ type: 'warning', title: 'Some shortcut icons remain',
      message: 'Icons still needed by shortcuts were kept.', detail: failures.join('\n'), buttons: ['OK'] });
  }
  if (process.argv.includes('--delete-app-data')) {
    let skipped;
    try { skipped = wipeData().skipped; }
    catch (e) { skipped = [e.message || String(e)]; }
    if (skipped.length) {
      await dialog.showMessageBox({
        type: 'warning', title: 'Some app data remains',
        message: 'Shammes will be uninstalled, but some app data could not be removed and will remain on disk.',
        detail: skipped.join('\n'), buttons: ['OK'],
      });
    }
  }
  return 0;
}

// ------------------------------------------------------------ key/folders
ipcMain.handle('key:validate', async (_e, value) => {
  const key = String(value || '').trim();
  if (!key) return { ok: false };
  let result = { ok: false };
  try {
    const [game] = await new sgdbMod.SGDBClient(key).searchGame('Half-Life 2');
    if (game) result = { ok: true, name: `${game.name} [${game.id}]` };
  } catch { /* Keep the saved key available even if this check fails. */ }
  if (key === cfg.api_key) {
    const next = { ...cfg, api_key_check: result };
    store.save(next);
    Object.assign(cfg, next);
  }
  return result;
});

ipcMain.handle('folders:browse', async () => {
  const roots = cfg.games_roots.length ? cfg.games_roots : [];
  const r = await dialog.showOpenDialog(win, {
    title: 'Add a folder containing your games',
    defaultPath: roots[roots.length - 1],
    properties: ['openDirectory'],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('files:pick-exe', async (_e, dir) => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Pick game executable',
    defaultPath: dir || undefined,
    filters: [{ name: 'Executables', extensions: ['exe'] }, { name: 'All', extensions: ['*'] }],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('files:pick-image', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Choose image',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});

async function previewFile(file, extension = path.extname(String(file))) {
  if (extension === '.bak') {
    const record = store.loadChanges().files.find((f) => f.before === file);
    if (record) extension = path.extname(record.path);
  }
  const ext = extension.slice(1).toLowerCase();
  if (!['png', 'jpg', 'jpeg', 'webp', 'bmp', 'ico'].includes(ext)) throw new Error('Choose an image file to preview.');
  const stat = await fs.promises.stat(file);
  if (stat.size > 32 * 1024 * 1024) throw new Error('Image is too large to preview (maximum 32 MB).');
  const bytes = await fs.promises.readFile(file);
  const type = images.isWebp(bytes) ? 'webp' : images.isPng(bytes) ? 'png' : ext === 'jpg' ? 'jpeg' : ext === 'ico' ? 'x-icon' : ext;
  return `data:image/${type};base64,${bytes.toString('base64')}`;
}
function previewThumbnail(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error('Image is too large to preview (maximum 32 MB).');
  const image = nativeImage.createFromBuffer(fs.readFileSync(file));
  if (image.isEmpty()) throw new Error('Could not read this image for preview.');
  const size = image.getSize();
  const scale = Math.min(1, 320 / Math.max(1, size.width), 420 / Math.max(1, size.height));
  const thumbnail = image.resize({
    width: Math.max(1, Math.round(size.width * scale)),
    height: Math.max(1, Math.round(size.height * scale)),
    quality: 'good',
  });
  return thumbnail.toDataURL();
}
ipcMain.handle('art:preview-file', (_e, file) => previewFile(file));
ipcMain.handle('art:thumbnail', (_e, file) => previewThumbnail(file));
ipcMain.handle('wallpaper:search', (_e, query, page, size, display, filters) => searchWallpapers(query, page, size, display, filters));
ipcMain.handle('wallpaper:featured-games', async () => {
  const response = await fetch('https://store.steampowered.com/api/featured', { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('Could not load featured games.');
  const data = await response.json();
  return [...new Set((data.featured_win || []).map(game => game.id).filter(Number.isInteger))];
});
ipcMain.handle('art:wallpaper-available', () => {
  if (process.platform !== 'win32') return null;
  const { size, scaleFactor } = screen.getPrimaryDisplay();
  return { width: Math.round(size.width * scaleFactor), height: Math.round(size.height * scaleFactor) };
});
ipcMain.handle('art:wallpaper-source', async (_e, source) => {
  if (process.platform !== 'win32') throw new Error('Desktop backgrounds are available on Windows.');
  const url = new URL(source);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Choose an image URL.');
  const bytes = await client().downloadBytes(url.href, 32 * 1024 * 1024);
  return Uint8Array.from(bytes);
});
ipcMain.handle('art:set-wallpaper', async (_e, kind, data, fit) => {
  if (!['grid', 'wide', 'hero', 'wallpaper'].includes(kind)) throw new Error('Choose a cover or background.');
  if (!(data instanceof Uint8Array) || !data.length || data.byteLength > 32 * 1024 * 1024) throw new Error('Invalid image or file exceeds 32 MB.');
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (!images.isPng(bytes) && !(bytes[0] === 0xff && bytes[1] === 0xd8)) throw new Error('Choose a PNG or JPEG image.');
  try { await setWallpaper(path.join(store.configDir(), 'wallpapers'), bytes, fit); }
  catch (error) {
    console.error('Desktop background:', error.message);
    throw new Error('Windows could not set the desktop background.');
  }
});
ipcMain.handle('art:official', async (_e, req) => {
  const appid = Number(req?.row?.steamAppid);
  if (!Number.isSafeInteger(appid) || appid <= 0 || appid > 0xffffffff || !Object.hasOwn(steam.ART_SUFFIXES, req?.kind)) return null;
  const dir = path.join(store.configDir(), 'official-artwork');
  const file = path.join(dir, `${appid}-${req.kind}.png`);
  if (fs.existsSync(file)) return { file, url: await previewFile(file) };
  const c = client();
  const metadata = cfg.api_key ? await c.steamMetadata(appid).catch(() => ({})) : {};
  let lastError;
  for (const url of sgdbMod.officialArtworkUrls(appid, req.kind, metadata)) {
    try {
      const bytes = await c.downloadBytes(url, 32 * 1024 * 1024);
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) throw new Error('Steam returned an unreadable image.');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, image.toPNG());
      return { file, url: await previewFile(file) };
    } catch (e) { if (!/Download failed \(404\)/.test(e.message)) lastError = e; }
  }
  if (lastError) throw new Error(`Official artwork could not load: ${lastError.message}`);
  return null;
});
ipcMain.handle('art:current', async (_e, req) => {
  let file = steam.currentArtwork(cfg.steam_path, cfg.steam_user_id, req?.row, req?.kind, !!req?.stock);
  const changes = req?.stock ? store.loadChanges().files : [];
  if (!file && req?.stock && req?.row?.source === 'steam' && req.kind === 'icon') {
    const dir = path.join(cfg.steam_path, 'appcache', 'librarycache', String(req.row.steamAppid));
    file = changes.find((f) => path.dirname(f.path) === dir
      && /^[a-f0-9]{40}\.jpg$/i.test(path.basename(f.path)) && f.before)?.path;
  }
  if (!file) return null;
  const extension = path.extname(file);
  if (req.stock) {
    const record = changes.find((f) => f.path === file && Object.hasOwn(f, 'before'));
    if (record) {
      if (!record.before || !fs.existsSync(record.before)) return null;
      file = record.before;
    }
  }
  return { file, ...(req.existsOnly ? {} : { url: await previewFile(file, extension) }) };
});

const coverCacheFile = () => path.join(store.configDir(), 'cover-cache.json');
let coverCache = null;
function loadCoverCache() {
  if (coverCache) return coverCache;
  try {
    const data = JSON.parse(fs.readFileSync(coverCacheFile(), 'utf8'));
    coverCache = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch { coverCache = {}; }
  return coverCache;
}
const coverCacheUrl = (url) => (typeof url === 'string' && url.startsWith('https://') && url.length <= 2048 ? url : null);
ipcMain.handle('cover:cache-get', (_e, req) => {
  const cache = loadCoverCache();
  const sgdbId = Number(req?.sgdbId);
  const appid = Number(req?.appid);
  const entry = (Number.isSafeInteger(sgdbId) && cache[`id:${sgdbId}`])
    || (Number.isSafeInteger(appid) && cache[`steam:${appid}`])
    || null;
  const src = coverCacheUrl(entry?.src);
  return src ? { src, fallback: coverCacheUrl(entry.fallback) } : null;
});
ipcMain.handle('cover:cache-put', (_e, req) => {
  const src = coverCacheUrl(req?.src);
  if (!src) return false;
  const sgdbId = Number(req?.sgdbId);
  const appid = Number(req?.appid);
  const keys = [
    Number.isSafeInteger(sgdbId) && sgdbId > 0 ? `id:${sgdbId}` : null,
    Number.isSafeInteger(appid) && appid > 0 ? `steam:${appid}` : null,
  ].filter(Boolean);
  if (!keys.length) return false;
  const entry = { src, fallback: coverCacheUrl(req?.fallback) };
  const cache = loadCoverCache();
  if (keys.every((key) => cache[key]?.src === entry.src && cache[key]?.fallback === entry.fallback)) return false;
  for (const key of keys) cache[key] = entry;
  try { store.writeFileAtomic(coverCacheFile(), JSON.stringify(cache)); } catch { return false; }
  return true;
});

ipcMain.handle('shell:open', (_e, p) => shell.openPath(p));
ipcMain.handle('util:open-url', (_e, url) => shell.openExternal(url));
const releasesUrl = 'https://github.com/Kirkland-Pickles/Shammes/releases';
let pendingUpdate;
let updating = false;
let updateDirectory;
let stagedInstaller;
ipcMain.handle('util:check-update', async () => {
  try {
    const response = await fetch('https://api.github.com/repos/Kirkland-Pickles/shammes/releases/latest', {
      headers: { 'User-Agent': 'Shammes', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return null;
    const { tag_name: latest, body, assets } = await response.json();
    const parse = value => /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value || '');
    const currentVersion = app.getVersion();
    const available = parse(latest), current = parse(currentVersion);
    if (!available || !current || available[4]) return null;
    const order = available.slice(1, 4).join('.').localeCompare(current.slice(1, 4).join('.'), 'en', { numeric: true });
    if (order < 0 || (order === 0 && !current[4])) return null;
    const version = available.slice(1, 4).join('.');
    const installer = assets?.find(({ name }) => [
      `Shammes-windows-x64-${version}.exe`, `Shammes-windows-installer-${version}.exe`,
      `Shammes.Setup.${version}.exe`, `Shammes Setup ${version}.exe`,
    ].includes(name));
    const windowsBuild = app.isPackaged && process.platform === 'win32' && process.arch === 'x64';
    const scope = windowsBuild && await installedScope(process.execPath);
    const zip = windowsBuild && !scope && assets?.find(({ name }) => [
      `Shammes-windows-x64-${version}.zip`, `Shammes-windows-portable-${version}.zip`,
    ].includes(name));
    const canInstall = Boolean(scope && Number.isSafeInteger(installer?.size) && installer.size > 0
      && /^sha256:[a-f0-9]{64}$/.test(installer.digest));
    pendingUpdate = canInstall ? { scope, size: installer.size, digest: installer.digest,
      url: `${releasesUrl}/download/${latest}/${encodeURIComponent(installer.name)}` } : null;
    return { version: latest, currentVersion, notes: body || '', canInstall, url: `${releasesUrl}/tag/${latest}`,
      zipUrl: zip ? `${releasesUrl}/download/${latest}/${zip.name}` : null };
  } catch { return null; }
});
ipcMain.handle('util:download-update', async (event) => {
  const update = pendingUpdate;
  if (!update || updating) throw new Error('The update is unavailable.');
  if (stagedInstaller) return;
  updating = true;
  const notify = percent => {
    if (!event.sender.isDestroyed()) event.sender.send('update:progress', percent);
  };
  try {
    updateDirectory = await fs.promises.mkdtemp(path.join(app.getPath('temp'), 'shammes-update-'));
    stagedInstaller = await prepareUpdate(update, updateDirectory, notify);
  } catch (error) {
    if (updateDirectory) await fs.promises.rm(updateDirectory, { recursive: true, force: true }).catch(() => {});
    updateDirectory = undefined;
    throw error;
  } finally { updating = false; }
});
ipcMain.handle('util:install-update', async () => {
  if (!stagedInstaller || updating) throw new Error('The update is unavailable.');
  if (steamWriteBusy || desktopJob) throw new Error('Wait for your changes to finish before updating.');
  updating = true;
  try {
    await launchUpdate(stagedInstaller, pendingUpdate.scope);
    updateDirectory = undefined;
    app.quit();
  } catch (error) {
    updating = false;
    throw error;
  }
});
app.on('will-quit', () => {
  if (updateDirectory) try { fs.rmSync(updateDirectory, { recursive: true, force: true }); } catch {}
});

// ------------------------------------------------------------------ scan
let folderScanCache = null;
ipcMain.handle('scan:library', async (_event, source) => (await discoverLibrary(source)).map(game => ({
  ...game, shortcutKey: steam.shortcutKey(game.exePath, game.launchOptions),
})));
function scanFolders(req, force = false) {
  const roots = (req && Array.isArray(req.roots) ? req.roots : []).filter(Boolean);
  if (!roots.length) throw new Error('Scan needs at least one folder.');
  const key = JSON.stringify([roots, cfg.folder_depths, cfg.steam_path]);
  if (!force && folderScanCache?.key === key) return folderScanCache.games;
  const seen = new Set();
  const games = [];
  for (let ri = 0; ri < roots.length; ri++) {
    const part = scanner.scanGames(roots[ri], {
      maxDepth: Math.max(0, Math.min(6, Math.floor(Number(cfg.folder_depths[store.folderKey(roots[ri])] ?? 1)) || 0)),
      onProgress: (i, t, name) => progress(i, t, `[${ri + 1}/${roots.length}] ${i}/${t}: ${name}`),
    });
    for (const g of part) {
      const k = g.folder.toLowerCase();
      if (!seen.has(k)) { seen.add(k); games.push(g); }
    }
  }
  progress(0, 0, '');
  const catalog = cfg.steam_path ? steam.listInstalledGames(cfg.steam_path) : [];
  const resolved = games.map(game => resolveMod.identifyFromCatalog(game, catalog));
  folderScanCache = { key, games: resolved };
  return resolved;
}
function savedExecutables(library) {
  const catalog = cfg.steam_path ? steam.listInstalledGames(cfg.steam_path) : [];
  return (cfg[`${library}_executables`] || []).filter((game) => {
    try { return /\.exe$/i.test(game.exePath) && fs.statSync(game.exePath).isFile(); }
    catch { return false; }
  }).map(game => resolveMod.identifyFromCatalog(game, catalog));
}
ipcMain.handle('scan:start', (_e, req) => {
  const games = req?.roots?.length ? scanFolders(req, !!req.force) : [];
  const seen = new Set(games.map((game) => store.folderKey(game.exePath)));
  return [...games, ...savedExecutables('steam').filter((game) => {
    const key = store.folderKey(game.exePath);
    if (seen.has(key)) return false;
    seen.add(key); return true;
  })];
});
let desktopJob = false;
ipcMain.handle('desktop:scan', async (_e, force = false) => {
  if (desktopJob) throw new Error('Desktop library is busy.');
  desktopJob = true;
  try {
    const games = cfg.games_roots.length ? scanFolders({ roots: cfg.games_roots }, !!force) : [];
    return await desktop.discover([...games, ...savedExecutables('desktop')], 'both');
  } finally { desktopJob = false; }
});
ipcMain.handle('desktop:apply', async (_e, rows) => {
  if (desktopJob) throw new Error('Desktop library is busy.');
  desktopJob = true;
  try {
    const results = await desktop.apply(rows, (i, total, name) => progress(i, total, `Saving shortcut ${i + 1}/${total}: ${name}`));
    for (const result of results) if (result.ok || result.refreshed) {
      delete cfg.desktop_overrides[result.id];
      if (result.row) cfg.desktop_overrides[result.row.id] = { display: result.row.display, exe: result.row.exe,
        sgdbId: result.row.sgdbId, sgdbName: result.row.sgdbName, signature: result.row.signature,
        choiceRevision: result.ok ? result.row.choiceRevision : undefined };
    }
    try { store.save(cfg); }
    catch (e) {
      for (const result of results) if (result.ok || result.refreshed) {
        result.warning = [result.warning, `App settings could not be saved: ${e.message}`].filter(Boolean).join('\n');
      }
    }
    return results;
  } finally { desktopJob = false; progress(0, 0, ''); }
});
ipcMain.handle('desktop:icon', (_e, file, index) => desktop.preview(file, index));
ipcMain.handle('desktop:pick-icon', async () => {
  const result = await dialog.showOpenDialog(win, { title: 'Choose shortcut icon', properties: ['openFile'],
    filters: [{ name: 'Icons, images and programs', extensions: ['ico', 'png', 'jpg', 'jpeg', 'webp', 'bmp', 'exe', 'dll'] }] });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('scan:find-executables', async (_e, req) => {
  const roots = (req && Array.isArray(req.roots) ? req.roots : []).filter(Boolean);
  const claimed = (req && Array.isArray(req.claimed) ? req.claimed : []);
  const seen = new Set();
  const out = [];
  let truncated = false;
  for (const root of roots) {
    const { games, truncated: t } = scanner.findExecutables(root, claimed);
    truncated = truncated || t;
    for (const g of games) {
      const k = g.exePath.toLowerCase();
      if (!seen.has(k)) { seen.add(k); out.push(g); }
    }
  }
  return { games: out, truncated };
});

// ------------------------------------------------------------------ sgdb
function client() {
  return new sgdbMod.SGDBClient(cfg.api_key);
}

ipcMain.handle('sgdb:search', async (_e, q) => client().searchGame(strips.toSearchQuery(q)));
ipcMain.handle('steam:artwork-search', async (_e, query) => {
  const term = String(query || '').trim().slice(0, 200);
  if (!term) return [];
  const url = new URL('https://store.steampowered.com/api/storesearch/');
  url.search = new URLSearchParams({ term, cc: 'us', l: 'english' });
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Steam search failed (${response.status}).`);
  const data = await response.json();
  return (Array.isArray(data.items) ? data.items : []).slice(0, 25)
    .filter(item => Number.isSafeInteger(item.id) && item.id > 0 && typeof item.name === 'string')
    .map(item => ({ id: item.id, name: item.name }));
});
ipcMain.handle('sgdb:by-steam', async (_e, appid) => client().gameBySteamAppid(appid));

/** Identity guess for an existing shortcut/store name (display only). */
ipcMain.handle('resolve:name', async (_e, name) => {
  return resolveMod.resolveFolder(String(name || ''), scanner.cleanFolderName);
});

ipcMain.handle('art:list', (_e, req) => listArtwork(req));
ipcMain.handle('art:logo-position', (_e, row) => steam.logoPosition(cfg.steam_path, cfg.steam_user_id, row));
function artworkFilters() {
  return { animated: cfg.include_animated, nsfw: cfg.include_nsfw, humor: cfg.include_humor,
    ...cfg.artwork_filters };
}
async function listArtwork(req, c = client()) {
  const sgdbId = Number(req && req.sgdbId);
  if (!Number.isFinite(sgdbId) || sgdbId <= 0) throw new Error('Art list needs an SGDB game id.');
  const kind = req.kind;
  const filters = req.filters || artworkFilters();
  const o = {
    types: [filters.static !== false && 'static', filters.animated && 'animated'].filter(Boolean).join(','),
    nsfw: filters.nsfw ? 'any' : 'false',
    humor: filters.humor || filters.untagged === false ? 'any' : 'false',
    epilepsy: filters.epilepsy === false && filters.untagged !== false ? 'false' : 'any',
    ...(filters.untagged === false ? { oneoftag: ['nsfw', 'humor', 'epilepsy'].filter(tag => filters[tag]).join(',') } : {}),
    ...Object.fromEntries(['styles', 'dimensions', 'mimes'].filter(key => Array.isArray(filters[key]))
      .map(key => [key, filters[key].join(',')])),
    limit: 30,
    page: Number.isSafeInteger(req.page) && req.page >= 0 ? req.page : 0,
  };
  if (kind === 'wide') return c.gridsWide(sgdbId, o);
  if (kind === 'grid') return c.gridsVertical(sgdbId, o);
  if (kind === 'hero') return c.heroes(sgdbId, o);
  if (kind === 'logo') return c.logos(sgdbId, o);
  return c.icons(sgdbId, o);
}

ipcMain.handle('match:auto', async (_e, req) => {
  const rows = (req && Array.isArray(req.rows) ? req.rows : []);
  const force = !!(req && req.force);
  const persist = !req || req.persist !== false;
  const c = client();
  const lines = [];
  let ok = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    progress(i, rows.length, `Matching ${i + 1}/${rows.length}: ${row.display}`);
    const cached = force ? null : store.sgdbIdFor(cfg, row.folder);
    if (cached && !row.sgdbId) {
      row.sgdbId = cached;
      row.sgdbName = row.sgdbName && row.sgdbName !== '(cached)' ? row.sgdbName : row.display;
      if (persist) store.rememberSgdb(cfg, row.folder, cached);
      ok++;
      continue;
    }
    if (row.sgdbId && !force) { ok++; continue; }
    if (row.steamAppid) {
      const direct = await c.gameBySteamAppid(row.steamAppid).catch(() => null);
      if (direct) {
        row.sgdbId = direct.id; row.sgdbName = direct.name;
        if (persist) store.rememberSgdb(cfg, row.folder, direct.id);
        lines.push(`  ${row.display} -> ${direct.name} [${direct.id}] (Steam ${row.steamAppid})`);
        ok++;
        continue;
      }
      if (row.source === 'steam') {
        lines.push(`  ${row.display}: no SGDB match for Steam ${row.steamAppid}. Choose a match manually.`);
        continue;
      }
      lines.push(`  ${row.display}: Steam ${row.steamAppid} not on SGDB, trying title search…`);
    }
    try {
      const query = strips.toSearchQuery(row.query || row.display);
      if (query.replace(/[^\p{L}\p{N}]/gu, '').length < 3) {
        lines.push(`  ${row.display}: query too vague, skipped`);
        continue;
      }
      const games = await c.searchGame(query);
      const top = resolveMod.chooseTitleMatch(query, games);
      if (top) {
        row.sgdbId = top.id; row.sgdbName = top.name;
        if (persist) store.rememberSgdb(cfg, row.folder, top.id);
        lines.push(`  ${row.display} -> ${top.name} [${top.id}] (title search)`);
        ok++;
      } else if (games.length) {
        lines.push(`  ${row.display}: no clear match. Choose a match manually.`);
      } else {
        lines.push(`  ${row.display}: no match`);
      }
    } catch (err) {
      lines.push(`  ${row.display}: ${String((err && err.message) || err)}`);
    }
  }
  if (persist) store.save(cfg);
  progress(0, 0, `Matched ${ok}/${rows.length}.`);
  return { rows, lines, ok };
});

// ------------------------------------------------------------------- art
async function fetchOneArt(c, gridFolder, stem, row, kind, changes = null, shortcut = null, native = null, beforeWrite = native?.beforeWrite) {
  const suffix = steam.ART_SUFFIXES[kind];
  const sel = row.art?.[kind]?.automatic ? null : row.art?.[kind] || null;
  if (!sel || sel.current) return { line: '', saved: false };
  if (sel.reset) {
    if (kind === 'icon' && native) {
      const original = changes.files.filter(f => f.before && path.dirname(f.path) === path.join(cfg.steam_path, 'appcache', 'librarycache', stem));
      const icon = original.find(f => /^[a-f0-9]{40}\.jpg$/i.test(path.basename(f.path)));
      if (!icon) throw new Error('Choose Stock Steam artwork to restore this icon.');
      const finish = beforeWrite(icon.path, false);
      try { fs.copyFileSync(icon.before, icon.path); } finally { finish(); }
    } else {
      for (const ext of [...steam.GRID_IMAGE_EXTS, ...(kind === 'icon' ? ['.ico'] : [])]) {
        const file = path.join(gridFolder, `${stem}${steam.ART_SUFFIXES[kind]}${ext}`);
        if (!fs.existsSync(file)) continue;
        const finish = beforeWrite(file, false);
        try { fs.unlinkSync(file); } finally { finish(); }
      }
      if (kind === 'icon' && shortcut?.icon) {
        changes.fields.push({ appid: shortcut.appid, field: 'icon', before: shortcut.icon });
        shortcut.icon = '';
      }
    }
    delete row.art[kind];
    return { line: `${row.display} [${kind}]: restored default artwork.`, saved: true };
  }
  let metadata;
  if (native && kind === 'icon') {
    metadata = await native.metadata().catch(() => ({}));
    if (!/^[a-f0-9]{40}$/i.test(metadata.icon || '')) {
      const local = steam.currentArtwork(cfg.steam_path, cfg.steam_user_id, row, 'icon', true);
      const dir = path.join(cfg.steam_path, 'appcache', 'librarycache', stem);
      const name = local && path.dirname(local) === dir && /^([a-f0-9]{40})\.jpg$/i.exec(path.basename(local));
      if (!name) throw new Error('Steam icon cache filename is unavailable.');
      metadata = { ...metadata, icon: name[1] };
    }
  }
  let data = null;
  let src = '';
  let srcUrl = '';
  if (sel.file) {
    data = kind === 'icon' && /\.(exe|dll|ico)$/i.test(sel.file)
      ? Buffer.from((await desktop.preview(sel.file, 0)).split(',')[1], 'base64') : fs.readFileSync(sel.file);
    src = `file ${sel.file}`;
    srcUrl = store.loadChanges().files.find((f) => f.before === sel.file)?.path || sel.file;
  } else if (sel.url) {
    data = await c.downloadBytes(sel.url, 32 * 1024 * 1024);
    src = sel.custom ? 'custom URL' : `#${sel.id}`;
    srcUrl = sel.url;
  } else {
    return { line: '', saved: false };
  }
  if (native && kind === 'icon') {
    const dest = path.join(cfg.steam_path, 'appcache', 'librarycache', stem, `${metadata.icon}.jpg`);
    const finish = native.beforeWrite(dest, false);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    } finally { finish(); }
    row.art[kind] = { ...row.art[kind], appliedFile: dest };
    return { line: `  ${row.display} [icon]: saved ${path.basename(dest)}.`, saved: true };
  }
  if (kind === 'icon') {
    const destPng = steam.artDest(gridFolder, stem, 'icon', '.png');
    const finishPng = beforeWrite?.(destPng, true);
    try { images.saveGridBytes(data, destPng); steam.clearConflictingExts(destPng); }
    finally { finishPng?.(); }
    const icoFile = path.join(gridFolder, `${stem}_icon.ico`);
    const finishIco = beforeWrite?.(icoFile, false);
    let ico;
    try { ico = images.writePngIco(data, icoFile); }
    finally { finishIco?.(); }
    if (ico) {
      if (shortcut && String(shortcut.icon || '') !== ico) {
        if (changes) changes.fields.push({ appid: shortcut.appid, field: 'icon', before: String(shortcut.icon || '') });
        shortcut.icon = ico;
      }
    }
    row.art[kind] = { ...row.art[kind], appliedFile: ico || destPng };
    return { line: `  ${row.display} [icon]: saved ${path.basename(destPng)}${ico ? ` + ${stem}_icon.ico` : ' (no .ico: source was not PNG)'}`, saved: true };
  }
  const dest = steam.artDest(gridFolder, stem, kind, images.isWebp(data) ? '.png' : images.extFromUrl(srcUrl || '.png'));
  const finish = beforeWrite?.(dest, true);
  try {
    images.saveGridBytes(data, dest);
    steam.clearConflictingExts(dest);
  } finally { if (finish) finish(); }
  if (kind === 'logo' && row.logoPosition === undefined) {
    const file = path.join(gridFolder, `${stem}.json`);
    if (!fs.existsSync(file)) {
      const finishPosition = beforeWrite?.(file, false);
      try {
        store.writeFileAtomic(file, JSON.stringify({ nVersion: 1,
          logoPosition: { pinnedPosition: 'BottomLeft', nWidthPct: 50, nHeightPct: 50 } }));
      } finally { if (finishPosition) finishPosition(); }
    }
  }
  row.art[kind] = { ...row.art[kind], appliedFile: dest };
  return { line: `  ${row.display} [${kind}]: saved ${path.basename(dest)} (${src}).`, saved: true };
}

let steamWriteBusy = false;
async function withSteamClosed(write) {
  if (steamWriteBusy) throw new Error('Steam changes are already being applied.');
  if (!cfg.steam_path || !cfg.steam_user_id) throw new Error('Connect Steam and choose an account in Add games.');
  steamWriteBusy = true;
  const steamPath = cfg.steam_path;
  let reopen = false;
  let result;
  let failure;
  try {
    if (await steam.isSteamRunning()) {
      progress(0, 0, 'Closing Steam…');
      await steam.closeSteam(steamPath);
      reopen = true;
    }
    result = await write();
  } catch (e) {
    failure = e;
  } finally {
    if (reopen) {
      try { await steam.launchSteam(steamPath); }
      catch (e) {
        const warning = `Steam could not reopen: ${e.message || e}. Open Steam manually.`;
        if (failure) failure.message += ` ${warning}`;
        else { result.warning = [result.warning, warning].filter(Boolean).join(' '); (result.lines ||= []).push(warning); }
      }
    }
    steamWriteBusy = false;
  }
  if (failure) throw failure;
  return result;
}

ipcMain.handle('art:download', (_e, req) => withSteamClosed(() => downloadArtwork(req)));
function artworkBackup(changes) {
  return (dest, clearOthers) => {
    const base = dest.slice(0, -path.extname(dest).length);
    const paths = [dest, ...(clearOthers ? steam.GRID_IMAGE_EXTS.map((ext) => base + ext).filter((p) => p !== dest && fs.existsSync(p)) : [])];
    const records = paths.map((p) => {
      const sig = store.statSig(p);
      const old = changes.files.find((f) => f.path === p && Object.hasOwn(f, 'before'));
      if (old && (sig ? sig.size === old.size && sig.mtimeMs === old.mtimeMs : old.size === null)) return old;
      let before = null;
      if (sig) {
        const dir = path.join(store.configDir(), 'artwork-backups');
        fs.mkdirSync(dir, { recursive: true });
        before = path.join(dir, `${randomUUID()}.bak`);
        fs.copyFileSync(p, before);
      }
      const record = { path: p, before, ...(sig || { size: null, mtimeMs: null }) };
      changes.files = changes.files.filter((f) => f.path !== p);
      changes.files.push(record);
      return record;
    });
    store.saveChanges(changes);
    return () => {
      for (const record of records) Object.assign(record, store.statSig(record.path) || { size: null, mtimeMs: null });
      store.saveChanges(changes);
    };
  };
}
function saveLogoPosition(gridFolder, stem, row, beforeWrite) {
  const position = row.logoPosition;
  if (position && !['BottomLeft', 'UpperLeft', 'CenterCenter', 'UpperCenter', 'BottomCenter'].includes(position.pinnedPosition)) {
    throw new Error('Choose a valid logo position.');
  }
  const file = path.join(gridFolder, `${stem}.json`);
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const finish = beforeWrite(file, false);
  try {
    if (position) data.logoPosition = { nWidthPct: 50, nHeightPct: 50, ...data.logoPosition, pinnedPosition: position.pinnedPosition };
    else delete data.logoPosition;
    store.writeFileAtomic(file, JSON.stringify({ nVersion: 1, ...data }));
  } finally { finish(); }
  row.logoPositionApplied = true;
}
async function downloadArtwork(req) {
  if (!cfg.steam_path || !cfg.steam_user_id) throw new Error('Connect Steam and choose an account in Add games.');
  const rows = (req && Array.isArray(req.rows) ? req.rows : []);
  const kinds = (req && Array.isArray(req.kinds) ? req.kinds : []).filter((kind) => Object.hasOwn(steam.ART_SUFFIXES, kind));
  const c = client();
  const gridFolder = steam.gridDir(cfg.steam_path, cfg.steam_user_id);
  fs.mkdirSync(gridFolder, { recursive: true });
  const lines = [];
  const changes = store.loadChanges();
  const beforeWrite = artworkBackup(changes);
  let entries;
  try {
    entries = rows.some((row) => row.source !== 'steam') ? steam.loadEntries(cfg.steam_path, cfg.steam_user_id) : [];
  } catch (err) {
    throw new Error(`Cannot read shortcuts.vdf: ${String((err && err.message) || err)}`);
  }
  let shortcutsChanged = false;
  let saved = 0;
  let failed = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    progress(i, rows.length, `Art ${i + 1}/${rows.length}: ${row.display}`);
    row.appliedKinds = [];
    row.failedKinds = [];
    const isNative = row.source === 'steam';
    const appid = Number(row.steamAppid);
    if (isNative && (!Number.isInteger(appid) || appid <= 0 || appid > 0xffffffff)) {
      lines.push(`  ${row.display}: invalid Steam AppID.`);
      failed++;
      row.failedKinds = Object.keys(row.art || {});
      continue;
    }
    const indexed = !isNative && row.shortcutIdx != null ? entries[row.shortcutIdx] : null;
    const hit = (indexed && (row.appid == null || Number(indexed.appid) === Number(row.appid)) ? indexed : null)
      || (!isNative && row.exe && entries[steam.findByExe(entries, row.exe, row.launchOptions)]);
    const stem = isNative ? String(appid) : hit ? steam.gridStemFromEntry(hit)
      : (row.exe && row.display ? steam.gridStemFor(steam.quoteExe(row.exe), row.display) : null);
    if (!stem) {
      lines.push(`  ${row.display}: not in Steam yet - add it to Steam first.`);
      continue;
    }
    let metadata;
    const native = isNative ? { beforeWrite, metadata: () => metadata ||= c.steamMetadata(appid) } : null;
    const rowKinds = [...new Set([...kinds, ...Object.keys(row.art || {}).filter((kind) => Object.hasOwn(steam.ART_SUFFIXES, kind) && !row.art[kind]?.automatic)])];
    for (const kind of rowKinds) {
      if (!row.sgdbId && !row.art?.[kind]) continue;
      try {
        const beforeIcon = hit && hit.icon;
        const result = await fetchOneArt(c, gridFolder, stem, row, kind, changes, hit, native, beforeWrite);
        lines.push(result.line);
        if (result.saved) { saved++; row.appliedKinds.push(kind); }
        if (hit && hit.icon !== beforeIcon) shortcutsChanged = true;
      } catch (err) {
        failed++;
        row.failedKinds.push(kind);
        lines.push(`  ${row.display} [${kind}]: ${String((err && err.message) || err)}`);
      }
    }
    if (row.logoPosition !== undefined) {
      try {
        saveLogoPosition(gridFolder, stem, row, beforeWrite);
        saved++;
        lines.push(`${row.display}: logo position saved.`);
      } catch (e) { failed++; lines.push(`${row.display}: ${e.message}`); }
    }
  }
  if (shortcutsChanged) {
    const bak = steam.saveEntries(cfg.steam_path, cfg.steam_user_id, entries);
    if (bak) lines.push(`shortcuts.vdf backed up -> ${path.basename(bak)}`);
  }
  store.saveChanges(changes);
  progress(0, 0, `${saved} artwork saved, ${failed} failed.`);
  return { rows, lines, saved, failed };
}

// ------------------------------------------------------------ steam add/rm
ipcMain.handle('steam:add', (_e, req) => withSteamClosed(async () => {
  const result = await addSteam(req);
  if (req.nativeRows?.length) {
    const native = await downloadArtwork({ rows: req.nativeRows, kinds: [] });
    result.nativeRows = native.rows;
    result.artworkSaved += native.saved;
    result.artworkFailed += native.failed;
    result.lines.push(...native.lines);
  }
  return result;
}));
async function addSteam(req) {
  if (!cfg.steam_path || !cfg.steam_user_id) throw new Error('Connect Steam and choose an account in Add games.');
  const rows = (req && Array.isArray(req.rows) ? req.rows : []);
  const kinds = (req && Array.isArray(req.kinds) ? req.kinds : []);
  if (!rows.length) return { rows: [], lines: ['No rows to add - nothing was sent.'], added: 0, updated: 0 };
  const sp = cfg.steam_path;
  const uid = cfg.steam_user_id;
  const lines = [];
  let entries;
  try {
    entries = steam.loadEntries(sp, uid);
  } catch (err) {
    throw new Error(`Cannot read shortcuts.vdf: ${String((err && err.message) || err)}`);
  }
  const hasSelectedArt = rows.some((row) => row && row.art && Object.keys(row.art).length);
  const c = hasSelectedArt ? client() : null;
  const gridFolder = steam.gridDir(sp, uid);
  if (c) fs.mkdirSync(gridFolder, { recursive: true });
  let added = 0;
  let updated = 0;
  let artworkSaved = 0;
  let artworkFailed = 0;
  let shortcutsChanged = false;
  const changes = store.loadChanges();
  const beforeWrite = artworkBackup(changes);
  let cfgChanged = false;
  const cfgUpdates = [];
  const journalUpdates = [];
  const appliedRows = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    row.appliedKinds = [];
    row.failedKinds = [];
    progress(i, rows.length, `Adding ${i + 1}/${rows.length}: ${row.display}`);
    if (!row.exe || !row.display) {
      lines.push(`  ${row.display || '(unnamed)'}: skipped, no exe - not added.`);
      continue;
    }
    const exactIdx = steam.findByExe(entries, row.exe, row.launchOptions);
    if (row.addOnly && exactIdx >= 0) {
      lines.push(`  ${row.display}: already in Steam.`);
      continue;
    }
    const indexed = row.shortcutIdx != null ? entries[Number(row.shortcutIdx)] : null;
    const preferredIdx = indexed && steam.isManagedEntry(indexed)
      && (row.appid == null || Number(indexed.appid) === Number(row.appid))
      ? Number(row.shortcutIdx) : -1;
    const oldIdx = exactIdx >= 0 ? exactIdx : preferredIdx;
    const old = oldIdx >= 0 ? entries[oldIdx] : null;
    const entry = steam.buildEntry({
      appName: row.display, exePath: row.exe,
      startDir: row.launchSettings?.startDir ?? (exactIdx >= 0 ? old.StartDir : row.startDir),
      icon: old ? old.icon : '',
      launchOptions: row.launchSettings?.launchOptions ?? (old ? old.LaunchOptions : row.launchOptions),
      tags: [steam.MANAGED_TAG],
    });
    if (entries.some((e, index) => index !== oldIdx && (e.appid >>> 0) === (entry.appid >>> 0))) {
      lines.push(`  ${row.display}: a shortcut with the same Steam ID already exists.`);
      continue;
    }
    const r = steam.upsertEntry(entries, entry, preferredIdx);
    if (r.conflict) {
      lines.push(`  '${row.display}' skipped: that exe belongs to another shortcut`);
      continue;
    }
    const shortcut = entries[r.index];
    appliedRows.push(row);
    if (row.source === 'shortcut') {
      const oldKey = store.folderKey(row.folder);
      const newKey = store.folderKey(`shortcut://${shortcut.appid}`);
      cfgUpdates.push(() => {
        if (oldKey !== newKey) for (const key of ['title_map', 'exe_map', 'sgdb_map', 'sgdb_cache', 'steam_launch']) {
          if (!Object.hasOwn(cfg[key], oldKey)) continue;
          cfg[key][newKey] = cfg[key][oldKey];
          delete cfg[key][oldKey];
          cfgChanged = true;
        }
        if (row.sgdbId) { store.rememberSgdb(cfg, `shortcut://${shortcut.appid}`, row.sgdbId); cfgChanged = true; }
      });
    }
    row.shortcutIdx = r.index;
    row.appid = shortcut.appid;
    row.managed = steam.isManagedEntry(shortcut);
    if (r.updated) {
      shortcutsChanged = true;
      updated++; lines.push(`  updated '${row.display}'`);
      if (steam.gridStemFromEntry(old) !== steam.gridStemFromEntry(shortcut)) {
        const suffixes = [...Object.values(steam.ART_SUFFIXES).flatMap(suffix => steam.GRID_IMAGE_EXTS.map(ext => suffix + ext)), '_icon.ico', '.json'];
        for (const suffix of suffixes) {
          const source = path.join(gridFolder, steam.gridStemFromEntry(old) + suffix);
          const dest = path.join(gridFolder, steam.gridStemFromEntry(shortcut) + suffix);
          if (!fs.existsSync(source) || fs.existsSync(dest)) continue;
          const finish = beforeWrite(dest, false);
          try { fs.copyFileSync(source, dest); } finally { finish(); }
        }
      }
      journalUpdates.push(() => {
        for (const item of changes.shortcuts) {
          if (item.appid === old.appid) { item.appid = shortcut.appid; item.appName = shortcut.AppName; }
        }
        for (const item of changes.fields) {
          if (item.appid === old.appid) item.appid = shortcut.appid;
        }
        for (const field of ['AppName', 'StartDir', 'LaunchOptions']) {
          if (old[field] !== shortcut[field] && !changes.fields.some(item => item.appid === shortcut.appid && item.field === field)) {
            changes.fields.push({ appid: shortcut.appid, field, before: old[field] || '' });
          }
        }
      });
    } else if (r.existing) {
      lines.push(`  '${row.display}' is already in Steam`);
    } else {
      shortcutsChanged = true;
      added++; lines.push(`  added '${row.display}'`);
      changes.shortcuts.push({ appid: shortcut.appid, appName: shortcut.AppName });
    }
    if (c && kinds.length) {
      const stem = steam.gridStemFromEntry(shortcut);
      for (const kind of kinds) {
        const picked = row.art?.[kind];
        if (!picked || picked.automatic || picked.current) continue;
        try {
          const beforeIcon = shortcut.icon;
          const res = await fetchOneArt(c, gridFolder, stem, row, kind, changes, shortcut, null, beforeWrite);
          if (shortcut.icon !== beforeIcon) shortcutsChanged = true;
          if (res.saved) { artworkSaved++; row.appliedKinds.push(kind); }
          lines.push(res.line);
        } catch (err) {
          artworkFailed++;
          row.failedKinds.push(kind);
          lines.push(`  ${row.display} [${kind}]: ${String((err && err.message) || err)}`);
        }
      }
    }
    if (row.logoPosition !== undefined) {
      try {
        saveLogoPosition(gridFolder, steam.gridStemFromEntry(shortcut), row, beforeWrite);
        artworkSaved++;
        lines.push(`${row.display}: logo position saved.`);
      } catch (error) { artworkFailed++; lines.push(`${row.display}: ${error.message}`); }
    }
  }
  let bak = null;
  try {
    if (shortcutsChanged) bak = steam.saveEntries(sp, uid, entries);
    cfgUpdates.forEach(update => update());
    journalUpdates.forEach(update => update());
    store.saveChanges(changes);
  } catch (err) {
    throw new Error(`FAILED to write shortcuts.vdf: ${String((err && err.message) || err)}`);
  }
  if (bak) lines.push(`shortcuts.vdf backed up -> ${path.basename(bak)}`);
  lines.push(shortcutsChanged
    ? `Saved shortcuts.vdf: ${added} added, ${updated} updated.`
    : 'No shortcut changes needed.');
  progress(0, 0, `Done: ${added} added, ${updated} updated, ${artworkSaved} artwork saved.`);
  let warning;
  if (cfgChanged) {
    try { store.save(cfg); }
    catch (e) { warning = `App settings could not be saved: ${e.message}`; }
  }
  return { rows: appliedRows, lines, added, updated, artworkSaved, artworkFailed, warning };
}

ipcMain.handle('steam:remove', (_e, req) => withSteamClosed(() => {
  if (!cfg.steam_path || !cfg.steam_user_id) throw new Error('Connect Steam and choose an account in Add games.');
  const rows = (req && Array.isArray(req.rows) ? req.rows : []);
  let entries = steam.loadEntries(cfg.steam_path, cfg.steam_user_id);
  const idxs = [];
  for (const row of rows) {
    let idx = -1;
    if (row.shortcutIdx != null) {
      const candidate = entries[Number(row.shortcutIdx)];
      if (candidate && (row.appid == null || Number(candidate.appid) === Number(row.appid))
          && (row.source === 'shortcut' || steam.isManagedEntry(candidate))) {
        idx = Number(row.shortcutIdx);
      }
    }
    if (idx < 0 && row.exe) {
      const exact = steam.findByExe(entries, row.exe, row.launchOptions);
      if (exact >= 0 && (row.source === 'shortcut' || steam.isManagedEntry(entries[exact]))) idx = exact;
    }
    if (idx >= 0) idxs.push(idx);
  }
  const uniqueIdxs = [...new Set(idxs)];
  if (!uniqueIdxs.length) return { removed: 0, backup: null };
  entries = entries.filter((_, i) => !uniqueIdxs.includes(i));
  const bak = steam.saveEntries(cfg.steam_path, cfg.steam_user_id, entries);
  return { removed: uniqueIdxs.length, backup: bak ? path.basename(bak) : null };
}));

// ------------------------------------------------------------------ boot
app.whenReady().then(async () => {
  const helperIndex = process.argv.indexOf('--desktop-shortcut-helper');
  if (helperIndex >= 0) {
    try { await runShortcutHelper(app, shell, nativeImage, process.argv[helperIndex + 1]); app.exit(0); }
    catch { app.exit(1); }
    return;
  }
  if (process.argv.includes('--uninstall-cleanup')) {
    try { app.exit(await uninstallCleanup()); }
    catch (e) {
      dialog.showErrorBox('Uninstall stopped', e.message || String(e));
      app.exit(1);
    }
    return;
  }
  nativeTheme.on('updated', updateWindowTheme);
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
