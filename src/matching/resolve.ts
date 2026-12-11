import * as strips from './strips.ts';
import ALIASES from './aliases.json' with { type: 'json' };
import EXE_ALIASES from './exe_aliases.json' with { type: 'json' };
import COD_SUFFIXES from './cod_suffixes.json' with { type: 'json' };
import AC_TITLES from './ac_titles.json' with { type: 'json' };
import TOMB_RAIDER from './tomb_raider.json' with { type: 'json' };
import type {GameMatch} from '../renderer/types.ts';

type TitleAliases = Record<string, readonly (string | number | null)[]>;
const callOfDutySuffixes = new Map(Object.entries(COD_SUFFIXES));
const romanNumbers = new Map(Object.entries({
  i: '1', ii: '2', iii: '3', iv: '4', v: '5', vi: '6', vii: '7', viii: '8', ix: '9', x: '10',
}));

function titleAlias(table: TitleAliases, key: string) {
  if (!Object.hasOwn(table, key)) return;
  const [title, appid] = table[key];
  if (typeof title === 'string') return { title, steamAppid: typeof appid === 'number' ? appid : null };
}

const EXE_SUFFIX_STRIP = /(-?win64-?shipping|-?win32-?shipping|-?shipping|client|launcher|game|app|x64|x86|win64|win32|64|exe)+$/;

export function normalizeKey(s: string) {
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function fifaTitle(num: string) {
  return /^\d{2}$|^\d{4}$/.test(num) ? `EA SPORTS FIFA ${num}` : null;
}

function patternIdentity(key: string) {
  let m = key.match(/^fifa(\d{2,4})$/);
  if (m) {
    const t = fifaTitle(m[1]);
    if (t) return { title: t, steamAppid: null, confidence: 0.8, method: 'pattern' };
  }
  m = key.match(/^fc(\d{2})$/);
  if (m) return { title: `EA SPORTS FC ${m[1]}`, steamAppid: null, confidence: 0.8, method: 'pattern' };
  m = key.match(/^cod[_-]*(.+)$/);
  if (m) {
    const suf = callOfDutySuffixes.get(m[1]) || m[1].replace(/_/g, ' ').toUpperCase();
    return { title: `Call of Duty: ${suf}`, steamAppid: null, confidence: 0.8, method: 'pattern' };
  }
  m = key.match(/^ac[_-]*(.+)$/);
  const ac = m && titleAlias(AC_TITLES, m[1]);
  if (ac) return { ...ac, confidence: 0.8, method: 'pattern' };
  m = key.match(/^tombraider[_-]*(.*)$/);
  const tombRaider = m && titleAlias(TOMB_RAIDER, m[1]);
  if (tombRaider) return { ...tombRaider, confidence: 0.8, method: 'pattern' };
  m = key.match(/^gta[_-]*(\d+|[ivxlc]+)$/);
  if (m) return { title: `Grand Theft Auto ${m[1].toUpperCase()}`, steamAppid: null, confidence: 0.75, method: 'pattern' };
  m = key.match(/^nfs[_-]*(.+)$/);
  if (m) {
    const s = m[1].replace(/_/g, ' ').replace(/\w\S*/g, (w) => w[0].toUpperCase() + w.slice(1));
    return { title: `Need for Speed: ${s}`, steamAppid: null, confidence: 0.75, method: 'pattern' };
  }
  m = key.match(/^re[_-]*([02478])$/);
  if (m) {
    const table: Record<string, [string, number | null]> = {
      0: ['Resident Evil 0', null], 2: ['Resident Evil 2', 883710],
      4: ['Resident Evil 4', 2050650], 7: ['Resident Evil 7 Biohazard', 418370],
      8: ['Resident Evil Village', 1196590],
    };
    const [t, a] = table[m[1]];
    return { title: t, steamAppid: a, confidence: 0.8, method: 'pattern' };
  }
  return null;
}

function ident(title: string, steamAppid: number | null, confidence: number, method: string) {
  return { title, steamAppid, confidence, method, parsed: method !== 'folder' };
}

export function titleTokens(title: string) {
  return (strips.toSearchQuery(title).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/['’™®]/g, '').match(/\p{L}+|\d+/gu) || [])
    .filter(token => !['the', 'a', 'an'].includes(token)).map(token => romanNumbers.get(token) || token);
}

export function titleSimilarity(query: string, candidate: string) {
  const q = titleTokens(query), c = titleTokens(candidate);
  if (!q.length || !c.length) return 0;
  if (q.filter(t => /^\d+$/.test(t)).join() !== c.filter(t => /^\d+$/.test(t)).join()) return 0;
  const a = q.join(''), b = c.join('');
  if (a === b) return 1;
  const qs = new Set(q), cs = new Set(c);
  const common = [...qs].filter(token => cs.has(token)).length;
  if (common === qs.size && common === cs.size) return 0.98;
  // A missing subtitle is not a typo, even when the titles share most words.
  if (common === Math.min(qs.size, cs.size)) return 0;
  if (Math.min(a.length, b.length) < 8 || Math.abs(a.length - b.length) > 2) return 0;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) current[j] = Math.min(current[j - 1] + 1, previous[j] + 1,
      previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    previous = current;
  }
  return 1 - previous[b.length] / Math.max(a.length, b.length);
}

export function chooseTitleMatch(query: string, games: GameMatch[]) {
  const ranked = [...new Map(games.map(game => [game.id, game])).values()]
    .map(game => ({ game, score: titleSimilarity(query, game.name) })).sort((a, b) => b.score - a.score);
  const [first, second] = ranked;
  if (!first || first.score < 0.9 || (second && first.score - second.score < 0.08)) return null;
  return first.game;
}

export function resolveFolder(folderName: string, cleanFn: (name: string) => string) {
  const key = normalizeKey(folderName);
  const direct = titleAlias(ALIASES, key);
  if (direct) return ident(direct.title, direct.steamAppid, 0.95, 'alias');
  const cleaned = cleanFn(folderName);
  const key2 = normalizeKey(cleaned);
  const cleanAlias = key2 && key2 !== key && titleAlias(ALIASES, key2);
  if (cleanAlias) return ident(cleanAlias.title, cleanAlias.steamAppid, 0.9, 'alias-cleaned');
  let pat = patternIdentity(key);
  if (pat) return ident(pat.title, pat.steamAppid, pat.confidence, pat.method);
  if (key2 && key2 !== key) {
    pat = patternIdentity(key2);
    if (pat) return ident(pat.title, pat.steamAppid, 0.75, pat.method);
  }
  return ident(cleaned || folderName, null, 0.4, 'folder');
}

export function resolveExeStem(stem: string) {
  const key = normalizeKey(stem);
  const executable = titleAlias(EXE_ALIASES, key);
  if (executable) return ident(executable.title, executable.steamAppid, 0.7, 'exe-fallback');
  const short = key.replace(EXE_SUFFIX_STRIP, '');
  if (short && short !== key) {
    const shortExe = titleAlias(EXE_ALIASES, short);
    if (shortExe) return ident(shortExe.title, shortExe.steamAppid, 0.65, 'exe-fallback');
    const shortTitle = titleAlias(ALIASES, short);
    if (shortTitle) return ident(shortTitle.title, shortTitle.steamAppid, 0.6, 'exe-fallback');
  }
  const title = titleAlias(ALIASES, key);
  if (title) return ident(title.title, title.steamAppid, 0.6, 'exe-fallback');
  // Retry once after removing a trailing release-group name.
  const chopped = strips.stripTrailingGroup(key);
  const withoutGroup = chopped && chopped !== key && titleAlias(ALIASES, chopped);
  return withoutGroup ? ident(withoutGroup.title, withoutGroup.steamAppid, 0.55, 'exe-fallback') : null;
}
