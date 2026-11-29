'use strict';
const { it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const tempDir = require('./fixtures/temp-dir');
const { discoverLibrary, epic, ea, ubisoft } = require('../src/main/libraries');

it('reads installed games and builds the launch command for each Windows store', async t => {
  const dir = tempDir(t);
  const env = { ProgramData: dir, LOCALAPPDATA: dir, APPDATA: dir };
  function file(name, contents = '') {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, contents);
    return target;
  }
  const epicExe = file('EpicGamesLauncher.exe');
  file('bin/game.exe');
  const manifest = { AppName: 'game', CatalogItemId: 'item', CatalogNamespace: 'ns', DisplayName: 'Fixture',
    InstallLocation: dir, LaunchExecutable: 'bin/game.exe' };
  file('Manifests/game.item', JSON.stringify(manifest));
  file('Manifests/incomplete.item', JSON.stringify({ ...manifest, bIsIncompleteInstall: true }));
  const epicRows = await epic(env, { data: dir, command: '"' + epicExe + '" "%1"' });
  assert.deepEqual(epicRows.map(g => g.launchOptions), ['com.epicgames.launcher://apps/ns%3Aitem%3Agame?action=launch&silent=true']);

  file('Origin/LocalContent/My Game/game.mfst', 'currentstate=kReadyToStart&id=OFB-EAST:123&');
  for (const [name, uri] of [['EADesktop.exe', 'link2ea://launchgame/OFB-EAST:123'],
    ['Origin.exe', 'origin2://game/launch?offerIds=OFB-EAST:123&autoDownload=1&authCode=&cmdParams=']]) {
    const rows = await ea(env, '"' + file(name) + '" "%1"');
    assert.deepEqual(rows.map(g => g.launchOptions), ['"' + uri + '"']);
  }
  file('upc.exe');
  const ubi = await ubisoft(env, { launcher: dir, games: [{ id: '12', name: 'Game', dir }, { id: '13', dir: dir + '-missing' }] });
  assert.deepEqual(ubi.map(g => g.launchOptions), ['uplay://launch/12/0']);

  for (const [source, exe, dbFile, sql, args] of [
    ['amazon', 'Amazon Games/App/Amazon Games.exe', 'Amazon Games/Data/Games/Sql/GameInstallInfo.sqlite',
      "CREATE TABLE DbSet(Id,ProductTitle,Installed); INSERT INTO DbSet VALUES ('abc','Game',1),('xyz','Other',0)", 'amazon-games://play/abc'],
    ['itch', 'itch/itch-setup.exe', 'itch/db/butler.db',
      "CREATE TABLE games(id,title); CREATE TABLE caves(game_id); INSERT INTO games VALUES (12,'Game'),(13,'Other'); INSERT INTO caves VALUES(12)", '--appname itch --run-game 12'],
  ]) {
    file(exe);
    const db = new DatabaseSync(file(dbFile));
    try { db.exec(sql); } finally { db.close(); }
    assert.deepEqual((await discoverLibrary(source, env)).map(g => g.launchOptions), [args]);
  }
});
