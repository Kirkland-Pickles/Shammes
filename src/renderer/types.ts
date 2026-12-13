export type LibraryView = 'library' | 'desktop' | 'wallpaper';
export type DesktopDestination = 'desktop' | 'start-menu' | 'both';
export type ArtworkKind = 'grid' | 'wide' | 'hero' | 'logo' | 'icon';
export type ArtworkTab = ArtworkKind | 'manage';

export interface Artwork {
  id?: number | string;
  file?: string;
  appliedFile?: string;
  url?: string;
  thumb?: string;
  width?: number;
  height?: number;
  nsfw?: boolean;
  mime?: string;
  author?: string;
  reset?: boolean;
  custom?: boolean;
  current?: boolean;
  automatic?: boolean;
  exeIcon?: boolean;
  keepIcon?: boolean;
}

export type ArtworkSet = Partial<Record<ArtworkKind, Artwork>>;
export type KindFilters = Partial<Record<'styles' | 'mimes' | 'dimensions', string[]>>;
export type ContentFilters = Partial<Record<'static' | 'animated' | 'untagged' | 'nsfw' | 'humor' | 'epilepsy', boolean>>;
export type ArtworkFilters = KindFilters & ContentFilters;
export type LogoPosition = { pinnedPosition: string; nWidthPct?: number; nHeightPct?: number } | null;
export type Dimensions = { width: number; height: number };
export type GameMatch = { id: number; name: string };

export interface LauncherCandidate {
  path: string;
  size: number;
  depth?: number;
  score?: number;
  reason?: string;
}

export interface ScannedGame {
  folder: string;
  displayName: string;
  exePath: string;
  startDir: string;
  candidates?: LauncherCandidate[];
  score?: number;
  reason?: string;
  fromExecutableSearch?: boolean;
  steamAppid?: number | string;
  idMethod?: string;
  confidence?: number;
  launchOptions?: string;
  shortcutKey?: string;
  id?: string;
}

export interface LaunchSettings {
  startDir: string;
  launchOptions: string;
}

export interface SteamEntry {
  index: number;
  appid: number;
  appName: string;
  exe: string;
  shortcutKey?: string;
  startDir?: string;
  launchOptions?: string;
  managed?: boolean;
  steamAccount?: string;
}

export interface InstalledSteamGame {
  appid: number | string;
  name: string;
  installdir?: string;
}

export interface SteamUser {
  id: string;
  name?: string;
  persona?: string;
  hasShortcuts?: boolean;
  mostRecent?: boolean;
}

export interface GameRowBase {
  display: string;
  exe: string;
  query?: string;
  candidates?: LauncherCandidate[];
  sgdbId?: number;
  sgdbName?: string;
  art?: ArtworkSet;
  steamAppid?: number | string;
}

export interface SteamRow extends GameRowBase {
  source: 'folder' | 'shortcut' | 'steam';
  folder: string;
  folderName?: string;
  startDir?: string;
  launchOptions?: string;
  shortcutKey?: string;
  score?: number;
  reason?: string;
  idMethod?: string;
  confidence?: number;
  fromExecutableSearch?: boolean;
  inSteam?: boolean;
  managed?: boolean;
  shortcutIdx?: number;
  appid?: number;
  defaults?: Pick<SteamRow, 'display' | 'query' | 'exe' | 'startDir' | 'reason' | 'folderName'>
    & { folder?: string; launchOptions?: string };
  pendingArt?: boolean;
  pendingDetails?: boolean;
  artApplied?: boolean;
  error?: string;
  artDraftScope?: string;
  steamAccount?: string;
  logoPosition?: LogoPosition;
  addOnly?: boolean;
}

export interface DesktopChoice {
  display?: string;
  exe?: string;
  args?: string;
  admin?: boolean;
  iconChoice?: Artwork;
  sgdbId?: number;
  sgdbName?: string;
  icon?: string;
  iconIndex?: number;
  revision?: number;
}
export type DesktopOverride = DesktopChoice & { signature?: string; choiceRevision?: number; choiceKey?: string };

export interface DesktopRow extends GameRowBase {
  source: 'desktop';
  id: string;
  destination: DesktopDestination;
  args?: string;
  admin?: boolean;
  cwd?: string;
  shortcut?: string;
  exePath?: string;
  originalExe?: string;
  originalArgs?: string;
  icon?: string;
  iconIndex?: number;
  iconChoice?: Artwork;
  signature?: string;
  choiceKey?: string;
  choiceRevision?: number;
  draft?: DesktopChoice;
  saved?: boolean;
  error?: string;
  saving?: boolean;
}
export type GameRow = SteamRow | DesktopRow;

export interface SteamArtworkDraft {
  art: ArtworkSet;
  sgdbId?: number;
  sgdbName?: string;
  logoPosition?: LogoPosition;
}

export interface Config {
  theme: 'dark' | 'light' | 'system';
  games_root?: string;
  games_roots: string[];
  folder_depths: Record<string, number>;
  steam_path: string;
  steam_user_id: string;
  api_key: string;
  api_key_check?: { key: string; ok: boolean };
  scan_depth?: number;
  include_animated: boolean;
  include_nsfw: boolean;
  include_humor: boolean;
  artwork_filters: ArtworkFilters;
  sgdb_map: Record<string, number>;
  sgdb_cache: Record<string, number>;
  exe_map: Record<string, string>;
  title_map: Record<string, string>;
  steam_launch: Record<string, LaunchSettings>;
  steam_art_drafts: Record<string, Record<string, SteamArtworkDraft>>;
  desktop_choices: Record<string, DesktopChoice>;
  desktop_overrides: Record<string, DesktopOverride>;
  desktop_executables: ScannedGame[];
  steam_executables: ScannedGame[];
  desktop_destination: DesktopDestination;
  library_layout: 'grid' | 'list';
  startup_library: 'steam' | 'desktop' | 'wallpaper';
}

export type CoverSource = string | { src: string; fallback?: string };
export type ArtworkPage = { items: Artwork[]; next: number; more: boolean; pending: Promise<void> };
export type FinderChoice = { sgdbId: number; item: Artwork; pool: Map<Artwork['id'], Artwork>;
  seen: Set<Artwork['id']>; nextPage: number; filterKey: string; query: ArtworkFilters };
export type PreviewReturn = { item: Artwork; kind: ArtworkTab; trigger: HTMLElement };
export interface ArtworkPreview extends PreviewReturn {
  galleryScroll: number;
  loader?: HTMLImageElement;
  image?: HTMLImageElement;
  display?: Dimensions;
  zoomed?: boolean;
  scale?: number;
}
export interface PickerState {
  row: GameRow;
  tab: ArtworkTab;
  returnFocus: HTMLElement;
  sgdbId: number;
  steamId: number | string;
  cache: Record<string, ArtworkPage>;
  current: Record<string, Promise<Artwork>>;
  stock: Record<string, Promise<Artwork>>;
  sel: ArtworkSet;
  logoPosition?: LogoPosition;
  initialLogoPosition?: LogoPosition;
  finderClicks: number;
  finder?: { id: number; choices: Partial<Record<ArtworkKind, FinderChoice>> };
  typeFilters: Partial<Record<ArtworkKind, KindFilters>>;
  games: GameMatch[];
  search?: number;
  matchSource?: 'manual' | 'finder';
  applying?: boolean;
  renamedShortcut?: boolean;
  moreObserver?: IntersectionObserver;
  preview?: ArtworkPreview;
  previewReturn?: PreviewReturn;
}
export interface DesktopState {
  rows: DesktopRow[];
  busy: boolean;
  coverObserver: IntersectionObserver;
  groups?: DesktopRow[][];
  groupByRow?: Map<DesktopRow, DesktopRow[]>;
  loading?: Promise<void>;
  loadedKey?: string;
  applying?: boolean;
}
export interface ReviewState {
  destination: 'desktop' | 'library';
  scope: string;
  rows: GameRow[];
  imports?: SteamRow[];
  savedCount: number;
  included: Set<GameRow>;
}
