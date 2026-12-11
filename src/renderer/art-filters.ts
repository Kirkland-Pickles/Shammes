import type { ArtworkKind, ArtworkTab, PickerState, ArtworkFilters, KindFilters } from './types.ts';
import { $, $$ } from './dom.ts';
import { S } from './state.ts';
import { handleAction } from './feedback.ts';
import { savePatch } from './config.ts';
import { loadArtTabs } from './art-choices.ts';

export const ART_DIMENSIONS: Partial<Record<ArtworkTab, string[]>> = {
  grid: ['600x900', '342x482', '660x930', '512x512', '1024x1024'],
  wide: ['460x215', '920x430', '512x512', '1024x1024'],
  hero: ['1920x620', '3840x1240', '1600x650'],
  icon: [1024, 768, 512, 310, 256, 194, 192, 180, 160, 152, 150, 144, 128, 120, 114,
    100, 96, 90, 80, 76, 72, 64, 60, 57, 56, 54, 48, 40, 35, 32, 28, 24, 20, 16, 14, 10, 8].map(String),
};
const dimensionLabel = (kind: ArtworkKind, value: string) => kind === 'icon' ? `${value}x${value}` : value;

export function defaultPickerFilters(kind: ArtworkTab): ArtworkFilters {
  return {
    static: true, animated: !!S.cfg.include_animated, untagged: true,
    nsfw: !!S.cfg.include_nsfw, humor: !!S.cfg.include_humor, epilepsy: true,
    ...(ART_DIMENSIONS[kind] ? { dimensions: ART_DIMENSIONS[kind].filter(value =>
      !['grid', 'wide'].includes(kind) || !['512x512', '1024x1024'].includes(value)) } : {}),
  };
}

export function pickerFilters(kind: ArtworkTab, row = S.modal?.row): ArtworkFilters {
  return { ...defaultPickerFilters(kind), ...S.cfg.artwork_filters, ...(kind !== 'manage' ? S.modal?.typeFilters?.[kind] : null),
    ...(row?.source === 'desktop' ? { static: true, animated: false } : {}) };
}

const TYPE_ART_FILTERS = ['styles', 'mimes', 'dimensions'];

export function artworkCacheKey(m: PickerState) {
  return `${m.sgdbId}:${m.tab}:${JSON.stringify(pickerFilters(m.tab))}`;
}

export function renderArtFilters() {
  const m = S.modal;
  if (!m) return;
  const kind = m.tab;
  $('#art-filters').hidden = kind === 'manage' || !S.cfg.api_key;
  $('#art-clear').hidden = m.row.source === 'desktop' || kind === 'manage';
  $('#art-clear').textContent = m.row.source !== 'desktop' && (m.row.source === 'steam' || m.row.inSteam) ? 'Restore default' : 'Clear selection';
  $('#art-file').hidden = kind === 'manage';
  $('#art-url').hidden = m.row.source === 'desktop' || kind === 'manage';
  if (kind === 'manage') return;
  const values = pickerFilters(kind);
  const styles = kind === 'logo' ? ['official', 'white', 'black', 'custom']
    : kind === 'icon' ? ['official', 'custom']
    : ['alternate', ...(kind === 'hero' ? [] : ['white_logo', 'no_logo']), 'blurred', 'material'];
  const dimensions = ART_DIMENSIONS[kind] || [];
  const formats = kind === 'icon' ? ['image/png', 'image/vnd.microsoft.icon']
    : kind === 'logo' ? ['image/png', 'image/webp'] : ['image/png', 'image/jpeg', 'image/webp'];
  const labels: Record<string, string> = { static: 'Static', animated: 'Animated', untagged: 'Untagged', nsfw: 'Adult Content',
    humor: 'Humor', epilepsy: 'Epilepsy', material: 'Minimal', white_logo: 'White Logo', no_logo: 'No Logo',
    'image/png': 'PNG', 'image/jpeg': 'JPEG', 'image/webp': 'WebP', 'image/vnd.microsoft.icon': 'ICO' };
  const groups: [string, 'styles' | 'mimes' | 'dimensions' | null, string[]][] = [['Motion', null, ['static', 'animated']], ['Content', null, ['untagged', 'nsfw', 'humor', 'epilepsy']],
    ['Style', 'styles', styles], ['Format', 'mimes', formats], ['Dimensions', 'dimensions', dimensions]];
  const host = $('#art-filter-fields');
  const dimensionsOpen = host.dataset.kind === kind && $<HTMLDetailsElement>('.filter-size-disclosure', host)?.open;
  host.dataset.kind = kind;
  host.innerHTML = groups.filter(([, , options]) => options.length).map(([title, field, options]) => {
    const choices = options.map(value => {
      const selected = field ? values[field]?.includes(value) ?? true : values[value as keyof ArtworkFilters];
      const label = field === 'dimensions' ? dimensionLabel(kind, value) : labels[value] || value.charAt(0).toUpperCase() + value.slice(1);
      return `<label class="check"><input type="checkbox" data-filter="${field || value}" value="${value}" ${selected ? 'checked' : ''}
        ${m.row.source === 'desktop' && ['static', 'animated'].includes(value) ? 'disabled' : ''}>${label}</label>`;
    }).join('');
    if (field === 'dimensions' && options.length > 12) {
      const count = options.filter(value => values.dimensions?.includes(value) ?? true).length;
      return `<fieldset class="filter-dimensions"><legend class="sr-only">${title}</legend>
        <details class="filter-size-disclosure" ${dimensionsOpen ? 'open' : ''}><summary>${title}<span data-size-count>${count} selected</span></summary>
        <div class="filter-options">${choices}</div></details></fieldset>`;
    }
    return `<fieldset ${title === 'Motion' && m.row.source === 'desktop' ? 'hidden' : ''}><legend class="sr-only">${title}</legend>
      <div class="filter-row"><span aria-hidden="true">${title}</span><div class="filter-options">${choices}</div></div></fieldset>`;
  }).join('');
  host.onchange = event => handleAction('Artwork filters', async () => {
    const target = event.target as HTMLInputElement;
    const inputs = [...target.closest('fieldset').querySelectorAll('input')];
    if (!inputs.some(input => input.checked) && ['static', 'animated'].includes(target.dataset.filter)) {
      inputs.find(input => input !== target).checked = true;
    }
    const field = target.dataset.filter;
    if (TYPE_ART_FILTERS.includes(field)) {
      const selected = inputs.filter(input => input.checked).map(input => input.value);
      (m.typeFilters[kind] ||= {})[field as keyof KindFilters] = selected;
      const sizes = $('[data-size-count]', host);
      if (sizes && field === 'dimensions') sizes.textContent = `${selected.length} selected`;
    } else {
      const shared = $$<HTMLInputElement>('input:not(:disabled)', host).filter(input => !TYPE_ART_FILTERS.includes(input.dataset.filter));
      await savePatch({ artwork_filters: { ...S.cfg.artwork_filters,
        ...Object.fromEntries(shared.map(input => [input.dataset.filter, input.checked])) } });
    }
    if (S.modal !== m || m.tab !== kind) return;
    await loadArtTabs();
  })();
  $('#art-filter-reset').onclick = handleAction('Reset filters', async () => {
    const filters = m.row.source === 'desktop'
      ? Object.fromEntries(Object.entries(S.cfg.artwork_filters || {}).filter(([field]) => ['static', 'animated'].includes(field)))
      : {};
    await savePatch({ artwork_filters: filters });
    delete m.typeFilters[kind];
    if (S.modal !== m || m.tab !== kind) return;
    renderArtFilters();
    await loadArtTabs();
  });
}
