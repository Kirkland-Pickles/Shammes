import type { Artwork, ArtworkPreview, Dimensions } from './types.ts';
import { $ } from './dom.ts';
import { S, libraryView } from './state.ts';
import { renderStatus, status, toast } from './feedback.ts';
import { refreshDesktop } from './windows-library.ts';
import { ART_DIMENSIONS } from './art-filters.ts';
import { ART_PAGE_SIZE, artStatus } from './art-dialog.ts';

async function readWallpaperSource(src: string): Promise<Uint8Array<ArrayBuffer>> {
  return src.startsWith('data:') ? new Uint8Array(await (await fetch(src)).arrayBuffer()) : new Uint8Array(await window.api.artWallpaperSource(src));
}
async function wallpaperBytes(preview: WallpaperPreview) {
  const bytes = preview.bytes || await readWallpaperSource(preview.image.src);
  if ((bytes[0] === 0xff && bytes[1] === 0xd8) || (bytes[0] === 0x89 && bytes[1] === 0x50)) return bytes;
  const bitmap = await createImageBitmap(new Blob([bytes]));
  try {
    if (bitmap.width * bitmap.height > 36_000_000) throw new Error('Image is too large to convert.');
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  } finally { bitmap.close(); }
}

const wallpaperFitNotes: Record<string, string> = {
  fill: 'Fills the screen and crops the edges if needed.',
  fit: 'Shows the whole image, with space around it if needed.',
  stretch: 'Fills the screen and may distort the image.',
  center: 'Shows the image at its original size in the center.',
};

export function updateWallpaperSample() {
  const fit = String(new FormData($('#wallpaper-form')).get('fit') || 'fill');
  $('.wallpaper-sample').dataset.fit = fit;
  $('#wallpaper-fit-note').textContent = wallpaperFitNotes[fit];
}

interface WallpaperGame { steamAppid?: number | string; sgdbId?: number; display?: string; assetPage?: number }
interface WallpaperBrowse {
  query: string;
  page: number;
  loading: object;
  image: HTMLImageElement;
  observer?: IntersectionObserver;
  games?: WallpaperGame[];
  wallPage?: number;
  purity?: string[];
  moreSgdb?: boolean;
  suggestions?: Artwork[];
  errors?: Partial<Record<'Wallhaven' | 'SteamGridDB', { message: string; paused: boolean }>>;
  urls?: Set<string>;
}
interface WallpaperPreview { image?: HTMLImageElement; display?: Dimensions; bytes?: Uint8Array<ArrayBuffer>; objectUrl?: string; kind?: ArtworkPreview['kind'] | 'wallpaper' }

export const wallpaperBrowse: WallpaperBrowse = { query: '', page: 0, loading: null, image: null };
export const wallpaperLoadingMessage = 'Loading full image…';
let wallpaperPreview: WallpaperPreview = null;

function interleave<T>(a: T[], b: T[], stride = 1) {
  const mixed: T[] = [];
  for (let i = 0; i * stride < a.length || i < b.length; i++) {
    mixed.push(...a.slice(i * stride, (i + 1) * stride));
    if (i < b.length) mixed.push(b[i]);
  }
  return mixed;
}

async function wallpaperGames(query: string): Promise<WallpaperGame[]> {
  if (query) return (await window.api.sgdbSearch(query)).map(game => ({ sgdbId: game.id }));
  const [featured, installed] = await Promise.all([
    window.api.wallpaperFeaturedGames().catch((): [] => []),
    S.rows.length ? [] : window.api.steamGames().catch((): [] => []),
    refreshDesktop(false).catch(() => {}),
  ]);
  const local = [...S.rows, ...installed.map(game => ({ steamAppid: game.appid, display: game.name })),
    ...S.desktop.rows];
  const games = interleave<WallpaperGame>(local, featured.map(steamAppid => ({ steamAppid })));
  const seen = new Set();
  return games.filter(game => {
    const key = game.steamAppid ? 'steam:' + game.steamAppid : game.sgdbId ? 'sgdb:' + game.sgdbId : game.display;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function gameWallpapers(games: WallpaperGame[], query: string, purity: string[], dimensions: string[]) {
  games ??= await wallpaperGames(query);
  const remaining = games.slice(2);
  const lists = await Promise.all(games.slice(0, 2).map(async game => {
    const id = game.sgdbId || (game.steamAppid ? await window.api.sgdbBySteam(game.steamAppid)
      : game.display && (await window.api.sgdbSearch(game.display))[0])?.id;
    if (!id) return [];
    const page = game.assetPage || 0;
    const list = await window.api.artList({ sgdbId: id, kind: 'hero', page,
      filters: { dimensions, static: true, animated: false, nsfw: purity.includes('nsfw'), epilepsy: false } });
    if (list.length === ART_PAGE_SIZE) remaining.push({ sgdbId: id, assetPage: page + 1 });
    return list.filter(item => purity.includes(item.nsfw ? 'nsfw' : 'sfw'));
  }));
  return { items: interleave(lists[0] || [], lists[1] || []), remaining, more: remaining.length > 0 };
}

const wallpaperHeroSizes = ART_DIMENSIONS.hero.map(resolution => {
  const [width, height] = resolution.split('x').map(Number);
  return { resolution, width, height };
});

function screenWallpapers<T extends Dimensions | Artwork>(items: T[], size: string, screen: Dimensions) {
  if (!screen || size === 'any') return items;
  const { width, height } = screen;
  if (size === 'exact') return items.filter(i => i.width === width && i.height === height);
  if (size === 'larger') return items.filter(i => i.width >= width && i.height >= height);
  const score = (i: T) => Math.abs(Math.log(i.width / i.height / (width / height))) +
    Math.max(0, Math.log(Math.max(width / i.width, height / i.height))) * 2;
  return [...items].sort((a, b) => score(a) - score(b));
}

export function cancelWallpaperPreview() {
  if (!wallpaperBrowse.image) return;
  if (!wallpaperBrowse.image.complete) wallpaperBrowse.image.removeAttribute('src');
  wallpaperBrowse.image = null;
  if ($('#toast').textContent === wallpaperLoadingMessage) $('#toast').classList.remove('show');
  renderStatus();
}

async function previewGalleryWallpaper(item: Artwork) {
  cancelWallpaperPreview();
  const image = wallpaperBrowse.image = new Image();
  renderStatus();
  toast(wallpaperLoadingMessage);
  let objectUrl;
  try {
    const [bytes, display] = await Promise.all([readWallpaperSource(item.url), window.api.artWallpaperAvailable()]);
    if (wallpaperBrowse.image !== image || libraryView() !== 'wallpaper') return;
    objectUrl = URL.createObjectURL(new Blob([bytes]));
    image.src = objectUrl;
    await image.decode();
    if (wallpaperBrowse.image !== image || libraryView() !== 'wallpaper') return;
    if (!display) throw new Error('Desktop backgrounds are available on Windows.');
    openWallpaperOptions({ image, display, bytes, objectUrl, kind: 'wallpaper' });
    status('Preview ready.', 'wallpaper');
  } catch (error) {
    if (wallpaperBrowse.image === image) status(error.name === 'EncodingError'
      ? 'Could not load the full image. Select it to try again.' : error.message, 'wallpaper');
  } finally {
    if (objectUrl && wallpaperPreview?.objectUrl !== objectUrl) URL.revokeObjectURL(objectUrl);
    if (wallpaperBrowse.image === image) cancelWallpaperPreview();
  }
}

export async function loadWallpapers(query: string, page = 1, retryFailed = false) {
  const browse = wallpaperBrowse;
  const grid = $('#wallpaper-gallery');
  const end = $('#wallpaper-end');
  const retry = $('#wallpaper-retry');
  const form = new FormData($('#wallpaper-filter-form'));
  const selectedPurity = form.getAll('purity').map(String);
  const category = form.getAll('category').map(String);
  const key = $<HTMLInputElement>('#wallpaper-key-field input').value.trim();
  const wallhaven = $('#wallpaper-wallhaven').checked;
  const sgdb = $('#wallpaper-sgdb').checked;
  const needsKey = wallhaven && selectedPurity.includes('nsfw') && !key;
  $('#wallpaper-key-field').hidden = !wallhaven || !selectedPurity.includes('nsfw');
  const wallPurity = needsKey ? selectedPurity.filter(value => value !== 'nsfw') : selectedPurity;
  browse.query = query;
  if (page === 1) {
    cancelWallpaperPreview();
    browse.page = 0;
    browse.games = null;
    browse.wallPage = wallhaven && wallPurity.length && category.length ? 1 : 0;
    browse.purity = selectedPurity;
    browse.moreSgdb = sgdb && !!S.cfg.api_key && selectedPurity.some(value => value !== 'sketchy');
    browse.suggestions = [];
    browse.errors = {};
    browse.urls = new Set();
    grid.replaceChildren();
    $('#wallpaper-count').textContent = '';
    grid.parentElement.scrollTop = 0;
  }
  const request = browse.loading = {};
  browse.observer?.unobserve(end);
  end.hidden = retry.hidden = true;
  status('Loading wallpapers…', 'wallpaper');
  try {
    const selected = String(form.get('size') || 'any');
    const dimensions = /^(\d+)x(\d+)$/.exec(selected);
    const size = dimensions ? 'exact' : selected;
    const display = dimensions ? { width: Number(dimensions[1]), height: Number(dimensions[2]) }
      : await window.api.artWallpaperAvailable();
    if (browse.loading !== request) return;
    const heroDimensions = screenWallpapers(wallpaperHeroSizes, size, display).map(hero => hero.resolution);
    if (!heroDimensions.length) browse.moreSgdb = false;
    const canLoad = (source: 'Wallhaven' | 'SteamGridDB') => retryFailed || !browse.errors[source]?.paused;
    const [wallResult, gameResult] = await Promise.allSettled([
      browse.wallPage && canLoad('Wallhaven') ? window.api.searchWallpapers(query, browse.wallPage, size, display, { purity: wallPurity, category, key }) : null,
      browse.moreSgdb && !browse.suggestions.length && canLoad('SteamGridDB')
        ? gameWallpapers(browse.games, query, browse.purity, heroDimensions) : null,
    ]);
    if (browse.loading !== request) return;
    for (const [source, result] of [['Wallhaven', wallResult], ['SteamGridDB', gameResult]] as const) {
      if (result.status === 'rejected') {
        browse.errors[source] = { message: source + ': ' + result.reason.message, paused: !!browse.errors[source] };
      } else if (result.value) delete browse.errors[source];
    }
    const walls = wallResult.status === 'fulfilled' ? wallResult.value : null;
    const games = gameResult.status === 'fulfilled' ? gameResult.value : null;
    if (walls) browse.wallPage = walls.more ? browse.wallPage + 1 : 0;
    if (games) {
      browse.moreSgdb = games.more;
      browse.games = games.remaining;
      browse.suggestions.push(...screenWallpapers(games.items, size, display));
    }
    const wallItems = screenWallpapers<Artwork>(walls?.items || [], size, display);
    const limit = !query && wallItems.length ? Math.ceil(wallItems.length / 3) : browse.suggestions.length;
    const suggestions = browse.suggestions.splice(0, limit);
    for (const item of interleave(wallItems, suggestions, 3)) {
      if (browse.urls.has(item.url)) continue;
      browse.urls.add(item.url);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'wallpaper-card';
      button.setAttribute('aria-label', `Preview wallpaper ${item.id}, ${item.width} × ${item.height}`);
      const image = new Image();
      image.alt = '';
      image.loading = 'lazy';
      image.src = item.thumb;
      const size = document.createElement('span');
      size.textContent = `${item.width} × ${item.height}`;
      button.append(image, size);
      button.onclick = () => previewGalleryWallpaper(item);
      grid.appendChild(button);
    }
    browse.page = page;
    $('#wallpaper-count').textContent = `${grid.childElementCount} images`;
    const errors = Object.values(browse.errors);
    retry.hidden = !errors.length;
    const moreWalls = browse.wallPage && !browse.errors.Wallhaven?.paused;
    const moreGames = browse.moreSgdb && !browse.errors.SteamGridDB?.paused;
    const advanced = walls || games || suggestions.length;
    end.hidden = !advanced || !(moreWalls || moreGames || browse.suggestions.length);
    if (!end.hidden) browse.observer.observe(end);
    let message = errors.map(error => error.message).join(' ');
    if (!message && needsKey) message = 'Enter a Wallhaven API key in Filters for NSFW results.';
    if (!message && sgdb && !S.cfg.api_key) message = 'Add a SteamGridDB key in Settings.';
    if (!message && !grid.childElementCount) message = !end.hidden ? 'Loading wallpapers…'
      : wallhaven || sgdb ? 'No wallpapers found.' : 'Select a wallpaper source.';
    status(message, 'wallpaper');
  } catch (error) {
    if (browse.loading !== request) return;
    status('Could not load wallpapers. ' + String(error.message || error).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''), 'wallpaper');
    retry.hidden = false;
  } finally {
    if (browse.loading === request) browse.loading = null;
  }
}

export function openWallpaperOptions(preview: WallpaperPreview) {
  const dialog = $('#wallpaper-options');
  if (!preview?.display || dialog.open) return;
  wallpaperPreview = preview;
  dialog.classList.toggle('gallery-preview', preview.kind === 'wallpaper');
  const { width, height } = preview.display;
  const sample = $('.wallpaper-sample');
  const ratio = width / height;
  sample.style.aspectRatio = String(ratio);
  sample.style.width = preview.kind === 'wallpaper' ? `min(100%, ${48 * ratio}vh)` : `min(100%, ${Math.min(372, 210 * ratio)}px)`;
  sample.style.setProperty('--wallpaper-center-width', `${100 * preview.image.naturalWidth / width}%`);
  $('img', sample).src = preview.image.src;
  $('#wallpaper-form').reset();
  $('#wallpaper-feedback').hidden = true;
  updateWallpaperSample();
  dialog.showModal();
}

export async function setPreviewWallpaper(fit: string) {
  const preview = wallpaperPreview;
  const dialog = $('#wallpaper-options');
  const apply = $('#wallpaper-apply');
  const cancel = $('#wallpaper-cancel');
  const choices = $<HTMLFieldSetElement>('.wallpaper-modes');
  const feedback = $('#wallpaper-feedback');
  if (!preview?.display || !dialog.open || apply.disabled || !Object.hasOwn(wallpaperFitNotes, fit)) return;
  apply.disabled = cancel.disabled = choices.disabled = true;
  const active = () => wallpaperPreview === preview && dialog.open;
  feedback.textContent = 'Setting desktop background…';
  feedback.hidden = false;
  try {
    const bytes = await wallpaperBytes(preview);
    if (!active()) return;
    await window.api.artSetWallpaper(bytes, fit);
    if (active()) {
      dialog.close();
      if (S.modal) artStatus('Desktop background set.');
      else status('Desktop background set.', 'wallpaper');
    }
  } catch (error) {
    if (active()) feedback.textContent = `Could not set desktop background: ${error.message || error}`;
  } finally { apply.disabled = cancel.disabled = choices.disabled = false; }
}

export function wireWallpaperOptions() {
  const wallpaperForm = $('#wallpaper-form');
  wallpaperForm.addEventListener('change', updateWallpaperSample);
  wallpaperForm.addEventListener('submit', event => {
    event.preventDefault();
    setPreviewWallpaper(String(new FormData(wallpaperForm).get('fit') || 'fill'));
  });
  const wallpaperOptions = $('#wallpaper-options');
  $('#wallpaper-cancel').onclick = () => wallpaperOptions.close();
  wallpaperOptions.addEventListener('cancel', event => {
    if ($('#wallpaper-apply').disabled) event.preventDefault();
  });
  wallpaperOptions.addEventListener('close', () => {
    if (!wallpaperOptions.open) {
      if (wallpaperPreview?.objectUrl) URL.revokeObjectURL(wallpaperPreview.objectUrl);
      wallpaperPreview = null;
      $('.wallpaper-sample img').removeAttribute('src');
    }
  });
}
