// A year typed as 26 in the browser's own date boxes is the year 0026 to the browser. When the box is
// left, or Enter pressed in it, it becomes 2026: every date asked for in the app is one still to come.
// One pair of listeners covers every date box, on whatever part of a page it turns up in.
export const wholeYear = (v) => String(v || '').replace(/^00(?=[1-9]\d-\d\d-\d\d(T|$))/, '20');

export function initYears(root = document) {
  const put = (e) => {
    const box = e.target;
    if (box?.tagName !== 'INPUT' || !['date', 'datetime-local'].includes(box.type)) return;
    const v = wholeYear(box.value);
    if (v === box.value) return;
    box.value = v;
    box.dispatchEvent(new Event('input', { bubbles: true }));
  };
  // While the event is on its way down, so whatever reads the box on the same press finds the whole year.
  root.addEventListener('focusout', put, true);
  root.addEventListener('keydown', (e) => e.key === 'Enter' && put(e), true);
}
