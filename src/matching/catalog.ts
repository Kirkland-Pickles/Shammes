import { chooseTitleMatch, resolveExeStem, resolveFolder, titleTokens } from './resolve.ts';
import { cleanFolderName, exeBlacklistHit, rank } from './score.ts';
import { toSearchQuery } from './strips.ts';
import type { GameMatch, InstalledSteamGame, ScannedGame } from '../renderer/types.ts';

export { toSearchQuery as searchQuery };
export const resolveName = (name: string) => resolveFolder(name, cleanFolderName);

function titleKey(name: string) {
  const tokens = titleTokens(name);
  return tokens.length ? JSON.stringify([tokens.join(''), tokens.filter(t => /^\d+$/.test(t))]) : '';
}

function identifyFolder(game: ScannedGame) {
  const base = (path: string) => path.split(/[\\/]/).pop();
  const alpha = (s: string) => s.match(/[a-z]/gi)?.length || 0;
  const folder = resolveName(base(game.folder));
  const best = rank(game.candidates, folder.title);
  const stem = best && base(best.path).slice(0, -4);
  const fallback = stem && !folder.parsed && resolveExeStem(stem);
  const id = fallback || folder;
  let title = id.title;
  if (stem && !id.parsed && !exeBlacklistHit(stem)) {
    const candidate = toSearchQuery(stem);
    if (!/^(game|launcher|client|app|bin)$/i.test(candidate) && alpha(candidate) >= 4 && alpha(candidate) > alpha(title)) {
      title = candidate;
    }
  }
  return { ...game, displayName: title, query: title, exePath: best?.path || null,
    startDir: best?.path.replace(/[\\/][^\\/]+$/, '') || game.folder,
    score: best?.score || 0, reason: best?.reason || 'no .exe found',
    confidence: id.confidence, steamAppid: id.steamAppid, idMethod: id.method };
}

export function identifyGames({ games, catalog }: { games: ScannedGame[]; catalog: InstalledSteamGame[] }) {
  const index = new Map<string, InstalledSteamGame>();
  for (const entry of catalog) {
    const key = titleKey(entry.name);
    if (key) index.set(key, index.has(key) ? null : entry);
  }
  const seen = new Set<string>();
  return games.map(raw => {
    const game = raw.fromExecutableSearch ? raw : identifyFolder(raw);
    const match = !game.steamAppid && index.get(titleKey(game.displayName));
    return match ? { ...game, displayName: match.name, query: match.name, steamAppid: match.appid,
      confidence: 1, idMethod: 'local-steam' } : game;
  }).filter(game => {
    const key = game.exePath?.toLowerCase();
    if (game.fromExecutableSearch && seen.has(key)) return false;
    if (key) seen.add(key);
    return true;
  }).sort((a, b) => Number(!a.exePath) - Number(!b.exePath) || a.displayName.localeCompare(b.displayName));
}

export function identifyExecutable(game: ScannedGame) {
  const stem = game.exePath.split(/[\\/]/).pop().slice(0, -4);
  const id = resolveExeStem(stem);
  const title = id?.title || cleanFolderName(stem);
  return { ...game, displayName: title, query: title, steamAppid: id?.steamAppid,
    idMethod: id?.method || 'folder', confidence: id?.confidence || 0.5 };
}

export interface MatchCandidate {
  source?: string;
  display?: string;
  query?: string;
  steamAppid?: string | number;
  sgdbId?: number;
  sgdbName?: string;
}

export async function matchGame(row: MatchCandidate, search: (name:string) => Promise<GameMatch[]>,
  bySteam: (id:number|string) => Promise<GameMatch>) {
  if (row.sgdbId) return row;
  let game = row.steamAppid && await bySteam(row.steamAppid).catch((): null => null);
  if (!game && row.source !== 'steam') {
    const query = toSearchQuery(row.query || row.display);
    if (query.replace(/[^\p{L}\p{N}]/gu, '').length >= 3) game = chooseTitleMatch(query, await search(query));
  }
  return game ? { ...row, sgdbId: game.id, sgdbName: game.name } : row;
}
