import type { LibraryView } from './types.ts';
import { $, $$, esc } from './dom.ts';
import { S, libraryView } from './state.ts';
import { wallpaperBrowse, wallpaperLoadingMessage } from './wallpaper.ts';

export function log(line: unknown, library: LibraryView | 'settings' = 'library') {
  const key = library === 'settings' ? libraryView() : library;
  const entry = `[${new Date().toLocaleTimeString('en-GB', { hour12: false })}] ${String(line)}`;
  ((S.logs ||= {})[key] ||= []).push(entry);
  if (libraryView() !== key) return;
  const box = $('#log');
  const div = document.createElement('div');
  div.textContent = entry;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}
export function renderLog() {
  const box = $('#log');
  box.replaceChildren(...(S.logs?.[libraryView()] || []).map(line => {
    const div = document.createElement('div');
    div.textContent = line;
    return div;
  }));
  box.scrollTop = box.scrollHeight;
}
export function renderStatus() {
  const view = libraryView();
  $('#status').textContent = view === 'wallpaper' && wallpaperBrowse.image
    ? wallpaperLoadingMessage : S.statusByView?.[view] || '';
}
export function status(message: string, view: LibraryView = 'library') {
  (S.statusByView ||= {})[view] = message;
  if (libraryView() === view) renderStatus();
}
export function setBar(current: number, total: number) {
  $('#fill').style.transform = `scaleX(${total > 0 ? current / total : 0})`;
  // Hide bar when there's no job
  const wrap = $('#progwrap');
  if (wrap) wrap.hidden = !(total > 0);
}
let toastTimer: ReturnType<typeof setTimeout>;
let toastFlight: ReturnType<typeof setTimeout>;
const TOAST_FLIGHT_DELAY = 800;
const TOAST_FLIGHT_MS = 520;

// Clone an element, fly it into a target, then remove the clone.
function flyClone(source: HTMLElement, target: HTMLElement, className: string, duration: number) {
  const from = source.getBoundingClientRect();
  const to = target.getBoundingClientRect();
  if (!from.width || !from.height || !to.width || !to.height) return null;

  const ghost = source.cloneNode(true) as HTMLElement;
  ghost.removeAttribute('id');
  ghost.removeAttribute('role');
  ghost.removeAttribute('aria-live');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.className = className;
  Object.assign(ghost.style, {
    left: `${from.left}px`,
    top: `${from.top}px`,
    width: `${from.width}px`,
    height: `${from.height}px`,
  });
  document.body.appendChild(ghost);

  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  const anim = ghost.animate([
    { transform: 'translate(0, 0) scale(1)', opacity: 1 },
    { transform: `translate(${dx}px, ${dy}px) scale(.2)`, opacity: 0 },
  ], {
    duration,
    easing: 'cubic-bezier(.4, 0, .2, 1)',
    fill: 'forwards',
  });
  anim.finished.catch(() => {}).finally(() => ghost.remove());
  return ghost;
}

function clearToastFlight() {
  clearTimeout(toastFlight);
  toastFlight = null;
  $$('.toast-ghost').forEach((g) => {
    g.getAnimations().forEach((a) => a.cancel());
    g.remove();
  });
}

function flyToastToLog(t: HTMLElement) {
  toastFlight = null;
  const dock = $('#bottomdock');
  if (!t.isConnected || !dock || !dock.classList.contains('collapsed')
    || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const target = $('#dock-toggle') || $('#statusbar');
  if (!target || !flyClone(t, target, 'toast-ghost', TOAST_FLIGHT_MS)) return;
  t.style.visibility = 'hidden';
  t.classList.remove('show');
}

export function toast(msg: string, logEntry?: HTMLElement) {
  const t = $('#toast');
  const dialog = $$('dialog[open]').at(-1);
  const host = dialog || document.body;
  if (t.parentElement !== host) host.appendChild(t);
  clearToastFlight();
  t.textContent = msg;
  t.style.visibility = '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), msg.length <= 60 ? 2400 : 3200);
  t.classList.add('show');
  const dock = $('#bottomdock');
  if (!dialog && dock?.classList.contains('collapsed') && logEntry?.textContent.endsWith(`] ${msg}`)) {
    toastFlight = setTimeout(() => {
      if (logEntry.isConnected) flyToastToLog(t);
    }, TOAST_FLIGHT_DELAY);
  }
}
export function handleAction(name: string, fn: () => Promise<unknown>) {
  return () => {
    const library = libraryView();
    return Promise.resolve().then(fn).catch((e) => {
      const message = e?.message || String(e);
      setBar(0, 0);
      const feedback = `${name} failed: ${message}`;
      status(`${name} failed.`, library);
      toast(feedback, log(feedback, library));
    });
  };
}
export function confirmDlg(title: string, body: string, opts: { cancelPrimary?: boolean; cancelText?: string; confirmText?: string; danger?: boolean; small?: boolean } = {}) {
  return new Promise<boolean>((resolve) => {
    const previousFocus = document.activeElement as HTMLElement;
    const ov = document.createElement('div');
    ov.id = 'confirm-overlay';
    const cancelButton = `<button class="btn${opts.cancelPrimary ? ' primary' : ''} sm" data-v="0">${esc(opts.cancelText || 'Cancel')}</button>`;
    const confirmButton = `<button class="btn${opts.cancelPrimary ? '' : ' primary'} sm" data-v="1">${esc(opts.confirmText || 'Continue')}</button>`;
    ov.innerHTML = `<div id="confirm-box" role="alertdialog">
      <h3>${esc(title)}</h3><p class="muted${opts.danger ? ' danger-text' : ''}${opts.small ? ' small' : ''}">${esc(body)}</p>
      <div class="confirm-btns">${opts.cancelPrimary ? confirmButton + cancelButton : cancelButton + confirmButton}</div></div>`;
    document.body.appendChild(ov);
    const close = (value: boolean) => {
      ov.remove();
      document.removeEventListener('keydown', keydown, true);
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      resolve(value);
    };
    const keydown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); close(false); return; }
      if (e.key !== 'Tab') return;
      const focusable = $$('button:not(:disabled)', ov);
      if (!focusable.length) return;
      const at = focusable.findIndex(element => element === document.activeElement);
      if (e.shiftKey && at <= 0) { e.preventDefault(); focusable.at(-1).focus(); }
      else if (!e.shiftKey && at === focusable.length - 1) { e.preventDefault(); focusable[0].focus(); }
    };
    ov.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest('button');
      if (!b && e.target !== ov) return;
      const v = b ? b.dataset.v === '1' : false;
      close(v);
    });
    document.addEventListener('keydown', keydown, true);
    $(`button[data-v="${opts.cancelPrimary ? '0' : '1'}"]`, ov).focus({ preventScroll: true });
  });
}
