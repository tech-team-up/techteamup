// A copy box's text (an email to send, a message to paste) can be made taller or shorter by
// dragging the handle under it, with a mouse or a finger. The height chosen is one setting for
// every copy box (the --copy-h property on the page root, kept in localStorage 'copyH' and set
// before first paint by themeBoot), so the next card's email opens at the same height.
// A box never grows past its own text: the height is a most, so a short email still fits.
// Double-click (or double-tap) the handle: show this box's text in full, or, when it already
// shows in full, go back to the standard height. Arrow keys on the focused handle step it.

export const COPY_H_KEY = 'copyH';
export const COPY_H_MIN = 60;
export const COPY_H_MAX = 4000;

const root = () => document.documentElement;
export const clampH = (h) => Math.round(Math.min(COPY_H_MAX, Math.max(COPY_H_MIN, h)));

function setH(h, save) {
  if (h == null) {
    root().style.removeProperty('--copy-h');
    if (save) try { localStorage.removeItem(COPY_H_KEY); } catch { /* private mode */ }
    return;
  }
  const v = clampH(h);
  root().style.setProperty('--copy-h', `${v}px`);
  if (save) try { localStorage.setItem(COPY_H_KEY, String(v)); } catch { /* private mode */ }
}

const textOf = (grip) => grip.closest('.copybox')?.querySelector('.copy-text');
// The box's full height: its text plus padding and border.
const fullH = (pre) => pre.scrollHeight + (pre.offsetHeight - pre.clientHeight);

export function initCopyGrip() {
  if (document.__copyGrip) return;
  document.__copyGrip = true;
  let drag = null;
  let frame = 0;
  let next = 0;
  const apply = () => {
    frame = 0;
    setH(next, false);
  };

  document.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest?.('.copy-grip');
    if (!grip || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const pre = textOf(grip);
    if (!pre) return;
    e.preventDefault(); // no text selection, no scroll while dragging
    try { grip.setPointerCapture(e.pointerId); } catch { /* the pointer is gone */ }
    drag = { id: e.pointerId, grip, pre, y: e.clientY, h: pre.getBoundingClientRect().height, moved: false };
    grip.closest('.copybox').classList.add('resizing');
  });

  document.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dy = e.clientY - drag.y;
    if (Math.abs(dy) > 2) drag.moved = true;
    // Never past the text itself (it would only leave the handle behind the pointer).
    next = Math.min(drag.h + dy, Math.max(fullH(drag.pre), drag.h));
    if (!frame) frame = requestAnimationFrame(apply);
  });

  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.grip.closest('.copybox')?.classList.remove('resizing');
    if (drag.moved) {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      setH(next, true);
    }
    drag = null;
  };
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);

  // Double-click / double-tap: the whole text, or back to standard.
  document.addEventListener('dblclick', (e) => {
    const grip = e.target.closest?.('.copy-grip');
    const pre = grip && textOf(grip);
    if (!pre) return;
    e.preventDefault();
    if (pre.scrollHeight - pre.clientHeight > 2) setH(fullH(pre), true);
    else setH(null, true);
  });

  document.addEventListener('keydown', (e) => {
    const grip = e.target.closest?.('.copy-grip');
    const pre = grip && textOf(grip);
    if (!pre || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const h = pre.getBoundingClientRect().height + (e.key === 'ArrowDown' ? 40 : -40);
    setH(Math.min(h, Math.max(fullH(pre), COPY_H_MIN)), true);
  });
}
