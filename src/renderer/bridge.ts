import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { Artwork, ArtworkFilters, ArtworkKind, Config, DesktopRow, Dimensions, GameMatch, InstalledSteamGame,
  LogoPosition, ScannedGame, SteamArtworkDraft, SteamEntry, SteamRow, SteamUser } from './types';
import type { MatchCandidate } from '../matching/catalog';
import { resolveName, searchQuery, matchGame, identifyGames, identifyExecutable } from '../matching/catalog';
import './window';

type Applied = SteamRow & { appliedKinds: ArtworkKind[]; failedKinds: ArtworkKind[]; logoPositionApplied?: boolean };
type Write = { rows: Applied[]; lines: string[]; warning?: string };
export type SteamWriteRow = Pick<SteamRow, 'source' | 'folder' | 'display' | 'exe' | 'startDir' | 'launchOptions' |
  'sgdbId' | 'art' | 'steamAccount' | 'shortcutIdx' | 'appid' | 'steamAppid' | 'logoPosition' | 'addOnly'> & {
  launchSettings?: Config['steam_launch'][string];
};
export type SteamArtworkRow = Pick<SteamRow, 'source'> & Partial<SteamWriteRow>;
type ArtworkQuery = { row: SteamArtworkRow; kind: ArtworkKind; existsOnly?: boolean; stock?: boolean };
type ArtworkBatch = { rows: SteamWriteRow[]; kinds: ArtworkKind[] };
type ScanQuery = { roots?: string[]; force?: boolean; desktop?: boolean };
type CoverKey = { sgdbId?: number; appid?: number | string };
type Progress = { current: number; total: number; label: string };
type Purge = { names: string[]; removeAppids: number[]; restoreFields: unknown[]; deleteFiles: unknown[];
  restoreFiles: unknown[]; skippedFiles: unknown[]; lines?: string[]; warning?: string };

async function request<T>(method: string, ...args: unknown[]): Promise<T> {
  try { return await invoke<T>('request', { method, args }); }
  catch (error) { throw new Error(String(error)); }
}

const search = (query: string) => request<GameMatch[]>('sgdbSearch', searchQuery(query));
const bySteam = (id: number | string) => request<GameMatch>('sgdbBySteam', id);

const api = {
  appVersion: () => request<string>('appVersion'),
  cfgGet: () => request<Config>('cfgGet'),
  cfgSet: (patch: Partial<Config>) => request<Config>('cfgSet', patch),
  steamDraftsSave: (update: { scope: string; updates: Record<string, SteamArtworkDraft | null> }) => request<void>('steamDraftsSave', update),
  steamDetect: (hint: string) => request<{path: string; users: SteamUser[]}>('steamDetect', hint),
  steamVerify: (path: string) => request<boolean>('steamVerify', path),
  steamBrowse: () => request<{path: string; error?: string}>('steamBrowse'),
  steamRead: () => request<SteamEntry[]>('steamRead'),
  steamGames: () => request<InstalledSteamGame[]>('steamGames'),
  steamPrune: () => request<SteamRow[]>('steamPrune'),
  steamPurge: (options: { dryRun: boolean }) => request<Purge>('steamPurge', options),
  appWipeData: () => request<void>('appWipeData'),
  steamAdd: (batch: ArtworkBatch & { nativeRows?: SteamWriteRow[] }) => request<Write & {nativeRows?: Applied[]; added: number; updated: number;
    artworkSaved: number; artworkFailed: number}>('steamAdd', batch),
  steamRemove: (batch: { rows: Pick<SteamRow, 'appid' | 'steamAccount'>[] }) => request<{removed: number; backup: string; warning?: string}>('steamRemove', batch),
  artDownload: (batch: ArtworkBatch) => request<Write & {saved: number; failed: number}>('artDownload', batch),
  desktopScan: async (force: boolean) => {
    const games = await api.scanStart({force, desktop:true});
    return request<{rows: DesktopRow[]; warnings: string[]}>('desktopScan', force, games);
  },
  desktopApply: (rows: DesktopRow[]) => request<Array<{id:string; row:DesktopRow; ok:boolean;
    refreshed?:boolean; error?:string; warning?:string}>>('desktopApply', rows),
  desktopIcon: (file: string, index?: number) => request<string>('desktopIcon', file, index),
  desktopPickIcon: () => request<string>('desktopPickIcon'),
  foldersBrowse: () => request<string>('foldersBrowse'),
  filesPickExe: (dir?: string) => request<string>('filesPickExe', dir),
  filesPickImage: () => request<string>('filesPickImage'),
  shellOpen: (path: string) => request<string>('shellOpen', path),
  openUrl: (url: string) => request<void>('openUrl', url),
  checkUpdate: () => request<{version:string; currentVersion:string; notes:string; url:string; zipUrl:string; canInstall:boolean}>('checkUpdate'),
  downloadUpdate: () => request<void>('downloadUpdate'),
  installUpdate: () => request<void>('installUpdate'),
  onUpdateProgress: (fn: (percent: number) => void) => listen<number>('update-progress', event => fn(event.payload)),
  keyValidate: (key: string) => request<Config['api_key_check']>('keyValidate', key),
  sgdbSearch: search,
  steamArtworkSearch: (query: string) => request<GameMatch[]>('steamArtworkSearch', query),
  sgdbBySteam: bySteam,
  resolveName: async (name: string) => resolveName(name),
  matchAuto: async ({ rows }: {rows: MatchCandidate[]; persist: boolean}) => ({
    rows: await Promise.all(rows.map(row => matchGame(row, search, bySteam)))
  }),
  artList: (query: { sgdbId: number; kind: ArtworkKind; page?: number; filters?: ArtworkFilters }) => request<Artwork[]>('artList', query),
  artThumbnail: (file: string) => request<string>('artThumbnail', file),
  artPreviewFile: (file: string) => request<string>('artPreviewFile', file),
  artCurrent: (query: ArtworkQuery) => request<Artwork>('artCurrent', query),
  artOfficial: (query: ArtworkQuery) => request<Artwork>('artOfficial', query),
  artLogoPosition: (row: SteamArtworkRow) => request<LogoPosition>('artLogoPosition', row),
  coverCacheGet: (query: CoverKey) => request<{src:string;fallback?:string}>('coverCacheGet', query),
  coverCachePut: (query: CoverKey & { src: string; fallback?: string }) => request<boolean>('coverCachePut', query),
  scanStart: async (query: ScanQuery, installed: Promise<InstalledSteamGame[]> = api.steamGames()) => {
    const [games, catalog] = await Promise.all([request<ScannedGame[]>('scanStart', query), installed]);
    return identifyGames({ games, catalog });
  },
  findLibraryGames: (source: string) => request<ScannedGame[]>('findLibraryGames', source),
  findExecutables: async (query: { roots: string[]; claimed: string[] }) => {
    const result = await request<{games: ScannedGame[]; truncated:boolean}>('findExecutables', query);
    return { ...result, games: result.games.map(identifyExecutable) };
  },
  searchWallpapers: (query:string, page:number, size:string, display: Dimensions, filters: { purity: string[]; category: string[]; key: string }) =>
    request<{items:Artwork[];more:boolean}>('searchWallpapers', query, page, size, display, filters),
  wallpaperFeaturedGames: () => request<number[]>('wallpaperFeaturedGames'),
  artWallpaperAvailable: () => request<Dimensions>('artWallpaperAvailable'),
  artWallpaperSource: async (url:string) => new Uint8Array(await invoke<ArrayBuffer>('wallpaper_source', { url })),
  artSetWallpaper: (data: Uint8Array, fit: string) => invoke<void>('set_wallpaper', data, {headers:{fit}}),
  onProgress: (fn: (progress:Progress) => void) => listen<Progress>('job-progress', event => fn(event.payload)),
  onNav: (fn: (direction:string) => void) => window.addEventListener('mouseup', event => {
    if (event.button === 3 || event.button === 4) fn(event.button === 3 ? 'back' : 'forward');
  })
};

declare global { interface Window { api: typeof api } }
window.api = api;
