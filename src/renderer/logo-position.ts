import { $ } from './dom.ts';
import type { LogoPosition, PickerState } from './types.ts';

const anchors = [
  ['UpperLeft', 0, 0], ['UpperCenter', 0.5, 0],
  ['CenterCenter', 0.5, 0.5],
  ['BottomLeft', 0, 1], ['BottomCenter', 0.5, 1],
] as const;

function position(m: PickerState) {
  const draft = m.logoPosition;
  const saved = draft === null ? null : m.initialLogoPosition;
  const anchor = draft?.pinnedPosition ?? saved?.pinnedPosition;
  const size = (n: number) => Number.isFinite(n) && n > 0 && n <= 100 ? n : 50;
  return {
    pinnedPosition: anchors.find(([name]) => name === anchor)?.[0] ?? 'BottomLeft',
    nWidthPct: size(draft?.nWidthPct ?? saved?.nWidthPct),
    nHeightPct: size(draft?.nHeightPct ?? saved?.nHeightPct),
  };
}

export function renderLogoPosition(m: PickerState) {
  if (m.row.source === 'desktop') return;
  const grid = $('#art-grid');
  const pos = position(m);
  grid.dataset.anchor = pos.pinnedPosition;
  grid.style.setProperty('--logo-width', String(pos.nWidthPct / 100));
  grid.style.setProperty('--logo-height', String(pos.nHeightPct / 100));
}

export function dragLogo(m: PickerState, logo: HTMLButtonElement, ratio: number) {
  const grip = document.createElement('span');
  logo.append(grip);
  logo.style.setProperty('--ratio', String(ratio));
  logo.setAttribute('aria-label', 'Move or resize logo');
  const update = (value: LogoPosition) => {
    m.logoPosition = value;
    renderLogoPosition(m);
  };
  const move = (pinnedPosition: string) => {
    const draft = m.logoPosition === null ? position(m) : m.logoPosition;
    update({ ...draft, pinnedPosition });
  };
  const resize = (start: ReturnType<typeof position>, scale: number) => {
    const size = (n: number) => Math.min(100, Math.max(10, Math.round(n * scale)));
    update({ ...start, nWidthPct: size(start.nWidthPct), nHeightPct: size(start.nHeightPct) });
  };
  logo.ondblclick = () => update(null);
  logo.onkeydown = e => {
    const pos = position(m);
    if (e.key === 'Home') update(null);
    else if (e.key === '+' || e.key === '-') resize(pos, e.key === '+' ? 1.1 : 0.9);
    else if (e.key.startsWith('Arrow') && !e.altKey) {
      const [, x, y] = anchors.find(([name]) => name === pos.pinnedPosition);
      const row = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
      const line = anchors.filter(([, a, b]) => row ? b === y : a === x);
      const step = e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 1;
      const next = line[line.findIndex(([name]) => name === pos.pinnedPosition) + step];
      if (next) move(next[0]);
    } else return;
    e.preventDefault();
  };
  logo.onpointerdown = down => {
    if (!down.isPrimary || down.button !== 0) return;
    const original = m.logoPosition;
    const start = position(m);
    let anchor = anchors.find(([name]) => name === start.pinnedPosition);
    const box = logo.getBoundingClientRect();
    const area = logo.parentElement.getBoundingClientRect();
    const w = Math.max(0, area.width - box.width), h = Math.max(0, area.height - box.height);
    const image = $('img', logo);
    const sizing = down.target === grip;
    logo.setPointerCapture(down.pointerId);
    logo.onpointermove = e => {
      if (e.pointerId !== down.pointerId) return;
      const dx = e.clientX - down.clientX, dy = e.clientY - down.clientY;
      if (sizing) {
        const sx = start.pinnedPosition.endsWith('Center') ? 2 : 1;
        const sy = start.pinnedPosition.startsWith('Bottom') ? -1 : start.pinnedPosition === 'CenterCenter' ? 2 : 1;
        resize(start, 1 + (dx * sx * box.width + dy * sy * box.height) / (box.width ** 2 + box.height ** 2));
        return;
      }
      const left = Math.min(w, Math.max(0, box.left - area.left + dx));
      const top = Math.min(h, Math.max(0, box.top - area.top + dy));
      const distance = ([, x, y]: typeof anchors[number]) => Math.hypot(left - x * w, top - y * h);
      const next = anchors.reduce((a, b) => distance(a) <= distance(b) ? a : b, anchor);
      if (next !== anchor) {
        anchor = next;
        if (anchor[0] === start.pinnedPosition) update(original);
        else move(anchor[0]);
      }
      const [, x, y] = anchor;
      image.style.translate = `${left - x * w}px ${top - y * h}px`;
    };
    logo.onpointercancel = () => update(original);
    logo.onlostpointercapture = () => {
      logo.onpointermove = logo.onpointercancel = logo.onlostpointercapture = null;
      image.style.translate = '';
    };
  };
}
