// Status tabs always show whole. The stylesheet makes the tabs a touch smaller as their
// row narrows (container queries); when even that isn't enough (a list dragged narrow, a 320px
// phone, a count that has grown a digit) the row goes onto two rows of three instead of cutting
// off its last tabs. Checked whenever a row's width changes or its tabs are redrawn.
const fit = (row) => {
  delete row.dataset.fit; // measure the one-row layout
  if (row.scrollWidth > row.clientWidth + 1) row.dataset.fit = 'wrap';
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
  // Live refreshes redraw the inbox (new counts, a new row): watch any new row and re-check.
  new MutationObserver((records) => {
    if (records.some((r) => (r.target.nodeType === 1 ? r.target : r.target.parentElement)?.closest('.tabs-fit') || [...r.addedNodes].some((n) => n.nodeType === 1 && (n.matches('.tabs-fit') || n.querySelector('.tabs-fit'))))) {
      watch();
      fitAll();
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
}
