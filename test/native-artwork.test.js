'use strict';
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const steam = require('../src/main/steam');
const store = require('../src/main/store');
const { SGDBClient } = require('../src/main/sgdb');
const tempDir = require('./fixtures/temp-dir');

function main(t, metadata = {}, desktopOverrides = {}, steamOverrides = {}, save = () => {}) {
  const root = tempDir(t);
  const cfg = { ...structuredClone(store.DEFAULTS), steam_path: root, steam_user_id: '1' };
  const handlers = new Map();
  const calls = [];
  const artworkQueries = [];
  let changes = store.blankChanges();
  const filename = path.join(__dirname, '../src/main/main.js');
  const realRequire = createRequire(filename);
  const mocks = {
    './desktop': { createDesktop: (options) => ({ ...realRequire('./desktop').createDesktop(options), ...desktopOverrides }) },
    electron: {
      app: { isPackaged: true, whenReady: () => ({ then() {} }), on() {} },
      Menu: { setApplicationMenu() {} }, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    },
    './store': { ...store, load: () => cfg, save, configDir: () => path.join(root, 'appdata'),
      loadChanges: () => structuredClone(changes), saveChanges: (value) => { changes = structuredClone(value); } },
    './steam': { ...steam, normalizeSteamPath: (value) => value,
      isSteamRunning: async () => false,
      loadEntries: () => { calls.push('read shortcuts'); return []; },
      saveEntries: () => { calls.push('write shortcuts'); throw new Error('Native artwork must not write shortcuts'); }, ...steamOverrides },
    './sgdb': { ...realRequire('./sgdb'), SGDBClient: class {
      steamMetadata = async () => { calls.push('metadata'); if (metadata instanceof Error) throw metadata; return metadata; };
      gridsVertical = async (_id, options) => { if (options) artworkQueries.push(options); return [{ id: 9, url: 'https://test.invalid/art.jpg' }]; };
      logos = this.gridsVertical;
      icons = async (_id, options) => { artworkQueries.push(options); return this.gridsVertical(); };
      downloadBytes = async (_url, maxBytes) => {
        assert.equal(maxBytes, 32 * 1024 * 1024);
        if (_url.includes('steamstatic.com')) throw new Error('Download failed (404): ' + _url);
        calls.push('download'); return Buffer.from('new artwork');
      };
    } },
  };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    require: (name) => mocks[name] || realRequire(name), __dirname: path.dirname(filename),
    process: { argv: [], platform: process.platform }, Buffer,
  }, { filename });
  return { root, calls, artworkQueries, cfg, grid: steam.gridDir(root, '1'), changes: () => changes,
    download: (row = native({ grid: { url: 'https://test.invalid/grid.jpg' } }), options = {}) => handlers.get('art:download')(null, { rows: [row], kinds: ['grid'], onlyMissing: false, ...options }),
    invoke: (name, req) => handlers.get(name)(null, req) };
}

function native(art = {}, appid = 123) {
  return { source: 'steam', folder: `steam:${appid}`, steamAppid: appid, display: 'Game', sgdbId: 7, art };
}

it('imports a launch command once and preserves later Steam edits', async t => {
  const env = main(t, {}, {}, { loadEntries: steam.loadEntries, saveEntries: steam.saveEntries });
  const row = { source: 'folder', folder: 'gog://101', display: 'Fixture game', exe: 'C:/Games/bin/game.exe',
    startDir: 'C:/Games', launchOptions: '-conf "game config"', addOnly: true };
  const apply = () => env.invoke('steam:add', { rows: [{ ...row }], kinds: [] });
  assert.equal((await apply()).added, 1);
  const [entry] = steam.loadEntries(env.root, '1');
  assert.deepEqual([entry.Exe, entry.StartDir, entry.LaunchOptions], ['"' + row.exe + '"', row.startDir, row.launchOptions]);
  entry.LaunchOptions = '--user-edited';
  steam.saveEntries(env.root, '1', [entry]);
  assert.equal((await apply()).updated, 0);
  assert.deepEqual(steam.loadEntries(env.root, '1'), [entry]);
});

it('keeps games that share a store launcher separate on import and reimport', async t => {
  const env = main(t, {}, {}, { loadEntries: steam.loadEntries, saveEntries: steam.saveEntries });
  const rows = ['One', 'Two'].map((display, i) => ({ source: 'folder', folder: 'ubisoft://' + i, display,
    exe: path.join(env.root, 'upc.exe'), launchOptions: 'uplay://launch/' + i + '/0', addOnly: true }));
  const apply = () => env.invoke('steam:add', { rows: structuredClone(rows), kinds: [] });
  assert.equal((await apply()).added, 2);
  assert.equal((await apply()).added, 0);
  const before = steam.loadEntries(env.root, '1');
  assert.deepEqual(before.map(e => e.LaunchOptions), rows.map(r => r.launchOptions));
  const rename = { ...rows[0], addOnly: false, shortcutIdx: 0, appid: before[0].appid, display: 'Two' };
  const result = await env.invoke('steam:add', { rows: [rename], kinds: [] });
  assert.equal(result.rows.length, 0);
  assert.match(result.lines.join(' '), /same Steam ID/);
  assert.deepEqual(steam.loadEntries(env.root, '1'), before);
  const stale = steam.findStaleShortcuts(before);
  assert.equal((await env.invoke('steam:remove', { rows: stale.slice(1) })).removed, 1);
  assert.deepEqual(steam.loadEntries(env.root, '1'), before.slice(0, 1));
});

it('saves art drafts and rejects stale accounts or save errors', async t => {
  let file;
  let failSave = false;
  const env = main(t, {}, {}, {}, value => {
    if (failSave) throw new Error('disk full');
    store.writeFileAtomic(file, JSON.stringify(value));
  });
  file = path.join(env.root, 'draft-config.json');
  const scope = JSON.stringify([store.folderKey(env.root), '1']);
  const draft = { art: { grid: { file: 'C:/missing/image.png' } }, sgdbId: 7 };
  env.invoke('steam:drafts-save', { scope, updates: { 'steam:123': draft } });
  env.invoke('steam:drafts-save', { scope, updates: { 'steam:456': draft } });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).steam_art_drafts[scope], {
    'steam:123': draft, 'steam:456': draft,
  });
  env.cfg.steam_user_id = '2';
  assert.throws(() => env.invoke('steam:drafts-save', { scope, updates: { 'steam:123': null } }), /account changed/);
  env.cfg.steam_user_id = '1';
  failSave = true;
  assert.throws(() => env.invoke('steam:drafts-save', { scope, updates: { 'steam:123': null } }), /disk full/);
  assert.deepEqual(env.cfg.steam_art_drafts[scope]['steam:123'], draft);
  failSave = false;
  env.invoke('steam:drafts-save', { scope, updates: { 'steam:123': null } });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file)).steam_art_drafts[scope]), ['steam:456']);
  assert.deepEqual(env.calls, []);
});

it('uses the game name for cached Desktop matches', async t => {
  const env = main(t);
  env.cfg.api_key = 'fixture';
  store.rememberSgdb(env.cfg, 'C:/Games/Game', 7);
  const result = await env.invoke('match:auto', { persist: false,
    rows: [{ source: 'desktop', folder: 'C:/Games/Game', display: 'Game', sgdbName: '(cached)' }] });
  assert.equal(result.rows[0].sgdbId, 7);
  assert.equal(result.rows[0].sgdbName, 'Game');
  assert.equal(result.rows[0].display, 'Game');
});

it('uses official Steam artwork URLs', () => {
  const { officialArtworkUrls } = require('../src/main/sgdb');
  const urls = officialArtworkUrls(123, 'grid', { library_capsule_full: { image: { english: 'https://cdn.cloudflare.steamstatic.com/capsule.jpg' } } });
  assert.ok(urls.includes('https://cdn.cloudflare.steamstatic.com/capsule.jpg'));
  assert.ok(!officialArtworkUrls(123, 'grid', { library_capsule: 'https://evilsteamstatic.com/image.jpg' }).includes('https://evilsteamstatic.com/image.jpg'));
});

it('restores default artwork and lets Purge undo it', async t => {
  const env = main(t);
  fs.mkdirSync(env.grid, { recursive: true });
  const file = path.join(env.grid, '123p.png');
  fs.writeFileSync(file, 'custom image');
  const result = await env.download(native({ grid: { reset: true } }), { kinds: [] });
  assert.equal(result.saved, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.rows[0].art.grid, undefined);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(env.calls, []);
  await env.invoke('steam:purge', { dryRun: false });
  assert.equal(fs.readFileSync(file, 'utf8'), 'custom image');
});

it('backs up non-Steam artwork before replacing it', async t => {
  const env = main(t);
  const row = { source: 'folder', folder: 'fixture', display: 'Game', exe: 'C:/Games/game.exe',
    art: { grid: { url: 'https://test.invalid/chosen.jpg' } } };
  const stem = steam.gridStemFor(steam.quoteExe(row.exe), row.display);
  fs.mkdirSync(env.grid, { recursive: true });
  const original = path.join(env.grid, `${stem}p.png`);
  fs.writeFileSync(original, 'original grid');
  const result = await env.download(row, { kinds: [] });
  assert.equal(result.saved, 1);
  assert.equal(fs.existsSync(original), false);
  await env.invoke('steam:purge', { dryRun: false });
  assert.equal(fs.readFileSync(original, 'utf8'), 'original grid');
  assert.equal(fs.existsSync(path.join(env.grid, `${stem}p.jpg`)), false);
});

it('keeps logo settings and backs up position changes', async t => {
  const env = main(t);
  fs.mkdirSync(env.grid, { recursive: true });
  const file = path.join(env.grid, '123.json');
  const initial = { nVersion: 1, logoPosition: { pinnedPosition: 'BottomLeft', nWidthPct: 60, nHeightPct: 40 }, other: true };
  fs.writeFileSync(file, JSON.stringify(initial));
  const row = native();
  row.logoPosition = { pinnedPosition: 'CenterCenter' };
  let result = await env.download(row, { kinds: [] });
  assert.equal(result.saved, 1);
  assert.equal(JSON.parse(fs.readFileSync(file)).other, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).logoPosition, { ...initial.logoPosition, pinnedPosition: 'CenterCenter' });
  row.logoPosition = null;
  result = await env.download(row, { kinds: [] });
  assert.equal(result.saved, 1);
  assert.equal(JSON.parse(fs.readFileSync(file)).logoPosition, undefined);
  await env.invoke('steam:purge', { dryRun: false });
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), initial);
});

it('still saves artwork when stock lookup fails', async t => {
  const env = main(t, new Error('offline metadata'));
  const result = await env.download();
  assert.equal(result.saved, 1);
  assert.deepEqual(Array.from(result.rows[0].appliedKinds), ['grid']);
});

it('reports restored artwork and failed icons separately', async t => {
  const env = main(t);
  const result = await env.download(native({ grid: { reset: true }, icon: { reset: true } }), { kinds: [] });
  assert.equal(result.saved, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(Array.from(result.rows[0].appliedKinds), ['grid']);
  assert.equal(result.rows[0].art.grid, undefined);
  assert.equal(result.rows[0].art.icon.reset, true);
  assert.deepEqual(Array.from(result.rows[0].failedKinds), ['icon']);
});

it('blocks account changes and data wipes while artwork saves', async t => {
  let release;
  const env = main(t, {}, {}, { isSteamRunning: () => new Promise(resolve => { release = resolve; }) });
  const writing = env.download();
  assert.throws(() => env.invoke('cfg:set', { steam_user_id: '2' }), /already being applied/);
  assert.throws(() => env.invoke('app:wipe-data'), /already being applied/);
  assert.equal(env.cfg.steam_user_id, '1');
  release(false);
  await writing;
  env.invoke('cfg:set', { steam_user_id: '2' });
  assert.equal(env.cfg.steam_user_id, '2');
});

it('times out when an SGDB response body stalls', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => ({ ok: true, status: 200,
    json: () => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) }));
  await assert.rejects(new SGDBClient('fixture', 10).searchGame('Game'), /Network error/);
});

it('stops oversized downloads without a size header', async t => {
  let cancelled = false;
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, body: (async function* () {
    try { yield Buffer.alloc(4); yield Buffer.alloc(4); assert.fail('must stop reading at the limit'); }
    finally { cancelled = true; }
  })() }));
  await assert.rejects(new SGDBClient().downloadBytes('https://test.invalid/image', 7), /size limit/);
  assert.equal(cancelled, true);
});

it('keeps settings unchanged when saving fails', t => {
  const env = main(t, {}, {}, {}, () => { throw new Error('settings locked'); });
  assert.throws(() => env.invoke('cfg:set', { steam_user_id: '2' }), /settings locked/);
  assert.equal(env.cfg.steam_user_id, '1');
});

it('closes Steam to save artwork, then reopens it once', async t => {
  const events = [];
  const env = main(t, {}, {}, {
    isSteamRunning: async () => true,
    closeSteam: async () => events.push('closed'),
    launchSteam: async () => { assert.ok(env.calls.includes('download')); events.push('opened'); },
  });
  const result = await env.download();
  assert.equal(result.saved, 1);
  assert.deepEqual(events, ['closed', 'opened']);
});

it('does not write when Steam refuses to close', async t => {
  const env = main(t, {}, {}, {
    isSteamRunning: async () => true,
    closeSteam: async () => { throw new Error('Steam did not exit'); },
    launchSteam: async () => assert.fail('must not launch another client'),
  });
  await assert.rejects(env.download(), /Steam did not exit/);
  assert.deepEqual(env.calls, []);
});

it('stops writes when checking Steam fails', async t => {
  const filename = path.join(__dirname, '../src/main/steam.js');
  const realRequire = createRequire(filename);
  const module = { exports: {} };
  let error = new Error('tasklist timed out');
  let output = '';
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, process: { platform: 'win32' },
    require: name => name === 'child_process' ? { execFile: (_file, _args, options, callback) => {
      assert.ok(options.timeout > 0);
      callback(error, output);
    } } : realRequire(name),
  }, { filename });
  const env = main(t, {}, {}, { isSteamRunning: module.exports.isSteamRunning });
  await assert.rejects(env.download(), /Could not check whether Steam is running/);
  assert.deepEqual(env.calls, []);
  error = null;
  assert.equal(await module.exports.isSteamRunning(), false);
  output = 'steam.exe 1234 Console';
  assert.equal(await module.exports.isSteamRunning(), true);
});

it('keeps a successful artwork result when reopening Steam fails', async t => {
  const env = main(t, {}, {}, {
    isSteamRunning: async () => true, closeSteam: async () => {},
    launchSteam: async () => { throw new Error('launch denied'); },
  });
  const result = await env.download();
  assert.equal(result.saved, 1);
  assert.match(result.warning, /launch denied/);
});

it('reopens Steam and unlocks writes after a failure', async t => {
  let reopened = 0;
  const env = main(t, {}, {}, {
    isSteamRunning: async () => true, closeSteam: async () => {},
    launchSteam: async () => { reopened++; },
    loadEntries: () => { throw new Error('unreadable shortcuts'); },
  });
  await assert.rejects(env.download({ ...native(), source: 'folder' }), /unreadable shortcuts/);
  assert.equal(reopened, 1);
  assert.equal((await env.download()).saved, 1);
});

it('closes Steam for removal and Purge, but not previews', async t => {
  for (const operation of ['steam:remove', 'steam:purge']) {
    const events = [];
    const entry = steam.buildEntry({ appName: 'Fixture', exePath: 'C:/Fixture/game.exe', tags: [steam.MANAGED_TAG] });
    const env = main(t, {}, {}, {
      isSteamRunning: async () => true,
      closeSteam: async () => { events.push('close'); },
      launchSteam: async () => { events.push('open'); },
      loadEntries: () => { events.push('read'); return [entry]; },
      saveEntries: (_path, _user, entries) => { assert.equal(entries.length, 0); events.push('write'); return null; },
    });
    await env.invoke('steam:purge', { dryRun: true });
    assert.deepEqual(events, ['read']);
    events.length = 0;
    await env.invoke(operation, { dryRun: false, rows: [{ exe: 'C:/Fixture/game.exe' }] });
    assert.deepEqual(events, ['close', 'read', 'write', 'open']);
  }
});

it('reports saved Desktop shortcuts even if settings fail', async (t) => {
  const row = { id: 'link:saved', display: 'Game', shortcut: 'saved.lnk' };
  const env = main(t, {}, { apply: async () => [{ id: 'exe:new', ok: true, row }] }, {}, () => { throw new Error('config denied'); });
  const [result] = await env.invoke('desktop:apply', []);
  assert.equal(result.ok, true);
  assert.equal(result.row.shortcut, row.shortcut);
  assert.match(result.warning, /config denied/);
  assert.equal(env.cfg.desktop_overrides[row.id].display, 'Game');
});

it('saves the match and exe after a Desktop shortcut changes', async t => {
  const row = { id: 'link:saved', display: 'Game', exe: 'game.exe', sgdbId: 7, sgdbName: 'Matched game', signature: 'new' };
  const env = main(t, {}, { apply: async () => [{ id: row.id, ok: false, refreshed: true, row }] });
  await env.invoke('desktop:apply', []);
  assert.equal(env.cfg.desktop_overrides[row.id].sgdbId, 7);
  assert.equal(env.cfg.desktop_overrides[row.id].exe, row.exe);
  assert.equal(env.cfg.desktop_overrides[row.id].signature, 'new');
});

it('keeps manually added exes and skips missing ones', async (t) => {
  const env = main(t);
  const exe = path.join(env.root, 'manual.exe');
  fs.writeFileSync(exe, 'fixture');
  env.invoke('cfg:set', { steam_executables: [{ folder: exe, exePath: exe }, { folder: exe, exePath: exe },
    { exePath: path.join(env.root, 'missing.exe') }] });
  const rows = await env.invoke('scan:start', { roots: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].exePath, exe);
  assert.equal(env.cfg.desktop_executables.length, 0);
});

it('updates managed Steam shortcuts without duplicates', async (t) => {
  const entries = [steam.buildEntry({ appName: 'Old name', exePath: 'C:/Games/game.exe', tags: [steam.MANAGED_TAG] })];
  let writes = 0;
  const env = main(t, {}, {}, { loadEntries: () => entries, saveEntries: () => { writes++; return null; } });
  const result = await env.invoke('steam:add', { rows: [{ source: 'shortcut', managed: true,
    shortcutIdx: 0, appid: entries[0].appid, folder: 'shortcut://fixture', display: 'New name', exe: 'C:/Games/game.exe', art: {} }], kinds: [] });
  assert.equal(result.added, 0);
  assert.equal(result.updated, 1);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].AppName, 'New name');
  assert.equal(writes, 1);
});

it('adds a shortcut with only explicitly chosen artwork', async (t) => {
  let entries = [];
  const env = main(t, {}, {}, { loadEntries: () => entries, saveEntries: (_sp, _uid, list) => { entries = list; return null; } });
  const row = { source: 'folder', folder: 'C:/Games/Game', display: 'Game', exe: 'C:/Games/game.exe',
    art: { grid: { url: 'https://test.invalid/chosen.jpg' },
      hero: { url: 'https://test.invalid/suggested.jpg', automatic: true } } };
  const result = await env.invoke('steam:add', { rows: [row], kinds: ['grid', 'hero', 'logo'] });
  assert.equal(result.added, 1);
  assert.equal(result.artworkSaved, 1);
  assert.equal(result.artworkFailed, 0);
  assert.equal(result.rows[0].appliedKinds.join(), 'grid');
  assert.equal(entries.length, 1);
  const stem = steam.gridStemFromEntry(entries[0]);
  assert.equal(fs.readFileSync(steam.artDest(env.grid, stem, 'grid', '.jpg'), 'utf8'), 'new artwork');
  assert.equal(fs.existsSync(steam.artDest(env.grid, stem, 'hero', '.jpg')), false);
  assert.equal(fs.existsSync(steam.artDest(env.grid, stem, 'logo', '.jpg')), false);
  assert.equal(env.artworkQueries.length, 0);
});

it('keeps shortcut settings when writing to Steam fails', async t => {
  const original = steam.buildEntry({ appName: 'Game', exePath: 'C:/Games/game.exe', tags: [steam.MANAGED_TAG] });
  const env = main(t, {}, {}, { loadEntries: () => [structuredClone(original)],
    saveEntries: () => { throw new Error('EACCES fixture'); } });
  const folder = `shortcut://${original.appid}`;
  const key = store.folderKey(folder);
  env.cfg.title_map[key] = 'Saved game';
  env.cfg.exe_map[key] = 'game.exe';
  store.rememberSgdb(env.cfg, folder, 7);
  env.cfg.steam_launch[key] = { startDir: 'C:/Original', launchOptions: '--saved' };
  const before = structuredClone(env.cfg);
  await assert.rejects(env.invoke('steam:add', { kinds: [], rows: [{ source: 'shortcut', shortcutIdx: 0,
    appid: original.appid, folder, sgdbId: 7, exe: 'C:/Games/game.exe', display: 'Renamed' }] }), /EACCES fixture/);
  assert.deepEqual(env.cfg, before);
});

it('backs up launch settings across renames and edits', async t => {
  const original = steam.buildEntry({ appName: 'Game', exePath: 'C:/Games/game.exe', startDir: 'C:/Original', launchOptions: '--original', tags: [steam.MANAGED_TAG] });
  const entries = [{ ...original }];
  const env = main(t, {}, {}, { loadEntries: () => entries, saveEntries: () => null });
  fs.mkdirSync(env.grid, { recursive: true });
  fs.writeFileSync(path.join(env.grid, `${steam.gridStemFromEntry(original)}p.png`), 'original grid');
  const apply = (display, launchSettings) => env.invoke('steam:add', { kinds: [], rows: [{
    source: 'shortcut', shortcutIdx: 0, appid: entries[0].appid, folder: `shortcut://${entries[0].appid}`,
    sgdbId: 7, exe: 'C:/Games/game.exe', display, launchSettings,
  }] });
  await apply('Renamed');
  assert.equal(fs.readFileSync(path.join(env.grid, `${steam.gridStemFromEntry(entries[0])}p.png`), 'utf8'), 'original grid');
  assert.equal(entries[0].StartDir, original.StartDir);
  assert.equal(entries[0].LaunchOptions, '--original');
  assert.equal(store.sgdbIdFor(env.cfg, `shortcut://${entries[0].appid}`), 7);
  for (const launchOptions of ['--windowed "two words"', '']) {
    const result = await apply(`Game ${launchOptions}`, { startDir: 'C:/New directory', launchOptions });
    assert.equal(result.updated, 1);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].StartDir, 'C:/New directory');
    assert.equal(entries[0].LaunchOptions, launchOptions);
  }
  const fields = env.changes().fields;
  for (const field of ['AppName', 'StartDir', 'LaunchOptions']) {
    const saved = fields.filter(item => item.field === field);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].before, original[field]);
    assert.equal(saved[0].appid, entries[0].appid);
  }
  const copied = path.join(env.grid, `${steam.gridStemFromEntry(entries[0])}p.png`);
  assert.equal(fs.readFileSync(copied, 'utf8'), 'original grid');
  await env.invoke('steam:purge', { dryRun: false });
  assert.equal(fs.existsSync(copied), false);
  assert.equal(fs.readFileSync(path.join(env.grid, `${steam.gridStemFromEntry(original)}p.png`), 'utf8'), 'original grid');
});

it('uses exe icons for Steam and non-Steam games', async (t) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jB7kAAAAASUVORK5CYII=', 'base64');
  for (const source of ['steam', 'folder']) {
    const env = main(t, { icon: 'a'.repeat(40) }, { preview: async (file, index) => {
      assert.equal(file, 'chosen.exe'); assert.equal(index, 0);
      return `data:image/png;base64,${png.toString('base64')}`;
    } });
    const row = { ...native({ icon: { file: 'chosen.exe' } }), source, exe: 'C:/Games/game.exe' };
    const result = await env.download(row, { kinds: ['icon'] });
    assert.equal(result.saved, 1);
    assert.equal(result.failed, 0);
    const dest = source === 'steam' ? result.rows[0].art.icon.appliedFile
      : steam.artDest(env.grid, steam.gridStemFor(steam.quoteExe(row.exe), row.display), 'icon', '.png');
    assert.deepEqual(fs.readFileSync(dest), png);
  }
});

it('reads cached Steam artwork and prefers custom images', async (t) => {
  const env = main(t, new Error('metadata unavailable'));
  const cache = path.join(env.root, 'appcache', 'librarycache');
  const files = { grid: 'capsule-hash/library_capsule.jpg', hero: 'hero-hash/library_hero.jpg',
    logo: 'logo.png', wide: 'header.jpg', icon: 'a'.repeat(40) + '.jpg' };
  const parts = [Buffer.from([0, 0, 0, 48, 0, 0]), Buffer.from('123\0')];
  for (const [index, relative] of Object.values(files).entries()) {
    const file = path.join(cache, '123', relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'cached artwork');
    parts.push(Buffer.from(`\x01${index}f\0${relative}\0`));
  }
  parts.push(Buffer.from([8, 8, 8, 8]));
  fs.writeFileSync(path.join(cache, 'assetcache.vdf'), Buffer.concat(parts));
  for (const [kind, relative] of Object.entries(files)) {
    const item = await env.invoke('art:current', { row: native(), kind });
    assert.equal(item.file, path.join(cache, '123', relative));
    assert.ok(item.url.endsWith(Buffer.from('cached artwork').toString('base64')));
  }
  fs.mkdirSync(env.grid, { recursive: true });
  const custom = path.join(env.grid, '123p.png');
  fs.writeFileSync(custom, 'custom artwork');
  assert.equal((await env.invoke('art:current', { row: native(), kind: 'grid' })).file, custom);
  assert.equal((await env.invoke('art:current', { row: native(), kind: 'grid', stock: true })).file,
    path.join(cache, '123', files.grid));
  assert.equal(await env.invoke('art:current', { row: native(), kind: 'invalid' }), null);
  assert.deepEqual(env.calls, []);
});

it('looks up stock artwork using the original Steam game', async () => {
  const client = new SGDBClient('test');
  const requests = [];
  client._getJson = async (url) => {
    requests.push(url);
    return url.startsWith('/games/steam/') ? { id: 7, name: 'Game' } : {
      external_platform_data: { steam: [{ id: '456', metadata: { icon: 'wrong' } }, { id: '123', metadata: { icon: 'right' } }] },
    };
  };
  assert.equal((await client.steamMetadata(123)).icon, 'right');
  assert.deepEqual(requests, ['/games/steam/123', '/games/id/7?platformdata=steam']);
  await assert.rejects(client.steamMetadata(789), /Could not check stock/);
});

it('passes artwork pagination and filters to SGDB', async () => {
  const client = new SGDBClient('fixture');
  client._getJson = async url => {
    const parsed = new URL(url, 'https://www.steamgriddb.com');
    assert.equal(parsed.pathname, '/icons/game/7');
    assert.equal(parsed.searchParams.get('page'), '2');
    assert.equal(parsed.searchParams.get('limit'), '30');
    assert.equal(parsed.searchParams.get('types'), 'static');
    return [];
  };
  await client.icons(7, { page: 2, limit: 30, types: 'static' });
});

it('passes selected filters to SGDB and omits cleared sizes', async t => {
  const env = main(t);
  await env.invoke('art:list', { sgdbId: 7, kind: 'icon', filters: {
    static: false, animated: true, untagged: false, nsfw: true, humor: true, epilepsy: false,
    styles: ['custom'], mimes: ['image/png'], dimensions: ['256'],
  } });
  const params = new URLSearchParams(new SGDBClient('fixture').buildParams(env.artworkQueries.at(-1)));
  assert.equal(params.get('types'), 'animated');
  assert.equal(params.get('oneoftag'), 'nsfw,humor');
  assert.equal(params.get('nsfw'), 'any');
  assert.equal(params.get('styles'), 'custom');
  assert.equal(params.get('mimes'), 'image/png');
  assert.equal(params.get('dimensions'), '256');
  await env.invoke('art:list', { sgdbId: 7, kind: 'grid', filters: { dimensions: [] } });
  assert.equal(new URLSearchParams(new SGDBClient('fixture').buildParams(env.artworkQueries.at(-1))).has('dimensions'), false);
});

it('Purge restores original artwork after repeated replacements', async (t) => {
  const env = main(t);
  fs.mkdirSync(env.grid, { recursive: true });
  const original = path.join(env.grid, '123p.png');
  const replacement = path.join(env.grid, '123p.jpg');
  fs.writeFileSync(original, 'original');
  for (let i = 0; i < 2; i++) await env.download();
  assert.equal(fs.existsSync(original), false);
  const plan = await env.invoke('steam:purge', { dryRun: true });
  assert.equal(plan.restoreFiles.length, 1);
  assert.equal(plan.deleteFiles.length, 1);
  const result = await env.invoke('steam:purge', { dryRun: false });
  assert.equal(result.failedFiles.length, 0);
  assert.equal(fs.readFileSync(original, 'utf8'), 'original');
  assert.equal(fs.existsSync(replacement), false);
  assert.ok(!env.calls.includes('write shortcuts'));
  assert.equal(env.changes().files.length, 0);
});

it('leaves later user artwork changes alone during Purge', async (t) => {
  const env = main(t);
  await env.download();
  const dest = path.join(env.grid, '123p.jpg');
  fs.writeFileSync(dest, 'user replacement');
  const result = await env.invoke('steam:purge', { dryRun: false });
  assert.equal(result.skippedFiles.length, 1);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'user replacement');
});

it('does not apply earlier automatic picks to a native game', async t => {
  const env = main(t);
  const result = await env.download(native({ grid: { url: 'https://test.invalid/grid.jpg', automatic: true } }));
  assert.equal(result.saved, 0);
  assert.ok(!env.calls.includes('download'));
});

it('saves native Steam icons and lets Purge restore them', async (t) => {
  const hash = 'a'.repeat(40);
  const metadata = { icon: hash };
  const env = main(t, metadata, {}, { currentArtwork: (...args) => metadata.icon ? steam.currentArtwork(...args) : icon });
  const icon = path.join(env.root, 'appcache', 'librarycache', '123', `${hash}.jpg`);
  fs.mkdirSync(path.dirname(icon), { recursive: true });
  fs.writeFileSync(icon, 'original icon');
  const result = await env.download(native({ icon: { url: 'https://test.invalid/icon.png' } }), { kinds: [], onlyMissing: true });
  assert.equal(result.saved, 1);
  assert.equal(fs.readFileSync(icon, 'utf8'), 'new artwork');
  assert.equal(result.rows[0].art.icon.appliedFile, icon);
  const stock = await env.invoke('art:current', { row: native(), kind: 'icon', stock: true });
  assert.notEqual(stock.file, icon);
  assert.ok(stock.url.endsWith(Buffer.from('original icon').toString('base64')));
  await env.invoke('steam:purge', { dryRun: false });
  assert.equal(fs.readFileSync(icon, 'utf8'), 'original icon');
  assert.equal(fs.readdirSync(env.grid).length, 0);
  metadata.icon = '';
  const fallback = await env.download(native({ icon: { url: 'https://test.invalid/icon.png' } }), { kinds: [] });
  assert.equal(fallback.saved, 1);
  assert.equal(fs.readFileSync(icon, 'utf8'), 'new artwork');
});


it('returns no stock preview when every URL is missing', async t => {
  const env = main(t);
  const result = await env.invoke('art:official', { row: native({}, 228980), kind: 'grid' });
  assert.equal(result, null);
});

it('keeps failed keys and resets checks when the key changes', async t => {
  const env = main(t);
  await env.invoke('cfg:set', { api_key: 'saved-key' });
  const result = await env.invoke('key:validate', 'saved-key');
  assert.equal(result.ok, false);
  assert.equal(env.cfg.api_key, 'saved-key');
  assert.equal(env.cfg.api_key_check.ok, false);
  await env.invoke('cfg:set', { api_key: 'replacement' });
  await env.invoke('key:validate', 'saved-key');
  assert.equal(env.cfg.api_key, 'replacement');
  assert.equal(env.cfg.api_key_check, null);
});
