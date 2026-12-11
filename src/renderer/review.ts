import { $, esc } from './dom.ts';
import { S } from './state.ts';
import { toast, handleAction } from './feedback.ts';
import { cardCoverSource } from './steam-library.ts';
import { steamDraftScope } from './steam-drafts.ts';
import { loadLibrary } from './steam-refresh.ts';
import { doAddToSteam } from './steam-apply.ts';
import { canWriteShortcut, canApplyExistingArtwork, pendingArtwork } from './identity.ts';
import type { DesktopRow, GameRow, LibraryView, SteamRow } from './types.ts';
import { desktopMembers, desktopCards, applyDesktopShortcuts } from './windows-library.ts';
import { desktopCardCoverSource } from './windows-view.ts';

export function reviewCandidates(destination: LibraryView) {
  if (destination === 'desktop') {
    const rows = desktopCards().filter(row => desktopMembers(row).some(member => member.draft));
    return rows.filter(row => row.exe);
  }
  const rows = S.rows.filter(row => row.pendingArt || row.pendingDetails);
  return rows.filter(row => canWriteShortcut(row) || canApplyExistingArtwork(row));
}
export function missingShortcuts(destination: LibraryView) {
  if (destination !== 'desktop') return S.rows.filter(row => canWriteShortcut(row)
    && !row.inSteam && !row.pendingArt && !row.pendingDetails);
  return desktopCards().filter(row => row.exe && !desktopMembers(row).some(member => member.draft)
    && desktopMembers(row).some(member => !member.shortcut));
}
export function reviewScope(destination: LibraryView) {
  return destination === 'desktop' ? String(S.cfg.desktop_destination || 'desktop') : steamDraftScope();
}
export function openReview(destination: LibraryView, imports?: SteamRow[]) {
  if (destination === 'wallpaper' || S.applyingSteam || S.loadingLibrary || S.desktop.busy) return;
  const rows = imports ? [] : reviewCandidates(destination);
  const optional = imports || missingShortcuts(destination);
  if (!rows.length && !optional.length) { toast('Save artwork or shortcut changes first.'); return; }
  S.review = { destination, scope: reviewScope(destination), rows: [...rows, ...optional],
    imports, savedCount: rows.length, included: new Set<GameRow>(rows) };
  const panel = $('#page-review');
  panel.showModal();
  renderReview();
}
function renderReview() {
  const review = S.review;
  if (!review) return;
  const desktop = review.destination === 'desktop';
  const destination = desktop ? ({ desktop: 'Desktop', 'start-menu': 'Start menu', both: 'Desktop and Start menu' }[S.cfg.desktop_destination || 'desktop']) : 'Steam';
  $('#review-title').textContent = !review.savedCount
    ? desktop ? 'Create shortcuts' : 'Add to Steam' : 'Review changes';
  const rowChecks = new Map<GameRow, HTMLInputElement>();
  const groupChecks = new Map<HTMLInputElement, GameRow[]>();
  const updateSelection = () => {
    const total = review.rows.length;
    $('#review-summary').textContent = `${review.included.size} of ${total} selected for ${destination}`;
    $('#review-apply').disabled = !review.included.size;
    for (const [check, rows] of groupChecks) {
      const selected = rows.filter(row => review.included.has(row)).length;
      check.checked = selected === rows.length;
      check.indeterminate = selected > 0 && !check.checked;
    }
  };
  $('#review-note').hidden = desktop;
  $('#review-apply').textContent = `Apply to ${destination}`;
  $('#review-status').textContent = '';
  const host = $('#review-list');
  host.replaceChildren();
  for (const [index, row] of review.rows.entries()) {
    if (index === 0 || index === review.savedCount) {
      const heading = document.createElement('h2');
      heading.className = 'review-section-title';
      heading.textContent = index < review.savedCount ? 'Saved changes'
        : desktop ? 'Create missing shortcuts' : 'Add missing shortcuts';
      const rows = index < review.savedCount ? review.rows.slice(0, review.savedCount) : review.rows.slice(index);
      const sectionHead = document.createElement('div');
      sectionHead.className = 'review-section-head';
      sectionHead.append(heading);
      if (rows.length > 1) {
        const label = document.createElement('label');
        const check = document.createElement('input');
        check.type = 'checkbox';
        check.setAttribute('aria-label', `Select all for ${heading.textContent.toLowerCase()}`);
        check.onchange = () => {
          for (const member of rows) {
            if (check.checked) review.included.add(member); else review.included.delete(member);
            rowChecks.get(member).checked = check.checked;
          }
          updateSelection();
        };
        label.append(check, 'Select all');
        sectionHead.append(label);
        groupChecks.set(check, rows);
      }
      host.append(sectionHead);
    }
    const label = document.createElement('label');
    label.className = 'review-row';
    const action = row.source === 'desktop' ? (desktopMembers(row).every(member => member.shortcut) ? 'Update shortcut' : 'Create missing shortcuts')
      : canApplyExistingArtwork(row) ? 'Update artwork' : row.inSteam ? 'Update Steam shortcut' : 'Add to Steam';
    const art = Object.keys(pendingArtwork(row.art));
    if (row.source !== 'desktop' && row.logoPosition !== undefined) art.push('logo position');
    const artwork = art.map(kind => ({ grid: 'cover', wide: 'wide cover', hero: 'background' }[kind] || kind)).join(', ');
    label.innerHTML = `<input type="checkbox" ${review.included.has(row) ? 'checked' : ''}><img class="review-cover" alt="" hidden><strong>${esc(row.display)}</strong><span>${action}${artwork ? `<small>${esc(artwork)}</small>` : ''}</span>`;
    const check = label.querySelector('input');
    rowChecks.set(row, check);
    check.onchange = () => {
      if (check.checked) review.included.add(row); else review.included.delete(row);
      updateSelection();
    };
    host.appendChild(label);
    const image = label.querySelector('img');
    (row.source === 'desktop' ? desktopCardCoverSource(row) : cardCoverSource(row)).then(src => {
      if (!src || !image.isConnected) return;
      image.onerror = () => { image.hidden = true; };
      image.src = typeof src === 'string' ? src : src.src; image.hidden = false;
    }).catch(() => {});
  }
  updateSelection();
}
export function closeReview(remember = true) {
  if (!S.review) return;
  S.reviewReturn = remember && !S.review.imports ? S.review.destination : null;
  S.review = null;
  const feedback = $('#toast');
  if ($('#page-review').contains(feedback)) document.body.append(feedback);
  $('#page-review').close();
}

export function wireReview() {
  $('#review-back').onclick = () => closeReview();
  $('#page-review').addEventListener('cancel', event => {
    event.preventDefault();
    if (!$('#page-review').inert) closeReview();
  });
  $('#review-apply').onclick = handleAction('Apply reviewed changes', async () => {
    const review = S.review;
    if (!review || !review.included.size || S.applyingSteam || S.desktop.busy) return;
    const live: GameRow[] = review.imports || (review.destination === 'desktop' ? desktopCards() : S.rows);
    if (review.scope !== reviewScope(review.destination) || [...review.included].some(row => !live.includes(row))) {
      $('#review-status').textContent = 'The library or destination changed. Go back and review the current games before applying.';
      $('#review-apply').disabled = true;
      return;
    }
    $('#page-review').inert = $('#page-nav').inert = true;
    try {
      if (review.destination === 'desktop') await applyDesktopShortcuts([...review.included].filter((row): row is DesktopRow => row.source === 'desktop'), { reviewed: true });
      else await doAddToSteam([...review.included].filter((row): row is SteamRow => row.source !== 'desktop'));
      closeReview(false);
      if (review.imports) await loadLibrary(true);
    } finally { $('#page-review').inert = $('#page-nav').inert = false; }
  });
}
