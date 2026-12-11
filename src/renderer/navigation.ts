import { $ } from './dom.ts';
import { S, libraryView } from './state.ts';
import { handleAction } from './feedback.ts';
import { desktopCards } from './windows-library.ts';
import { openArtModal, closeArtModal, closeArtPreview } from './art-dialog.ts';
import { openArtPreview } from './art-preview.ts';
import { reviewScope, openReview, closeReview } from './review.ts';

export function dismissTopPopup() {
  if (S.modal && !$('#art-matches').hidden) {
    $('#art-matches').hidden = true;
    $('#art-search').focus({ preventScroll: true });
    return true;
  }
  const popup = $<HTMLDetailsElement>(S.modal ? '#art-filters[open]' : '#preferences[open]');
  if (!popup) return false;
  popup.open = false;
  $('summary', popup).focus({ preventScroll: true });
  return true;
}

export function moveNavigation(direction: 'back' | 'fwd') {
  if ($('#wallpaper-options').open) {
    if (direction === 'back' && !$('#wallpaper-apply').disabled) $('#wallpaper-options').close();
    return;
  }
  if ($('#confirm-overlay') || $('#page-review').inert) return;
  if (direction === 'back' && dismissTopPopup()) return;
  const dialog = $<HTMLDialogElement>('#exe-picker[open], .library-dialog[open], #steam-setup[open]');
  if (dialog) {
    if (direction === 'back') {
      if (dialog.id === 'steam-setup') $('#close-steam-setup').click();
      else dialog.close();
    }
    return;
  }
  const modal = S.modal;
  if (modal) {
    if (modal.applying) return;
    if (direction === 'back') {
      if (!$('#art-url-entry').hidden) $('#art-url-entry').hidden = true;
      else if (modal.preview) closeArtPreview(true);
      else {
        S.artReturn = { row: modal.row, tab: modal.tab, preview: modal.previewReturn, scope: reviewScope(libraryView()) };
        closeArtModal(false);
      }
    } else if (!modal.preview && modal.previewReturn) {
      const { item, kind, trigger } = modal.previewReturn;
      openArtPreview(item, trigger, kind);
    }
    return;
  }
  if (direction === 'back') {
    if (S.review) closeReview();
    return;
  }
  if (S.review) return;
  const destination = libraryView();
  const saved = S.artReturn;
  if (saved?.scope === reviewScope(destination)
    && (destination === 'desktop' ? desktopCards() : S.rows).some(row => row === saved.row)) {
    handleAction('Reopen artwork picker', async () => {
      await openArtModal(saved.row, saved.tab);
      if (S.modal?.row === saved.row) S.modal.previewReturn = saved.preview;
    })();
  } else if (S.reviewReturn === destination) openReview(destination);
}
