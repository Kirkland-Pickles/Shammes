import type { SteamArtworkRow } from './bridge.ts';
import type { Artwork, ArtworkFilters, ArtworkKind, ArtworkTab, PickerState } from './types.ts';
import { $, $$, esc, baseName, renderChoiceList } from './dom.ts';
import { S } from './state.ts';
import { log, handleAction } from './feedback.ts';
import { rowPayload } from './steam-apply.ts';
import { desktopIconPreview, localArtPreview, renderDesktopIconChoices } from './windows-view.ts';
import { defaultPickerFilters, pickerFilters, artworkCacheKey, renderArtFilters } from './art-filters.ts';
import { ART_PAGE_SIZE, modalTabs, artStatus, renderArtTabs, closeArtPreview } from './art-dialog.ts';
import { dragLogo } from './logo-position.ts';
import { openArtPreview } from './art-preview.ts';

export async function loadArtTabs(more = false) {
  const m = S.modal;
  if (!m) return;
  if (!more) {
    if (m.preview) closeArtPreview();
    m.previewReturn = null;
    $('.thumbScroll').scrollTop = 0;
    previewPair(m);
  }
  if (m.tab === 'manage') return renderArtManage(m);
  if (!S.cfg.api_key) {
    const kind = m.tab, appid = m.steamId;
    const image = appid ? await stockArtwork(m, kind) : null;
    if (S.modal !== m || m.tab !== kind || m.steamId !== appid) return;
    renderArtGrid();
    if (image && m.row.source === 'desktop') $('#art-grid').appendChild(artThumb(image, 'Steam artwork', { file: image.file }));
    artStatus(image ? 'Select an image.' : appid ? 'No Steam artwork found for this type.' : 'Search Steam to find a game.');
    return;
  }
  if (!m.sgdbId || !S.cfg.api_key) { renderArtGrid(); return; }
  const { sgdbId, tab: kind } = m;
  const key = artworkCacheKey(m);
  const page = m.cache[key] ||= { items: [], next: 0, more: true, pending: null };
  const start = more ? page.items.length : 0;
  if (!more && (!page.next || page.pending)) renderArtGrid(true);
  if (more && (!page.more || page.pending)) return;
  if (!page.next || more || page.pending) {
    artStatus(`Loading artwork for SGDB ${sgdbId}…`);
    if ($('#art-more')) $('#art-more').disabled = true;
  }
  try {
    if (!page.pending && (!page.next || more)) {
      page.pending = window.api.artList({ sgdbId, kind, page: page.next,
        filters: pickerFilters(kind) })
        .then(items => {
          const urls = new Set(page.items.map(item => item.url));
          page.items.push(...items.filter(item => !urls.has(item.url)));
          page.next++;
          page.more = items.length === ART_PAGE_SIZE;
        }).finally(() => { page.pending = null; });
    }
    await page.pending;
    if (S.modal !== m || artworkCacheKey(m) !== key) return;
    const name = m.games?.find(game => game.id === sgdbId)?.name || `SGDB ${sgdbId}`;
    artStatus(`${name}: ${page.items.length} images. Select an image.`);
    renderArtGrid(false, start);
  } catch (e) {
    if (S.modal !== m || artworkCacheKey(m) !== key) return;
    artStatus(`Load failed: ${e.message || e}`);
    if (start === 0 && !page.items.length) {
      const grid = $('#art-grid');
      grid.replaceChildren();
      const panel = document.createElement('div');
      panel.className = 'art-load-error';
      const message = document.createElement('div');
      message.className = 'muted';
      message.textContent = `Load failed: ${e.message || e}`;
      const retry = document.createElement('button');
      retry.className = 'btn sm';
      retry.type = 'button';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => loadArtTabs());
      panel.append(message, retry);
      grid.append(panel);
    }
    if ($('#art-more')) $('#art-more').disabled = false;
  }
}

export function sameArtwork(a: Artwork, b: Artwork) {
  return !!(a && b && ((a.file && a.file === b.file) || (a.url && a.url === b.url)
    || (a.exeIcon && b.exeIcon) || (a.keepIcon && b.keepIcon)));
}

async function stockArtwork(m: PickerState, kind: ArtworkKind) {
  const row: SteamArtworkRow = !S.cfg.api_key && m.steamId
    ? { source: 'steam', steamAppid: m.steamId }
    : m.row.source !== 'desktop' ? rowPayload(m.row) : null;
  if (!row) return null;
  m.stock[kind] ||= window.api.artCurrent({ row, kind, stock: true })
    .then(current => current || (row.source === 'steam' ? window.api.artOfficial({ row, kind }) : null))
    .catch((e): null => { log(`Stock artwork: ${e.message}`); return null; });
  return m.stock[kind];
}

function currentArtwork(m: PickerState, kind: ArtworkKind) {
  if (m.row.source === 'desktop') return null;
  return m.current[kind] ||= window.api.artCurrent({ row: rowPayload(m.row), kind }).catch((): null => null);
}

async function chosenArtwork(m: PickerState, kind: ArtworkKind): Promise<Artwork> {
  const choice = m.sel[kind];
  if (m.row.source === 'desktop') {
    if (choice?.exeIcon) return { url: await window.api.desktopIcon(m.row.exe).catch((): null => null) };
    if (choice?.file || choice?.url || choice?.thumb) return choice;
    return { url: await desktopIconPreview(m.row).catch((): null => null) };
  }
  if (choice?.reset) return stockArtwork(m, kind);
  if (!choice?.appliedFile && (choice?.file || choice?.url)) return choice;
  return await currentArtwork(m, kind) || choice;
}

async function loadThumbnail(image: HTMLImageElement, art: Artwork) {
  if (art.thumb && art.thumb !== art.url) {
    image.src = art.thumb;
    try { return await image.decode(); }
    catch (error) { if (!art.url && !art.file) throw error; }
  }
  image.src = art.url || (art.file && await localArtPreview(art.file)) || '';
  await image.decode();
}

async function previewPair(m: PickerState) {
  const toggle = $('#art-pair');
  const grid = $('#art-grid');
  toggle.hidden = true;
  grid.classList.remove('paired');
  grid.style.removeProperty('--companion');
  const tab = m.tab;
  if (tab !== 'hero' && tab !== 'logo') return;
  const other = tab === 'hero' ? 'logo' : 'hero';
  const choice = m.sel[other], stock = m.stock;
  const image = new Image();
  try {
    const art = await chosenArtwork(m, other);
    if (!art) return;
    const thumb = art.file && !art.thumb ? await window.api.artThumbnail(art.file).catch((): null => null) : null;
    await loadThumbnail(image, thumb ? { ...art, thumb } : art);
  } catch { return; }
  if (m !== S.modal || tab !== m.tab || choice !== m.sel[other] || stock !== m.stock) return;
  const input = $('input', toggle);
  input.onchange = () => grid.classList.toggle('paired', input.checked);
  grid.classList.toggle('paired', input.checked);
  grid.style.setProperty('--companion', `url(${JSON.stringify(image.src)})`);
  $('.switch-label', toggle).textContent = other === 'logo' ? 'Show logo' : 'Show background';
  toggle.hidden = false;
}

function renderArtManage(m: PickerState) {
  m.moreObserver?.disconnect();
  closeArtPreview();
  const grid = $('#art-grid');
  grid.replaceChildren();
  grid.dataset.kind = 'manage';
  artStatus('');
  const desktop = m.row.source === 'desktop';
  const preview = document.createElement('div');
  preview.className = 'steam-preview';
  if (!desktop) grid.append(preview);
  for (const [kind, label] of modalTabs()) {
    if (kind === 'manage') continue;
    const cell = document.createElement('div');
    cell.className = 'manage-artwork';
    cell.innerHTML = `<strong>${label}</strong><div class="manage-preview"></div><span class="muted small"></span>
      <div class="row"><button class="btn sm" data-manage="change">Change</button><button class="text-btn" data-manage="restore">${m.row.source !== 'desktop' && (m.row.source === 'steam' || m.row.inSteam) ? 'Restore default' : 'Clear selection'}</button></div>`;
    let layer: HTMLElement;
    if (kind === 'grid' || kind === 'hero' || kind === 'logo') {
      layer = document.createElement('div');
      layer.className = 'manage-preview';
      layer.dataset.kind = kind;
      if (kind !== 'hero') layer.dataset.title = m.row.display;
      preview.append(layer);
    }
    grid.appendChild(cell);
    $('[data-manage="change"]', cell).onclick = () => { m.tab = kind; renderArtTabs(); renderArtFilters(); loadArtTabs(); };
    const refresh = () => renderManageImage(m, kind, label, cell, layer);
    const restore = $('[data-manage="restore"]', cell);
    restore.hidden = desktop;
    restore.onclick = () => {
      restoreArtKind(kind);
      refresh();
    };
    refresh();
  }
}

async function renderManageImage(m: PickerState, kind: ArtworkKind, label: string, cell: HTMLElement, layer?: HTMLElement) {
  const slot = $('.manage-preview', cell);
  const caption = $('span', cell);
  layer?.replaceChildren();
  slot.innerHTML = `<button type="button" class="manage-preview-open" aria-label="View full ${esc(label.toLowerCase())} image" hidden><img alt=""></button>`;
  const button = $('button', slot);
  const image = $('img', slot);
  caption.textContent = 'Loading…';
  const choice = m.sel[kind];
  const current = await chosenArtwork(m, kind);
  if (S.modal !== m || m.tab !== 'manage' || !button.isConnected) return;
  const description = choice?.reset ? 'Default artwork will be restored.'
    : choice && !choice.appliedFile ? 'Selected artwork' : current ? 'Current artwork' : 'No custom artwork';
  caption.textContent = current ? 'Loading preview…' : description;
  if (!current) return;
  try { await loadThumbnail(image, current); }
  catch {
    if (button.isConnected) caption.textContent = 'Preview could not load.';
    return;
  }
  if (S.modal !== m || !button.isConnected) return;
  const open = (trigger: HTMLElement) => openArtPreview(current.file || current.url ? current : { url: image.src }, trigger, kind);
  button.onclick = () => open(button);
  button.hidden = false;
  if (layer) {
    const copy = button.cloneNode(true) as HTMLButtonElement;
    if (kind === 'logo') dragLogo(m, copy, image.naturalWidth / image.naturalHeight);
    else copy.onclick = () => open(copy);
    layer.replaceChildren(copy);
  }
  caption.textContent = description;
}

export function isPicked(kind: ArtworkTab, item: Artwork) {
  if (kind === 'manage') return false;
  const choice = S.modal.sel[kind];
  return choice ? sameArtwork(choice, item) : !!item.current;
}

async function renderArtChoice() {
  const m = S.modal;
  const kind = m.tab;
  if (kind === 'manage') return;
  const current = await m.current[kind];
  const stock = await m.stock[kind];
  if (S.modal !== m || m.tab !== kind) return;
  const choice = m.row.art[kind];
  const applied = current && (!choice || choice.file === current.file || choice.appliedFile === current.file);
  const item = applied ? current : choice || current;
  const url = item?.url || (item?.file ? await window.api.artPreviewFile(item.file).catch((e): null => {
    log(`Artwork preview failed for ${item.file}: ${e.message || e}`);
    return null;
  }) : null);
  if (S.modal !== m || m.tab !== kind || m.row.art[kind] !== choice) return;
  const slot = $('#art-choice');
  if (!slot) return;
  const stockSlot = $('#art-stock');
  stockSlot.hidden = !stock;
  stockSlot.replaceChildren(...(stock ? [artThumb(stock, 'Stock Steam artwork', { file: stock.file, current: !choice && sameArtwork(stock, current) })] : []));
  slot.hidden = !item || sameArtwork(stock, item);
  slot.replaceChildren(...(item && !sameArtwork(stock, item) ? [artThumb({ ...item, url }, applied ? 'Current artwork' : '',
    choice || { file: current.file, current: true })] : []));
  $$<ArtworkCell>('#art-grid > .thumb').forEach((cell) => { cell.hidden = cell._broken || sameArtwork(choice, cell._art); });
}

export interface ArtworkCell extends HTMLDivElement { _art?: Artwork; _broken?: boolean }

function renderArtGrid(loading = false, start = 0) {
  if (!start) closeArtPreview();
  const m = S.modal;
  m?.moreObserver?.disconnect();
  const grid = $('#art-grid');
  if (!start) grid.innerHTML = '';
  else $('#art-more')?.remove();
  if (!m || m.tab === 'manage') return;
  const kind = m.tab;
  grid.dataset.kind = kind;
  for (const id of start ? [] : ['art-stock', 'art-choice']) {
    const slot = document.createElement('div');
    slot.id = id;
    slot.hidden = true;
    grid.appendChild(slot);
  }
  if (m.row.source === 'desktop') handleAction('Icon preview', renderDesktopIconChoices)();
  else {
    currentArtwork(m, kind);
    stockArtwork(m, kind);
    handleAction('Artwork preview', renderArtChoice)();
  }
  if (!S.cfg.api_key) return;
  if (loading || !m.sgdbId) {
    grid.insertAdjacentHTML('beforeend', `<div class="muted">${m.sgdbId ? 'Loading…' : 'Search or enter an SGDB game ID first.'}</div>`);
    return;
  }
  const page = m.cache[artworkCacheKey(m)];
  const items = page?.items || [];
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'art-load-error muted';
    empty.textContent = 'No SGDB images of this type.';
    const defaults = defaultPickerFilters(kind);
    if (m.row.source === 'desktop') Object.assign(defaults, { static: true, animated: false });
    const changed = $$<HTMLInputElement>('#art-filter-fields input').some(input => {
      const value = defaults[input.dataset.filter as keyof ArtworkFilters];
      return input.checked !== (Array.isArray(value) ? value.includes(input.value) : value ?? true);
    });
    if (changed) {
      const reset = document.createElement('button');
      reset.className = 'btn sm';
      reset.textContent = 'Reset filters';
      reset.onclick = () => $('#art-filter-reset').click();
      empty.appendChild(reset);
    }
    grid.appendChild(empty);
    return;
  }
  for (const im of items.slice(start)) grid.appendChild(artThumb(im));
  if (page.more) {
    const button = document.createElement('button');
    button.id = 'art-more';
    button.className = 'btn';
    button.textContent = 'Load more';
    button.addEventListener('click', () => loadArtTabs(true));
    grid.appendChild(button);
    const sgdbId = m.sgdbId;
    m.moreObserver = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting) || !button.isConnected
        || S.modal !== m || m.tab !== kind || m.sgdbId !== sgdbId || button.disabled) return;
      m.moreObserver.disconnect();
      loadArtTabs(true);
    }, { root: grid.parentElement, rootMargin: '100px' });
    m.moreObserver.observe(button);
  }
}

export function artThumb(im: Artwork, label = '', selection = im) {
  const modal = S.modal;
  const kind = S.modal.tab;
  const cell = document.createElement('div') as ArtworkCell;
  cell._art = selection;
  cell.className = `thumb${isPicked(kind, selection) ? ' picked' : ''}`;
  const selectionLabel = label || (im.id ? `${kind} image ${im.id} by ${im.author || 'unknown author'}` : `${kind} image ${baseName(im.file) || im.url || ''}`);
  cell.innerHTML = `<button class="thumb-select" type="button" aria-label="Select ${esc(selectionLabel)}" aria-pressed="${String(isPicked(kind, selection))}">
      <span class="thumb-image"><img loading="lazy" decoding="async" width="${Number(im.width) || 600}" height="${Number(im.height) || 900}" src="${esc(im.thumb || im.url)}" alt=""></span>
      ${label ? `<span class="meta">${esc(label)}</span>` : ''}</button>
    <button class="thumb-peek" type="button" aria-label="Preview ${esc(selectionLabel)}"><svg class="icon" aria-hidden="true"><use href="#i-preview"/></svg></button>`;
  $('.thumb-select', cell).addEventListener('click', () => pickArt(kind, selection));
  const image = $('img', cell);
  image.addEventListener('error', () => {
    log(`Artwork image failed to load: ${im.file || (image.src.startsWith('data:') ? 'local image data' : image.src)}`,
      modal.row.source === 'desktop' ? 'desktop' : 'library');
    if (im.url && image.getAttribute('src') !== im.url) { image.src = im.url; return; }
    cell._broken = true;
    cell.hidden = true;
    if (['art-choice', 'art-stock'].includes(cell.parentElement?.id)) cell.parentElement.hidden = true;
    if (S.modal === modal && modal.tab === kind) artStatus('An image could not load and was hidden. Details are in the log.');
  });
  const peek = $('.thumb-peek', cell);
  peek.onclick = () => openArtPreview(im, peek, kind);
  $('.thumb-select', cell).ondblclick = () => peek.click();
  return cell;
}

function pickArt(kind: ArtworkTab, item: Artwork) {
  if (kind === 'manage') return;
  S.modal.sel[kind] = item.file ? { file: item.file, appliedFile: item.appliedFile } : item;
  artStatus(`${modalTabs().find(([tab]) => tab === kind)?.[1] || kind} saved.`);
  renderArtTabs();
}

export function restoreArtKind(kind: ArtworkTab) {
  if (kind === 'manage') return;
  const m = S.modal;
  if (m.row.source !== 'desktop' && (m.row.source === 'steam' || m.row.inSteam)) m.sel[kind] = { reset: true };
  else delete m.sel[kind];
  artStatus(m.sel[kind]?.reset ? `${kind}: default artwork will be restored when you apply.` : `${kind}: selection cleared.`);
  renderArtTabs();
}

export async function artSearch(showMatches = false) {
  const m = S.modal;
  const q = $('#art-q').value.trim();
  if (!q) return;
  const search = m.search = (m.search || 0) + 1;
  artStatus(`Searching ${S.cfg.api_key ? 'SGDB' : 'Steam'} for '${q}'...`);
  try {
    const games = await (S.cfg.api_key ? window.api.sgdbSearch(q) : window.api.steamArtworkSearch(q));
    if (S.modal !== m || m.search !== search) return;
    m.games = games;
    const sel = $('#art-games');
    const matches = $('#art-matches');
    matches.hidden = !showMatches || games.length < 2;
    sel.innerHTML = '';
    if (!games.length) { artStatus(S.cfg.api_key ? 'No SGDB matches. Try another query or paste an ID.' : 'No Steam matches. Try another search.'); return; }
    for (const g of games) {
      const o = document.createElement('option');
      o.value = String(g.id);
      o.textContent = `${g.name}  [${g.id}]`;
      o.title = o.textContent;
      sel.appendChild(o);
    }
    const g = games.find((game) => game.id === (S.cfg.api_key ? m.sgdbId : m.steamId)) || games[0];
    sel.value = String(g.id);
    renderChoiceList(sel);
    if (!S.cfg.api_key) { m.stock = {}; m.steamId = g.id; await loadArtTabs(); return; }
    if (showMatches) m.matchSource = 'manual';
    m.sgdbId = g.id;
    $('#art-id').value = String(g.id);
    artStatus(`Matched '${g.name}' (${g.id}). Loading artwork…`);
    await loadArtTabs();
  } catch (e) {
    if (S.modal === m && m.search === search) artStatus(`Search failed: ${e.message || e}`);
  }
}

export async function artLoadId() {
  const m = S.modal;
  const value = $('#art-id').value.trim();
  if (!m || !value) return;
  const gid = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(gid) || gid <= 0) {
    artStatus('Enter a valid SGDB game ID.');
    return;
  }
  m.matchSource = 'manual';
  if (gid === m.sgdbId) return;
  $('#art-matches').hidden = true;
  m.search = (m.search || 0) + 1;
  m.sgdbId = gid;
  await loadArtTabs();
}
