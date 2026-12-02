// Pictures from other websites that don't load. A picture named by its web address in a
// message, question or result shows as a tile; when the other site doesn't give it (moved, gone,
// refused, or the address was never a whole one), the tile becomes the plain link chip any other
// outside link shows as, never a broken-picture mark with its file name over a black square.

// The chip, as views.js linkChip draws an outside link with no icon of its own.
function linkChipFor(tile) {
  const a = document.createElement('a');
  const url = tile.getAttribute('href') || tile.dataset.src || '';
  const name = tile.dataset.name || url;
  a.className = 'fchip k-imglink';
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener';
  a.title = url;
  const t = document.createElement('span');
  t.className = 'fchip-t';
  t.textContent = 'Link';
  const n = document.createElement('span');
  n.className = 'fchip-n';
  n.textContent = name;
  a.append(t, n);
  return a;
}

// The tile an outside picture sits in (views.js fileTile, kind imglink), or null.
const outsideTile = (img) => (img?.tagName === 'IMG' ? img.closest('a.ftile[data-src]') : null);

// In a picture grid the link goes in a row of links under the grid, never into a picture's square
// cell (a chip stretched to a 200px square, mostly empty, looked like a picture that failed).
export function showAsLink(img) {
  const tile = outsideTile(img);
  if (!tile || !tile.isConnected) return false;
  const chip = linkChipFor(tile);
  const grid = tile.closest('.fgrid');
  if (!grid) {
    tile.replaceWith(chip);
    return true;
  }
  let row = grid.nextElementSibling;
  if (!row?.classList.contains('flinks')) {
    row = document.createElement('div');
    row.className = 'drow flinks';
    grid.after(row);
  }
  row.append(chip);
  tile.remove();
  if (!grid.children.length) grid.remove();
  else if (grid.children.length === 1) grid.classList.add('one');
  return true;
}

// Outside pictures already known not to have loaded (the error came before this script ran).
export function sweepOutsidePictures(root = document) {
  for (const img of root.querySelectorAll('a.ftile[data-src] img')) if (img.complete && img.naturalWidth === 0 && img.getAttribute('src')) showAsLink(img);
}

export function installOutsidePictures(root = document) {
  root.addEventListener('error', (e) => showAsLink(e.target), true);
  sweepOutsidePictures(root);
  new MutationObserver(() => sweepOutsidePictures(root)).observe(root.body || root, { childList: true, subtree: true });
}
