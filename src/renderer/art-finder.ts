import type { Artwork, ArtworkFilters, ArtworkKind, ArtworkSet, FinderChoice, GameRow } from './types.ts';
import { $, folderKey } from './dom.ts';
import { S } from './state.ts';
import { rowPayload } from './steam-apply.ts';
import { defaultPickerFilters, pickerFilters } from './art-filters.ts';
import { ART_TABS, ART_PAGE_SIZE, artStatus, renderArtTabs } from './art-dialog.ts';
import { loadArtTabs, sameArtwork } from './art-choices.ts';

const FINDER_MAX_PAGES = 5;
const finderArtworkKey = (item: Artwork) => item.id || item.url;

async function finderChoice({ sgdbId, kind, filters, previous, current, shuffle, expand, allowAnimation = true }: { sgdbId: number; kind: ArtworkKind; filters: ArtworkFilters; previous: FinderChoice; current: Artwork; shuffle: boolean; expand: boolean; allowAnimation?: boolean }): Promise<FinderChoice> {
  const filterKey = JSON.stringify(filters);
  const cached = previous?.filterKey === filterKey ? previous : null;
  const pool = new Map(cached?.pool);
  const seen = new Set(cached?.seen);
  let query = cached?.query || filters;
  let nextPage = cached ? cached.nextPage : 0;
  const isAlternative = (image: Artwork) => !sameArtwork(image, current) && !(current?.id && current.id === image.id);
  const loadPage = async (page: number) => {
    const images = await window.api.artList({ sgdbId, kind, page, filters: query });
    for (const image of images) if (image.url) pool.set(finderArtworkKey(image), image);
    nextPage = images.length === ART_PAGE_SIZE && page + 1 < FINDER_MAX_PAGES ? page + 1 : null;
  };
  if (!cached || (expand && nextPage !== null)) await loadPage(nextPage);
  const hasAlternative = () => [...pool.values()].some(isAlternative);
  if (JSON.stringify(query) === filterKey && nextPage === null && !hasAlternative()) {
    const defaults = defaultPickerFilters(kind);
    const relaxed: ArtworkFilters = { ...filters, styles: undefined, mimes: undefined, dimensions: defaults.dimensions };
    if (JSON.stringify(relaxed) !== filterKey) {
      query = relaxed;
      await loadPage(0);
    }
    if (nextPage === null && !hasAlternative() && (filters.static === false || (allowAnimation && !filters.animated))) {
      query = { ...relaxed, static: true, animated: allowAnimation };
      await loadPage(0);
    }
  }
  const alternatives = [...pool.values()].filter(isAlternative);
  const unseen = alternatives.filter(image => !seen.has(finderArtworkKey(image)));
  if (!unseen.length && alternatives.length) seen.clear();
  const options = unseen.length ? unseen : alternatives;
  const index = shuffle ? Math.floor(Math.random() * options.length) : 0;
  const item = options[index];
  if (!item) return null;
  seen.add(finderArtworkKey(item));
  return { sgdbId, item, pool, seen, nextPage, filterKey, query };
}

async function suggestArtwork(row: GameRow, art: ArtworkSet, sgdbId: number, sgdbName: string, owned: Partial<Record<ArtworkKind, FinderChoice>>, shuffle: boolean, expand: boolean) {
  const desktop = row.source === 'desktop';
  const kinds: ArtworkKind[] = desktop ? ['icon'] : ART_TABS.map(([kind]) => kind);
  const customIcon = desktop && (row.iconChoice || (row.icon && (folderKey(row.icon) !== folderKey(row.exe) || row.iconIndex)));
  const targets = kinds.filter(kind => shuffle || (!art[kind] && !customIcon));
  if (!targets.length) return null;
  const payload = row.source === 'desktop' ? null : rowPayload(row);
  if (!sgdbId) {
    const candidate = { display: row.display, source: row.source, steamAppid: payload?.steamAppid, sgdbId: row.sgdbId, query: row.query };
    const { rows: [match] } = await window.api.matchAuto({ rows: [candidate], persist: false });
    if (!match?.sgdbId) return null;
    ({ sgdbId, sgdbName } = match);
  }
  const choices = await Promise.allSettled(targets.map(async kind => {
    if (payload && !shuffle) {
      const request = { row: payload, kind, existsOnly: true };
      const current = await window.api.artCurrent(request);
      if (current && (row.source !== 'steam'
        || current.file !== (await window.api.artCurrent({ ...request, stock: true }))?.file)) return null;
    }
    const previous = owned[kind]?.sgdbId === sgdbId ? owned[kind] : null;
    const current = art[kind] || (desktop ? row.iconChoice : null);
    return finderChoice({ sgdbId, kind, filters: pickerFilters(kind, row), previous, current, shuffle, expand, allowAnimation: !desktop });
  }));
  const found: Partial<Record<ArtworkKind, FinderChoice>> = {};
  const failed: ArtworkKind[] = [];
  choices.forEach((choice, index) => {
    const kind = targets[index];
    if (choice.status === 'rejected') failed.push(kind);
    else if (choice.value) found[kind] = choice.value;
  });
  return failed.length || Object.keys(found).length ? { sgdbId, sgdbName, art: found, failed } : null;
}

export async function findArtworkForGame(shuffle = false) {
  const m = S.modal;
  const button = $('#art-find-for-me');
  if (!m || button.disabled || !S.cfg.api_key) return;
  const desktop = m.row.source === 'desktop';
  const id = m.sgdbId;
  if (m.finder && m.finder.id !== id) m.finderClicks = 0;
  const expand = ++m.finderClicks >= 3;
  const owned = m.finder?.id === id ? m.finder.choices : {};
  const selected = { ...m.sel };
  const key = S.cfg.api_key;
  const search = m.search;
  button.disabled = $('#art-random').disabled = true;
  artStatus(shuffle ? (desktop ? 'Finding a random icon…' : 'Finding random artwork…')
    : desktop ? 'Looking for an icon…' : 'Finding artwork…');
  try {
    const result = await suggestArtwork(m.row, selected, id, m.row.sgdbName, owned, shuffle, expand);
    if (S.modal !== m || S.cfg.api_key !== key || m.search !== search
      || (m.sgdbId !== id && result?.sgdbId !== m.sgdbId)) return;
    if (!result) {
      artStatus(shuffle ? 'No other suggestions for the current filters.'
        : desktop ? 'No missing icon found.' : 'No missing artwork found.');
      return;
    }
    const failed = ART_TABS.filter(([kind]) => result.failed.includes(kind)).map(([, label]) => label.toLowerCase());
    const failure = failed.length ? `Could not check ${desktop ? 'for an icon' : failed.join(', ')}.` : '';
    const tracked = { ...owned };
    let added = 0;
    for (const [kind, choice] of Object.entries(result.art) as [ArtworkKind, FinderChoice][]) {
      if (choice.filterKey !== JSON.stringify(pickerFilters(kind, m.row))) continue;
      if (m.sel[kind] !== selected[kind]) continue;
      tracked[kind] = choice;
      m.sel[kind] = choice.item;
      added++;
    }
    if (!added) {
      artStatus(failure || 'No other suggestions for the current filters.');
      return;
    }
    if (m.sgdbId !== result.sgdbId) m.search = (m.search || 0) + 1;
    m.sgdbId = result.sgdbId;
    if (m.matchSource !== 'manual') m.matchSource = 'finder';
    if (!m.games.some(game => game.id === result.sgdbId) && result.sgdbName) {
      m.games.push({ id: result.sgdbId, name: result.sgdbName });
    }
    $('#art-id').value = String(result.sgdbId);
    m.finder = { id: result.sgdbId, choices: tracked };
    renderArtTabs();
    const finishedSearch = m.search;
    await loadArtTabs();
    if (S.modal === m && m.search === finishedSearch) {
      const found = desktop ? (shuffle ? 'New icon suggestion ready.' : 'Icon suggestion ready.')
        : `${shuffle ? 'Randomized' : 'Found'} artwork for ${added} type${added === 1 ? '' : 's'}.`;
      artStatus(`${found} Save to review.${failure ? ` ${failure}` : ''}`);
    }
  } catch (error) {
    if (S.modal === m) artStatus(`${desktop ? 'Icon' : 'Artwork'} search failed. ${error.message || error}`);
  } finally {
    if (S.modal === m) button.disabled = $('#art-random').disabled = false;
  }
}
