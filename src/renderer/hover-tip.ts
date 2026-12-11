import { $ } from './dom.ts';

export function wireHoverTips() {
  const tip = $('#hover-tip');
  let timer: number;
  const hide = () => {
    clearTimeout(timer);
    if (tip.matches(':popover-open')) tip.hidePopover();
  };
  document.addEventListener('pointerover', event => {
    const target = (event.target as Element).closest<HTMLElement>('[data-tip]');
    if (!target || event.pointerType !== 'mouse' || target.contains(event.relatedTarget as Node)) return;
    hide();
    timer = window.setTimeout(() => {
      if (!target.matches(':hover') || !target.isConnected) return;
      const text = target.dataset.tip || target.getAttribute('aria-label') || target.textContent;
      if (!text || (target.matches('.game-name, .game-subtitle') &&
        target.scrollWidth <= target.clientWidth && target.scrollHeight <= target.clientHeight)) return;
      const rect = target.getBoundingClientRect();
      tip.textContent = text;
      tip.showPopover();
      tip.style.left = Math.max(6, Math.min(rect.left, innerWidth - tip.offsetWidth - 6)) + 'px';
      tip.style.top = (rect.bottom + tip.offsetHeight + 12 < innerHeight ? rect.bottom + 6 : rect.top - tip.offsetHeight - 6) + 'px';
    }, 1000);
  });
  document.addEventListener('pointerout', event => {
    const target = (event.target as Element).closest('[data-tip]');
    if (target && !target.contains(event.relatedTarget as Node)) hide();
  });
  for (const event of ['pointerdown', 'keydown', 'scroll', 'blur']) window.addEventListener(event, hide, true);
}
