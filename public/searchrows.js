// Search results as rows: one renderer for the search box that opens from anywhere and
// the Find page, used by the server and the browser alike, so both always look the same.
// A result: { kind, title, hl: [[start, end]...], url, ref?, status?, label?, brand?, at?, run?,
// where?, line? } (line marks matches between \u0001 and \u0002). icons: workspace key -> its icon.
import { stamp } from './when.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
export const KIND_ICONS = {
  project: svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>'),
  overview: svg('<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>'),
  process: svg('<rect x="3.5" y="3.5" width="7" height="5" rx="1.5"/><rect x="13.5" y="15.5" width="7" height="5" rx="1.5"/><path d="M7 8.5V12a2.5 2.5 0 0 0 2.5 2.5H17v1"/><path d="M10.5 6h6A2.5 2.5 0 0 1 19 8.5V11"/>'),
  routine: svg('<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16m0 4v-4h-4"/>'),
  tag: svg('<path d="M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.3 8.3a1 1 0 0 1 0 1.4l-7.3 7.3a1 1 0 0 1-1.4 0z"/><circle cx="8" cy="8" r="1.3"/>'),
  page: svg('<path d="M5 12h13m-5-5 5 5-5 5"/>'),
  task: svg('<circle cx="12" cy="12" r="8.5"/>'),
  ask: svg('<path d="M5 18.5V6.5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8.5z"/>'),
  search: svg('<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>'),
  inbox: svg('<path d="M3 13h5l1.5 3h5L16 13h5M5.5 5h13L21 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5z"/>'),
  usage: svg('<path d="M4 20V10m5.5 10V4M15 20v-7m5.5 7V8"/>'),
  settings: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  alert: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5m0 3.2v.3"/>'),
};
// The page each Go to row opens, by its address: its own icon from the sidebar.
const PAGE_ICONS = { '/': 'inbox', '/overview': 'overview', '/projects': 'project', '/routines': 'routine', '/processes': 'process', '/usage': 'usage', '/runs': 'usage', '/settings': 'settings', '/errors': 'alert' };
const KIND_LABEL = { project: 'Project', process: 'Process', routine: 'Routine', workspace: 'Workspace', tag: 'Filter', page: 'Go to', ask: 'Ask' };

// When a task last changed, short enough for the row: "11:42", "Yesterday", "28 Oct".
const shortStamp = (at, nowMs) => stamp(at, { nowMs }).replace(/^Yesterday .*/, 'Yesterday');

// The title with what matched marked.
export function markTitle(title, hl = []) {
  const t = String(title ?? '');
  // Matches next to each other ("Sample Co") are one mark, not two with a gap.
  const spans = [];
  for (const [a, b] of [...hl].sort((x, y) => x[0] - y[0])) {
    const last = spans.at(-1);
    if (last && a >= last[1] && /^\s{1,2}$/.test(t.slice(last[1], a))) last[1] = b;
    else spans.push([a, b]);
  }
  let out = '';
  let pos = 0;
  for (const [a, b] of spans) {
    if (a < pos || b <= a || b > t.length) continue;
    out += `${esc(t.slice(pos, a))}<mark>${esc(t.slice(a, b))}</mark>`;
    pos = b;
  }
  return out + esc(t.slice(pos));
}

// A line of text with its matches (between \u0001 and \u0002) marked.
// Matches with only a space between them ("Harbour Coffee") are one mark.
export const markLine = (line) => esc(String(line ?? '').replaceAll('\u0002 \u0001', ' ')).replaceAll('\u0001', '<mark>').replaceAll('\u0002', '</mark>');

export function resultRow(r, i, { icons = {}, nowMs = Date.now(), when = true, kind = true, idp = 'sr' } = {}) {
  const ic = r.kind === 'workspace' || r.kind === 'task' ? icons[r.brand] || KIND_ICONS.task : r.kind === 'page' ? KIND_ICONS[PAGE_ICONS[r.url]] || KIND_ICONS.page : KIND_ICONS[r.kind] || KIND_ICONS.page;
  const side = r.kind === 'task'
    ? `${when && r.at ? `<span class="sr-when">${esc(shortStamp(r.at, nowMs))}</span>` : ''}<span class="pill s-${esc(r.status)}"><i></i>${esc(r.run ? 'Routine run' : r.label || r.status)}</span>`
    : kind ? `${r.kind === 'ask' && when && r.at ? `<span class="sr-when">${esc(shortStamp(r.at, nowMs))}</span>` : ''}<span class="sr-kind">${esc(KIND_LABEL[r.kind] || '')}</span>` : '';
  const line = r.line ? `<span class="sr-line">${r.where ? `<span class="sr-where">${esc(r.where)}</span>` : ''}${markLine(r.line)}</span>` : '';
  return `<a class="sr k-${esc(r.kind)}" href="${esc(r.url)}"${r.ref ? ` data-task="${esc(r.ref)}"` : ''} role="option" id="${idp}-${i}" aria-selected="false" tabindex="-1">`
    + `<span class="sr-ic${r.kind === 'task' || r.kind === 'workspace' ? '' : ' plain'}">${ic}</span>`
    + `<span class="sr-main"><span class="sr-title">${markTitle(r.title, r.hl)}</span>${line}</span>`
    + `<span class="sr-side">${side}</span></a>`;
}

// A whole answer from /api/search as rows. The empty box: recently opened tasks and places to go.
export function resultsHtml(d, { q = '', all = false, nowMs = Date.now(), idp = 'sr' } = {}) {
  const icons = d.icons || {};
  let i = 0;
  const rows = (items, o = {}) => items.map((r) => resultRow(r, i++, { icons, nowMs, idp, ...o })).join('');
  // The empty box: tasks opened lately (in the order they were opened, so no times) and places to go.
  if (d.empty) {
    return `${d.results.length ? `<p class="sr-head">Recent</p>${rows(d.results, { when: false })}` : ''}${d.pages?.length ? `<p class="sr-head">Go to</p>${rows(d.pages, { kind: false })}` : ''}`;
  }
  if (!d.results.length) return `<p class="sr-none">Nothing matches “${esc(q)}”.</p>`;
  const list = rows(d.results);
  const more = d.more && !all
    ? `<a class="sr k-more" href="/search?q=${encodeURIComponent(q)}" role="option" id="${idp}-${i++}" aria-selected="false" tabindex="-1"><span class="sr-ic plain">${KIND_ICONS.search}</span><span class="sr-main"><span class="sr-title">Show all results for “${esc(q)}”</span></span></a>`
    : '';
  return list + more;
}
