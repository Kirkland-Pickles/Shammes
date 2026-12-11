import test from 'node:test';
import assert from 'node:assert/strict';
import { identifyGames, matchGame, resolveName } from '../../src/matching/catalog.ts';

test('game folders keep known IDs and prefer the game over a larger installer', () => {
  const folder = 'C:\\Games\\RDR2-Razor1911';
  const candidates = ['setup.exe', 'RDR2.exe'].map((exe, i) => ({ path: folder + '\\' + exe, depth: 0, size: 1000 - i }));
  const [game] = identifyGames({ games: [{ folder, candidates }], catalog: [] });
  assert.equal(game.exePath, folder + '\\RDR2.exe');
  assert.equal(game.steamAppid, 1174180);
  assert.equal(resolveName('AC Odyssey').steamAppid, 812140);
  assert.equal(resolveName('MyCoolGame123').steamAppid, null);
});

test('offline matching rejects ambiguous games and distinguishes sequels', () => {
  const games = [{ folder: 'CONTROLResonant', candidates: [] }];
  const catalog = [{ appid: 1, name: 'Control Resonant' }, { appid: 2, name: 'Control Resonant 2' }];
  assert.equal(identifyGames({ games, catalog })[0].steamAppid, 1);
  catalog.push({ appid: 3, name: 'CONTROL Resonant' });
  assert.equal(identifyGames({ games, catalog })[0].steamAppid, null);
});

test('a Steam ID takes priority over a title search', async () => {
  const match = await matchGame({ display: 'RDR2', steamAppid: 1174180 },
    async () => assert.fail('Unexpected title search'),
    async id => ({ id: 12, name: String(id) }));
  assert.equal(match.sgdbName, '1174180');
});
