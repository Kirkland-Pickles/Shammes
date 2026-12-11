import type { Config, CoverSource, DesktopState, GameRow, LibraryView, PickerState, PreviewReturn, ReviewState, SteamRow, SteamUser } from './types.ts';

interface WorkspaceState {
  cfg: Config;
  rows: SteamRow[];
  steamUsers: SteamUser[];
  filter: string;
  nonSteamOnly: boolean;
  hideOwned: boolean;
  ownedAppids: Set<number | string>;
  previewCache: Record<number, CoverSource>;
  modal: PickerState;
  exePicker: HTMLDialogElement;
  cardArtCache: Map<string, Promise<CoverSource>>;
  coverObserver: IntersectionObserver;
  desktop: DesktopState;
  logs?: Partial<Record<LibraryView, string[]>>;
  statusByView?: Partial<Record<LibraryView, string>>;
  steamFound?: boolean;
  applyingSteam?: boolean;
  loadingLibrary?: boolean;
  review?: ReviewState;
  reviewReturn?: LibraryView;
  artReturn?: { row: GameRow; tab: PickerState['tab']; preview: PreviewReturn; scope: string };
}

export const S: WorkspaceState = {
  cfg: null,
  rows: [],
  steamUsers: [],
  filter: '',
  nonSteamOnly: false,
  hideOwned: false,
  ownedAppids: new Set(),
  previewCache: {},
  modal: null,
  exePicker: null,
  cardArtCache: new Map(),
  coverObserver: null,
  desktop: { rows: [], busy: false, coverObserver: null },
};

export function steamEditorRow() {
  const row = S.modal?.row;
  return row?.source !== 'desktop' ? row : null;
}

export function libraryView(): LibraryView {
  if (S.cfg?.startup_library === 'wallpaper') return 'wallpaper';
  return S.cfg?.startup_library === 'desktop' ? 'desktop' : 'library';
}
