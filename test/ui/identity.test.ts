import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canApplyExistingArtwork, canWriteShortcut, discardSteamEdits, groupDesktopDestinations,
  launchKey, shortcutLookup, pendingArtwork, shortcutEditorState,
} from '../../src/renderer/identity.ts';
import type { DesktopRow, SteamEntry, SteamRow } from '../../src/renderer/types.ts';

const emulator = 'C:\\Games\\Emulator.exe';
const desktopRow = (id: string, args: string, destination: DesktopRow['destination']): DesktopRow =>
  ({ id, source: 'desktop', display: id, destination, exe: emulator, args, shortcut: id + '.lnk' });

test('Windows groups copies across destinations by launcher and arguments', () => {
  const links = ['Alpha.rom', 'Beta.rom'].flatMap(args => [
    desktopRow(args + '-desktop', args, 'desktop'),
    desktopRow(args + '-start', args, 'start-menu'),
  ]);
  const groups = groupDesktopDestinations(links);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups.map(group => group.map(row => row.args)), [
    ['Alpha.rom', 'Alpha.rom'], ['Beta.rom', 'Beta.rom'],
  ]);
  assert.notEqual(groups[0][0].choiceKey, groups[1][0].choiceKey);
});

test('Windows keeps multiple physical links in one destination independently editable', () => {
  const links = ['First', 'Second'].map(id => desktopRow(id, 'Alpha.rom', 'desktop'));
  const groups = groupDesktopDestinations(links);
  assert.equal(groups.length, 2);
  assert.notEqual(groups[0][0].choiceKey, groups[1][0].choiceKey);
  assert.ok(groups.every(group => group.length === 2 && group[1].shortcut === null));
});

const steamRow: SteamRow = {
  source: 'shortcut', folder: 'shortcut://19', display: 'Alpha', exe: emulator,
  startDir: 'C:\\Games', launchOptions: 'Alpha.rom', inSteam: true, appid: 19, managed: true,
};

test('Steam resolves established rows by App ID and fresh rows by launcher and arguments', () => {
  const other: SteamEntry = { appName: 'Beta', index: 0, appid: 20, exe: emulator, launchOptions: 'Beta.rom' };
  const original: SteamEntry = { appName: 'Alpha', index: 1, appid: 19, exe: emulator, launchOptions: 'Alpha.rom' };
  const match = shortcutLookup([other, original]);
  assert.equal(shortcutLookup([other])(steamRow), undefined);
  assert.equal(match({ ...steamRow, launchOptions: 'Beta.rom' }), original);
  assert.equal(match({ ...steamRow, inSteam: false, launchOptions: 'Beta.rom' }), other);
  assert.equal(shortcutLookup([original, { ...original, appid: 21 }])({ ...steamRow, inSteam: false }), undefined);
  assert.equal(launchKey('"C:/GAMES/Emulator.exe"', ' Alpha.rom '), launchKey(emulator, 'Alpha.rom'));
  assert.notEqual(launchKey(emulator, 'ALPHA.rom'), launchKey(emulator, 'alpha.rom'));
});

test('Steam refresh restores only the draft stored for that shortcut', () => {
  const cfg = {
    title_map: { 'shortcut:\\\\19': 'Draft title' }, exe_map: {},
    steam_launch: { 'shortcut:\\\\19': { startDir: 'C:\\Games', launchOptions: 'Edited.rom' } },
  };
  const alpha = shortcutEditorState(steamRow, cfg);
  const scoped = { ...cfg, title_map: { 'account A\nshortcut:\\\\19': 'Draft A' } };
  assert.equal(shortcutEditorState({ ...steamRow, steamAccount: 'account A' }, scoped).display, 'Draft A');
  assert.equal(shortcutEditorState({ ...steamRow, steamAccount: 'account B' }, scoped).display, 'Alpha');
  const beta = shortcutEditorState({ ...steamRow, appid: 20, folder: 'shortcut://20', display: 'Beta' }, cfg);
  assert.equal(alpha.display, 'Draft title');
  assert.equal(alpha.launchOptions, 'Edited.rom');
  assert.equal(alpha.pendingDetails, true);
  assert.equal(beta.display, 'Beta');
  assert.equal(beta.pendingDetails, false);
});

test('clearing a pending rename retains saved edits and all match records for other games', () => {
  const cfg = {
    title_map: { 'shortcut:\\\\19': 'Draft title', 'shortcut:\\\\20': 'Saved title', Alpha: 'Legacy title' },
    exe_map: { 'shortcut:\\\\20': emulator }, steam_launch: {},
    sgdb_map: { 'shortcut:\\\\19': 19, unrelated: 20 },
    sgdb_cache: { unrelated: 20 },
  };
  assert.deepEqual(discardSteamEdits([{ ...steamRow, pendingDetails: true }], cfg), {
    title_map: { 'shortcut:\\\\20': 'Saved title', Alpha: 'Legacy title' },
    exe_map: { 'shortcut:\\\\20': emulator }, steam_launch: {},
  });
  assert.deepEqual(cfg.sgdb_map, { 'shortcut:\\\\19': 19, unrelated: 20 });
});

test('unmanaged Steam shortcuts enter artwork review and only pending choices are written', () => {
  const art = {
    grid: { file: 'original.png', appliedFile: 'steam-grid.png' },
    logo: { url: 'https://example.test/logo.png' },
    wide: { file: 'current.png', current: true },
    hero: { url: 'https://example.test/auto.png', automatic: true },
  };
  const row = { ...steamRow, art, managed: false, pendingArt: true };
  assert.equal(canApplyExistingArtwork(row), true);
  assert.equal(canWriteShortcut(row), false);
  assert.deepEqual(pendingArtwork(art), { logo: art.logo });
  assert.equal(canApplyExistingArtwork({ ...row, art: { grid: art.grid } }), false);
});
