import type { Artwork, ArtworkPreview, ArtworkTab } from './types.ts';
import { $, $$ } from './dom.ts';
import { S } from './state.ts';
import { localArtPreview } from './windows-view.ts';
import { closeArtPreview } from './art-dialog.ts';

const galleryButtons = () => $$<HTMLButtonElement>('#art-grid .thumb:not([hidden]) .thumb-peek');

function previewControls(trigger: Element) {
  const images = galleryButtons();
  const index = images.findIndex(button => button === trigger);
  const steps = $('#preview-steps');
  steps.hidden = index < 0 || images.length < 2;
  const pick = $<HTMLButtonElement>('#preview-pick');
  pick.hidden = index < 0;
  pick.disabled = true;
  if (index < 0) return;
  $('span', steps).textContent = `${index + 1} / ${images.length}`;
  $('button:first-child', steps).toggleAttribute('disabled', index === 0);
  $('button:last-child', steps).toggleAttribute('disabled', index === images.length - 1);
}

export async function openArtPreview(item: Artwork, trigger: Element = document.activeElement, kind: ArtworkTab = S.modal?.tab) {
  const m = S.modal;
  if (!m || !item) return;
  const galleryScroll = m.preview?.galleryScroll ?? $('.thumbScroll').scrollTop;
  closeArtPreview();
  const preview: ArtworkPreview = { item, kind, trigger: trigger instanceof HTMLElement ? trigger : null, galleryScroll };
  m.previewReturn = null;
  m.preview = preview;
  const active = () => S.modal === m && m.preview === preview;
  const host = $('#art-preview');
  const image = $('#art-preview-image');
  const dimensions = $('#art-preview-size');
  const zoom = $('#art-preview-zoom');
  const wallpaper = $('#art-preview-wallpaper');
  $('#art-filters').open = false;
  $('#art-matches').hidden = true;
  host.hidden = false;
  previewControls(trigger);
  zoom.disabled = wallpaper.disabled = true;
  zoom.textContent = 'Actual size';
  wallpaper.hidden = true;
  const canSet = ['grid', 'wide', 'hero'].includes(kind)
    ? window.api.artWallpaperAvailable().catch((): null => null) : null;
  dimensions.textContent = 'Loading full image…';
  $('#art-grid').hidden = true;
  $('#game-settings').hidden = true;
  $('.thumbScroll').scrollTop = 0;
  $('#art-preview-back').focus({ preventScroll: true });
  if (item.thumb && item.thumb !== item.url) {
    image.style.width = image.style.height = '';
    image.src = item.thumb;
    image.hidden = false;
    image.classList.add('loading');
  }
  const decode = async (src: string) => {
    if (!src) throw new Error('No image source.');
    const loader = preview.loader = new Image();
    loader.src = src;
    await loader.decode();
    return loader;
  };
  try {
    let full = true;
    let decoded;
    try {
      const src = item.url || (item.file ? await localArtPreview(item.file) : null);
      if (!active()) return;
      decoded = await decode(src);
    } catch {
      if (!active()) return;
      full = false;
      decoded = await decode(item.thumb && item.thumb !== item.url ? item.thumb : null);
    }
    if (!active()) return;
    image.classList.remove('loading');
    image.src = decoded.src;
    image.hidden = false;
    dimensions.textContent = `${decoded.naturalWidth} × ${decoded.naturalHeight}${full ? '' : ' · preview only'}`;
    preview.image = decoded;
    $<HTMLButtonElement>('#preview-pick').disabled = false;
    setPreviewZoom(preview);
    const display = full ? await canSet : null;
    if (active() && display?.width > 0 && display.height > 0) {
      preview.display = display;
      wallpaper.hidden = wallpaper.disabled = false;
    }
  } catch {
    if (active()) {
      image.hidden = true;
      dimensions.textContent = 'Could not load this image.';
    }
  }
}

function setPreviewZoom(preview: ArtworkPreview, requested?: number, point?: MouseEvent) {
  if (!preview?.image) return;
  const box = $('.preview-image-wrap');
  const image = $('#art-preview-image');
  const width = preview.image.naturalWidth;
  const height = preview.image.naturalHeight;
  const fit = Math.min(1, box.offsetWidth / width, box.offsetHeight / height);
  if (!fit) return;
  const scale = Math.min(4, Math.max(fit, requested ?? fit));
  const bounds = box.getBoundingClientRect();
  const x = point?.clientX ?? bounds.left + box.clientWidth / 2;
  const y = point?.clientY ?? bounds.top + box.clientHeight / 2;
  const before = image.getBoundingClientRect();
  const u = before.width ? Math.min(1, Math.max(0, (x - before.left) / before.width)) : .5;
  const v = before.height ? Math.min(1, Math.max(0, (y - before.top) / before.height)) : .5;
  image.style.width = `${Math.max(1, Math.floor(width * scale))}px`;
  image.style.height = `${Math.max(1, Math.floor(height * scale))}px`;
  const zoomed = scale > fit;
  if (zoomed) {
    const after = image.getBoundingClientRect();
    box.scrollBy(after.left + after.width * u - x, after.top + after.height * v - y);
  } else box.scrollTo(0, 0);
  Object.assign(preview, { scale, zoomed });
  box.classList.toggle('pannable', box.scrollWidth > box.clientWidth || box.scrollHeight > box.clientHeight);
  const button = $('#art-preview-zoom');
  button.disabled = !zoomed && fit === 1;
  button.textContent = zoomed ? 'Fit to window' : 'Actual size';
}

export function wireArtPreview() {
  $('#art-preview-back').onclick = () => closeArtPreview(true);
  $$<HTMLButtonElement>('#preview-steps button').forEach((button, i) => {
    button.onclick = () => {
      const images = galleryButtons();
      const index = images.findIndex(image => image === S.modal?.preview?.trigger);
      if (index < 0) return;
      images[index + (i ? 1 : -1)]?.click();
      if (!button.disabled) button.focus({ preventScroll: true });
    };
  });
  $('#preview-pick').onclick = () => {
    const trigger = S.modal?.preview?.trigger;
    if (!trigger?.isConnected) return;
    closeArtPreview(true);
    $('.thumb-select', trigger.closest('.thumb')).click();
  };
  $('#art-preview').addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || S.modal?.preview?.zoomed || $('#preview-steps').hidden) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    $('#preview-steps ' + (event.key === 'ArrowLeft' ? 'button:first-child' : 'button:last-child')).click();
  });
  const box = $('.preview-image-wrap');
  $('#art-preview-zoom').onclick = () => {
    const preview = S.modal?.preview;
    setPreviewZoom(preview, preview?.zoomed ? undefined : 1);
  };
  box.addEventListener('wheel', event => {
    const preview = S.modal?.preview;
    if (!preview?.image || !event.deltaY) return;
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 120 : 1);
    setPreviewZoom(preview, preview.scale * Math.exp(-Math.max(-240, Math.min(240, delta)) / 480), event);
  }, { passive: false });
  let drag: { id: number; x: number; y: number; left: number; top: number };
  box.addEventListener('pointerdown', event => {
    if (!S.modal?.preview || !box.classList.contains('pannable') || event.button !== 0
      || (event.target as HTMLElement).id !== 'art-preview-image') return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: box.scrollLeft, top: box.scrollTop };
    box.setPointerCapture(event.pointerId);
    box.classList.add('dragging');
  });
  box.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) box.scrollTo(drag.left + drag.x - event.clientX, drag.top + drag.y - event.clientY);
  });
  box.addEventListener('lostpointercapture', () => { drag = null; box.classList.remove('dragging'); });
  new ResizeObserver(() => {
    const preview = S.modal?.preview;
    if (preview?.image) setPreviewZoom(preview, preview.zoomed ? preview.scale : undefined);
  }).observe(box);
}
