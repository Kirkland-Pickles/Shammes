'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { discoverGog } = require('./gog');
const run = promisify(execFile);

async function ps(script, env) {
  const command = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n$ErrorActionPreference = 'Stop'\n" + script;
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(command, 'utf16le').toString('base64')], { windowsHide: true, timeout: 30000, maxBuffer: 8 << 20, env })
    .catch(() => { throw new Error('Could not read the library. If the launcher is open, close it and try again.'); });
  return JSON.parse(stdout);
}

async function stat(file) {
  try { return await fs.stat(file); }
  catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e; }
}
async function list(dir) {
  try { return await fs.readdir(dir, { withFileTypes: true }); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}

function game(exePath, id, displayName, launchOptions) {
  return { exePath, id, displayName, launchOptions, startDir: path.dirname(exePath) };
}
function safeId(id) { return typeof id === 'string' && /^[\w.:-]+$/.test(id); }

async function epic(env, settings) {
  settings ??= await ps(String.raw`$data = (Get-ItemProperty 'HKLM:\SOFTWARE\WOW6432Node\Epic Games\EpicGamesLauncher' -ErrorAction SilentlyContinue).AppDataPath
$cmd = (Get-Item 'Registry::HKEY_CLASSES_ROOT\com.epicgames.launcher\shell\open\command' -ErrorAction SilentlyContinue)
@{data=[string]$data; command=$(if ($cmd) {$cmd.GetValue('')} else {''})} | ConvertTo-Json`);
  const exe = settings.command?.match(/^"([^"]+\.exe)"/i)?.[1] || path.join(env['ProgramFiles(x86)'],
    'Epic Games/Launcher/Portal/Binaries/Win64/EpicGamesLauncher.exe');
  if (!(await stat(exe))?.isFile()) return [];
  const dir = path.join(settings.data || path.join(env.ProgramData, 'Epic/EpicGamesLauncher/Data'), 'Manifests');
  const games = [];
  for (const item of await list(dir)) {
    if (!item.isFile() || !item.name.toLowerCase().endsWith('.item')) continue;
    let m;
    try { m = JSON.parse((await fs.readFile(path.join(dir, item.name), 'utf8')).replace(/^\uFEFF/, '')); }
    catch (e) { if (e instanceof SyntaxError || e.code === 'ENOENT') continue; throw e; }
    if (!m || m.bIsIncompleteInstall || !m.DisplayName || !m.LaunchExecutable || !m.InstallLocation
        || (m.MainGameAppName && m.MainGameAppName !== m.AppName)) continue;
    const ids = [m.CatalogNamespace, m.CatalogItemId, m.AppName];
    if (!ids.every(safeId) || !(await stat(path.resolve(m.InstallLocation, m.LaunchExecutable)))?.isFile()) continue;
    const id = ids.map(encodeURIComponent).join('%3A');
    games.push(game(exe, id, m.DisplayName, 'com.epicgames.launcher://apps/' + id + '?action=launch&silent=true'));
  }
  return games;
}

async function ea(env, registeredCommand) {
  const dir = path.join(env.ProgramData, 'Origin/LocalContent');
  const folders = await list(dir);
  if (!folders.length) return [];
  const command = registeredCommand ?? await ps(String.raw`$key = Get-Item 'Registry::HKEY_CLASSES_ROOT\eadm\shell\open\command' -ErrorAction SilentlyContinue
ConvertTo-Json -InputObject $(if ($key) {$key.GetValue('')} else {''})`);
  const candidates = [command?.match(/^"([^"]+\.exe)"/i)?.[1]];
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean))
    candidates.push(path.join(base, 'Electronic Arts/EA Desktop/EA Desktop/EADesktop.exe'), path.join(base, 'Origin/Origin.exe'));
  let exe;
  for (const file of candidates) if (file && (await stat(file))?.isFile()) { exe = file; break; }
  if (!exe) return [];
  const games = [];
  for (const folder of folders.filter(f => f.isDirectory())) {
    const location = path.join(dir, folder.name);
    for (const file of await list(location)) {
      if (!file.isFile() || !file.name.toLowerCase().endsWith('.mfst')) continue;
      const values = new URLSearchParams(await fs.readFile(path.join(location, file.name), 'utf8'));
      const id = values.get('id');
      if (values.get('currentstate') !== 'kReadyToStart' || !safeId(id)) continue;
      const uri = /origin\.exe$/i.test(exe) ? 'origin2://game/launch?offerIds=' + id + '&autoDownload=1&authCode=&cmdParams=' : 'link2ea://launchgame/' + id;
      games.push(game(exe, id, folder.name, '"' + uri + '"'));
    }
  }
  return games;
}

async function ubisoft(env, settings) {
  settings ??= await ps(String.raw`$base = 'HKLM:\SOFTWARE\WOW6432Node'
$root = "$base\Ubisoft\Launcher"
$launcher = (Get-ItemProperty $root -ErrorAction SilentlyContinue).InstallDir
$games = foreach ($k in Get-ChildItem "$root\Installs" -ErrorAction SilentlyContinue) {
  $id = $k.PSChildName
  $name = (Get-ItemProperty "$base\Microsoft\Windows\CurrentVersion\Uninstall\Uplay Install $id" -ErrorAction SilentlyContinue).DisplayName
  if ($name) {@{id=$id; name=$name; dir=$k.GetValue('InstallDir')}}
}
@{launcher=[string]$launcher; games=@($games)} | ConvertTo-Json`);
  if (!settings.launcher) return [];
  const exe = path.join(settings.launcher, 'upc.exe');
  if (!(await stat(exe))?.isFile()) return [];
  const games = [];
  for (const row of settings.games) if (/^\d+$/.test(row.id) && row.dir && (await stat(row.dir))?.isDirectory())
    games.push(game(exe, row.id, row.name, 'uplay://launch/' + row.id + '/0'));
  return games;
}

async function sqliteLibrary(source, env) {
  const amazon = source === 'amazon';
  const exe = path.join(env.LOCALAPPDATA, amazon ? 'Amazon Games/App/Amazon Games.exe' : 'itch/itch-setup.exe');
  const file = amazon ? path.join(env.LOCALAPPDATA, 'Amazon Games/Data/Games/Sql/GameInstallInfo.sqlite')
    : path.join(env.APPDATA, 'itch/db/butler.db');
  if (!(await stat(exe))?.isFile() || !(await stat(file))?.isFile()) return [];
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const sql = amazon ? 'SELECT Id AS id, ProductTitle AS name FROM DbSet WHERE Installed = 1'
      : 'SELECT DISTINCT games.id, games.title AS name FROM caves JOIN games ON games.id = caves.game_id';
    return db.prepare(sql).all().filter(r => r.name && (amazon ? safeId(String(r.id)) : /^\d+$/.test(r.id)))
      .map(r => game(exe, String(r.id), r.name, amazon ? 'amazon-games://play/' + r.id : '--appname itch --run-game ' + r.id));
  } finally { db.close(); }
}

async function playnite(env) {
  const dir = path.join(env.LOCALAPPDATA, 'Playnite');
  const exe = path.join(dir, 'Playnite.DesktopApp.exe');
  const database = path.join(env.APPDATA, 'Playnite/library/games.db');
  if (!(await stat(exe))?.isFile() || !(await stat(database))?.isFile()) return [];
  const rows = await ps(String.raw`Add-Type -Path $env:SHAMMES_LITEDB
$stream = [IO.MemoryStream]::new()
try {
  $file = [IO.File]::Open($env:SHAMMES_LIBRARY, 'Open', 'Read', 'ReadWrite')
  try { $file.CopyTo($stream) } finally { $file.Dispose() }
  $stream.Position = 0
  $db = [LiteDB.LiteDatabase]::new($stream)
  $steamPlugin = [guid]'cb91dfc9-b977-43bf-8e70-55f46e410fab'
  $rows = foreach ($collection in $db.GetCollectionNames()) {
    if ($collection -notin 'game', 'games') {continue}
    foreach ($g in $db.GetCollection($collection).FindAll()) {
      if ($g['IsInstalled'].AsBoolean -and $g['PluginId'].RawValue -ne $steamPlugin) {
        @{id=$g['_id'].AsGuid.ToString(); name=$g['Name'].AsString}
      }
    }
  }
  ConvertTo-Json -InputObject @($rows) -Compress
} finally { if ($db) {$db.Dispose()}; $stream.Dispose() }`, { ...process.env, SHAMMES_LITEDB: path.join(dir, 'LiteDB.dll'), SHAMMES_LIBRARY: database });
  return rows.map(r => game(exe, r.id, r.name, '--hidesplashscreen --start ' + r.id));
}

async function discoverLibrary(source, env = process.env) {
  const providers = { gog: () => discoverGog(), epic, ea, ubisoft, amazon: e => sqliteLibrary('amazon', e),
    itch: e => sqliteLibrary('itch', e), playnite };
  if (!Object.hasOwn(providers, source)) throw new Error('Unknown game library.');
  const games = await providers[source](env);
  return [...new Map(games.map(g => [g.id, g])).values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}

module.exports = { discoverLibrary, epic, ea, ubisoft };
