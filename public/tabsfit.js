// Status tabs always show whole. The stylesheet makes the tabs a touch smaller as their
// row narrows (container queries); when even that isn't enough (a list dragged narrow, a 320px
// phone, a count that has grown a digit) the row goes onto two rows of three instead of cutting
// off its last tabs. Checked whenever a row's width changes or its tabs are redrawn.
// Admin settings on a phone is one row that scrolls sideways instead, so the chosen tab is brought
// into view, once for each choice: a row someone has scrolled stays where they left it.
const shown = new WeakMap(); // row -> the tab it was last brought to
const reveal = (row) => {
  const tab = row.querySelector('.tab[aria-selected="true"]');
  const to = tab?.getAttribute('href');
  if (!to || shown.get(row) === to || row.scrollWidth <= row.clientWidth + 1) return;
  shown.set(row, to);
  const a = row.getBoundingClientRect();
  const b = tab.getBoundingClientRect();
  row.scrollLeft += b.left + b.width / 2 - (a.left + a.width / 2);
};
// A row that has gone onto two rows stays there while it is the same width with the same number of
// tabs: a count losing a digit or the unread dot going must not flip it back and forth.
const wrapped = new WeakMap(); // row -> the width and number of tabs it wrapped at
const fit = (row) => {
  const at = `${row.clientWidth}/${row.childElementCount}`;
  if (row.dataset.fit !== 'wrap' || wrapped.get(row) !== at) {
    delete row.dataset.fit; // measure the one-row layout
    if (row.scrollWidth > row.clientWidth + 1) {
      row.dataset.fit = 'wrap';
      wrapped.set(row, at);
    }
  }
  reveal(row);
};

let queued = false;
const fitAll = () => {
  if (queued) return;
  queued = true;
  requestAnimationFrame(() => {
    queued = false;
    for (const row of document.querySelectorAll('.tabs-fit > .tabs')) fit(row);
  });
};

export function initTabsFit() {
  const widths = new WeakMap();
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      const w = Math.round(e.contentRect.width);
      if (widths.get(e.target) !== w) {
        widths.set(e.target, w);
        fitAll();
      }
    }
  });
  const watch = () => {
    for (const box of document.querySelectorAll('.tabs-fit')) if (!widths.has(box)) { widths.set(box, -1); ro.observe(box); }
  };
  watch();
  fitAll();
  // Measured again once the app's own font is in: the stand-in font can be wider.
  document.fonts?.ready.then(() => {
    for (const row of document.querySelectorAll('.tabs-fit > .tabs')) wrapped.delete(row);
    fitAll();
  });
  // Live refreshes redraw the inbox (new counts, a new row): watch any new row and re-check.
  new MutationObserver((records) => {
    if (records.some((r) => (r.target.nodeType === 1 ? r.target : r.target.parentElement)?.closest('.tabs-fit') || [...r.addedNodes].some((n) => n.nodeType === 1 && (n.matches('.tabs-fit') || n.querySelector('.tabs-fit'))))) {
      watch();
      fitAll();
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
}
