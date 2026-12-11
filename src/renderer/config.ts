import type { Config } from './types.ts';
import { $ } from './dom.ts';
import { S } from './state.ts';

export async function syncCfg() { S.cfg = await window.api.cfgGet(); }
// cfgSet returns the saved config for the renderer copy.
export async function savePatch(patch: Partial<Config>) {
  S.cfg = await window.api.cfgSet(patch);
  if (['api_key', 'artwork_filters', 'include_animated', 'include_nsfw', 'include_humor'].some(key => Object.hasOwn(patch, key))) {
    S.cardArtCache.clear();
    S.previewCache = {};
  }
  applyTheme();
}
export function applyTheme() {
  const mode = ['dark', 'light'].includes(S.cfg.theme) ? S.cfg.theme : 'system';
  const theme = mode === 'system' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : mode;
  document.documentElement.dataset.theme = theme;
  const button = $('#theme-cycle');
  $('use', button)?.setAttribute('href', '#i-theme-' + theme);
  button.setAttribute('aria-label', `Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`);
}
