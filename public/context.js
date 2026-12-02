// A decision context on the task page: a long one shows its first lines, and opens or shuts
// from the Show all / Show less link under it or from the text itself (click, tap, Enter or Space).
// A short one shows in full and is plain text: not clickable, not focusable.

// Opens and shuts: long when shut, or already open.
export const clampable = (box) => !!box && (box.classList.contains('long') || box.classList.contains('all'));

// Anything inside the text with its own job keeps it (a link opens, a button presses).
// A box of text to copy is read and selected, never a toggle.
const OWN = 'a, button, input, select, textarea, summary, label, [contenteditable], .copybox';

// Does this click on the text open or shut it? Not on a link or control inside it, and not
// when it ends a text selection (the owner is copying, not toggling).
export function clickToggles(target, box, selection) {
  if (!clampable(box)) return false;
  if (target?.closest?.(OWN)) return false;
  if (selection && !selection.isCollapsed && String(selection).length) return false;
  return true;
}

// Enter or Space on the text itself (focus on a link inside leaves the key to the link).
export const keyToggles = (e, box) => clampable(box) && e.target === box && (e.key === 'Enter' || e.key === ' ');

// The text is focusable and says whether it is open only while it can open and shut.
export function syncContext(box) {
  const btn = box.nextElementSibling?.matches?.('[data-ctx-toggle]') ? box.nextElementSibling : null;
  const all = box.classList.contains('all');
  if (clampable(box)) {
    if (box.getAttribute('tabindex') !== '0') box.setAttribute('tabindex', '0');
    if (box.getAttribute('aria-expanded') !== String(all)) box.setAttribute('aria-expanded', String(all));
  } else {
    if (box.hasAttribute('tabindex')) box.removeAttribute('tabindex');
    if (box.hasAttribute('aria-expanded')) box.removeAttribute('aria-expanded');
  }
  if (btn && btn.getAttribute('aria-expanded') !== String(all)) btn.setAttribute('aria-expanded', String(all));
}
