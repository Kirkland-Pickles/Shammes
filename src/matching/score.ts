import { TAG_PATTERNS } from './strips.ts';
import type { LauncherCandidate } from '../renderer/types.ts';

const EXE_BLACKLIST_SUBSTRINGS = [
  'uninstall', 'unins', 'setup', 'install', 'update', 'patcher', 'patch',
  'config', 'setting', 'crashhandler', 'crashreport', 'crashsender',
  'report', 'diagnostic', 'helper', 'uploader', 'cef', 'redist',
  'dxsetup', 'vcredist', 'dotnet', 'oalinst', 'physx', 'gdfinstall',
  'eac_', 'battleye', 'anticheat',
];

export function cleanFolderName(name: string) {
  let s = String(name).trim();
  for (const pat of TAG_PATTERNS) s = s.replace(pat, '').trim();
  s = s.replace(/_/g, ' ').replace(/\./g, ' ');
  s = s.replace(/\s+/g, ' ').replace(/^[\s\-_.]+|[\s\-_.]+$/g, '');
  return s || name;
}

function norm(s: string) {
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

function tokens(s: string) {
  return new Set((String(s).toLowerCase().match(/[a-z0-9]+/g) || []));
}

export function exeBlacklistHit(stem: string) {
  const low = stem.toLowerCase();
  return EXE_BLACKLIST_SUBSTRINGS.find((frag) => low.includes(frag)) || null;
}

function scoreExe(exePath: string, depth: number, size: number, folderNorm: string, folderTokens: Set<string>, sizeBonus: number): [number, string] {
  const stem = exePath.split(/[\\/]/).pop().slice(0,-4);
  const stemNorm = norm(stem);
  const stemTokens = tokens(stem);
  const reasons = [];
  let score = 0;

  if (stemNorm && stemNorm === folderNorm) { score += 100; reasons.push('exe matches folder'); }
  else if (stemNorm && folderNorm && (stemNorm.includes(folderNorm) || folderNorm.includes(stemNorm))) {
    score += 60; reasons.push('exe similar to folder');
  } else {
    const overlap = [...folderTokens].filter((t) => t.length > 2 && stemTokens.has(t));
    if (overlap.length) { score += 15 + 10 * overlap.length; reasons.push(`token match ${overlap.slice(0, 3)}`); }
  }

  if (depth === 0) { score += 30; reasons.push('in game root'); }
  else if (depth === 1) score += 12;
  else if (depth === 2) score += 2;
  else { score -= 20; reasons.push(`deep (d${depth})`); }

  if (size < 500 * 1024) { score -= 50; reasons.push('tiny exe'); }
  else if (size < 2 * 1024 * 1024) score -= 15;
  score += sizeBonus;
  if (sizeBonus >= 19.5) reasons.push('largest exe');

  const hit = exeBlacklistHit(stem);
  if (hit) { score -= 80; reasons.push(`looks like ${hit}`); }
  if (['game-win64-shipping', 'game-win32-shipping', 'ue4game', 'ue5game'].includes(stem.toLowerCase())) {
    score -= 10; reasons.push('generic engine exe');
  }
  return [score, reasons.join('; ')];
}

export function rank(candidates: LauncherCandidate[], title: string) {
  const key = norm(title), words = tokens(title);
  candidates.sort((a,b) => a.size - b.size);
  candidates.forEach((item, index) => {
    const bonus = candidates.length === 1 ? 10 : 20 * index / (candidates.length - 1);
    [item.score, item.reason] = scoreExe(item.path, item.depth, item.size, key, words, bonus);
  });
  candidates.sort((a,b) => b.score - a.score);
  return candidates[0];
}
