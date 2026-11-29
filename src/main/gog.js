'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);

async function installedEntries() {
  if (process.platform !== 'win32') return [];
  const script = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    "$paths = foreach ($hive in 'HKLM:', 'HKCU:') { foreach ($view in 'SOFTWARE', 'SOFTWARE\\WOW6432Node') {",
    '  "$hive\\$view\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*_is1"',
    '} }',
    '$entries = Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue | Where-Object {',
    "  $_.Publisher -eq 'GOG.com' -and $_.PSChildName -match '^\\d+_is1$' -and $_.InstallLocation",
    '} | Select-Object PSChildName, DisplayName, InstallLocation',
    'ConvertTo-Json -InputObject @($entries) -Compress',
  ].join('\n');
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { windowsHide: true, timeout: 15000 });
  return JSON.parse(stdout);
}

async function discoverGog(entries) {
  const games = new Map();
  for (const entry of entries ?? await installedEntries()) {
    const id = entry.PSChildName.split('_')[0];
    const dir = entry.InstallLocation;
    try {
      const data = await fs.readFile(path.join(dir, 'goggame-' + id + '.info'), 'utf8');
      const info = JSON.parse(data.replace(/^\uFEFF/, ''));
      if (info.rootGameId && String(info.rootGameId) !== id) continue;
      const task = info.playTasks?.find(task => task?.isPrimary === true && (!task.type || task.type === 'FileTask'));
      if (!task || typeof task.path !== 'string' || !/\.exe$/i.test(task.path)) continue;
      const exePath = path.resolve(dir, task.path);
      const startDir = path.resolve(dir, task.workingDir || '.');
      const relativePaths = [exePath, startDir].map(file => path.relative(dir, file));
      if (relativePaths.some(file => file.split(path.sep)[0] === '..' || path.isAbsolute(file))) continue;
      if (!(await fs.stat(exePath)).isFile() || !(await fs.stat(startDir)).isDirectory()) continue;
      const displayName = entry.DisplayName || info.name;
      if (!displayName) continue;
      games.set(exePath.toLowerCase(), { id, exePath, startDir, displayName, launchOptions: task.arguments || '' });
    } catch { /* Ignore incomplete installs and unreadable manifests. */ }
  }
  return [...games.values()];
}

module.exports = { discoverGog };
