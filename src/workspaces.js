// Workspace looks: each workspace (a brands row) shows as a small tile with its own icon
// on its own colour, so the list is one consistent set yet each is easy to tell apart.
// The icon and colour live on the brands row (icon, colour; set with tag_set). A workspace with
// none set shows its key letters on a colour worked out from its key.
// Icons are line icons from Lucide (ISC licence), one stroke weight, drawn white on the colour.

export const WORKSPACE_ICONS = {
  utensils: '<path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"/>',
  presentation: '<path d="M2 3h20"/><path d="M21 3v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V3"/><path d="m7 21 5-5 5 5"/>',
  rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
  paw: '<circle cx="11" cy="4" r="2"/><circle cx="18" cy="8" r="2"/><circle cx="20" cy="16" r="2"/><path d="M9 10a5 5 0 0 1 5 5v3.5a3.5 3.5 0 0 1-6.84 1.045Q6.52 17.48 4.46 16.84A3.5 3.5 0 0 1 5.5 10Z"/>',
  flag: '<path d="M7 22V2l10 5-10 5"/>',
  'clipboard-check': '<rect width="8" height="4" x="8" y="2" rx="1" ry="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="m9 14 2 2 4-4"/>',
  tent: '<path d="M3.5 21 14 3"/><path d="M20.5 21 10 3"/><path d="M15.5 21 12 15l-3.5 6"/><path d="M2 21h20"/>',
  book: '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
  user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
  cpu: '<rect width="16" height="16" x="4" y="4" rx="2"/><rect width="6" height="6" x="9" y="9" rx="1"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>',
  bag: '<path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/>',
  globe: '<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
  briefcase: '<path d="M16 20V4a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/><rect width="20" height="14" x="2" y="6" rx="2"/>',
  phone: '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
  car: '<path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/>',
  bone: '<path d="M17 10c.7-.7 1.69 0 2.5 0a2.5 2.5 0 1 0 0-5 .5.5 0 0 1-.5-.5 2.5 2.5 0 1 0-5 0c0 .81.7 1.8 0 2.5l-7 7c-.7.7-1.69 0-2.5 0a2.5 2.5 0 0 0 0 5c.28 0 .5.22.5.5a2.5 2.5 0 1 0 5 0c0-.81-.7-1.8 0-2.5Z"/>',
  heart: '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>',
};

// The colours a workspace can take: each strong enough for white on top in light and dark themes.
export const WORKSPACE_COLOURS = {
  green: '#15803d', pink: '#db2777', blue: '#2563eb', gold: '#a16207', teal: '#0f766e', purple: '#9333ea',
  orange: '#ea580c', indigo: '#4f46e5', red: '#dc2626', slate: '#64748b', cyan: '#0e7490', lime: '#4d7c0f',
};

// Own entries only: a plain-object lookup also answers to built-in names such as "constructor" or
// "__proto__".
const own = (list, k) => (typeof k === 'string' && Object.hasOwn(list, k) ? list[k] : undefined);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const colourOf = (c) => own(WORKSPACE_COLOURS, c) || (/^#[0-9a-f]{6}$/i.test(c || '') ? c : '');
const keyColour = (key) => {
  const list = Object.values(WORKSPACE_COLOURS);
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return list[h % list.length];
};

// Check an icon / colour given to tag_set; returns the value to store.
export function checkIcon(icon) {
  const v = String(icon ?? '').trim().toLowerCase();
  if (v && !own(WORKSPACE_ICONS, v)) throw new Error(`Unknown icon "${icon}": use one of ${Object.keys(WORKSPACE_ICONS).join(', ')} ("" clears). Nothing was saved.`);
  return v;
}
export function checkColour(colour) {
  const v = String(colour ?? '').trim().toLowerCase();
  if (v && !colourOf(v)) throw new Error(`Unknown colour "${colour}": use one of ${Object.keys(WORKSPACE_COLOURS).join(', ')} or a hex like #2563eb ("" clears). Nothing was saved.`);
  return v;
}

// The looks of every workspace, by key, read once per request (ten rows).
let looks = new Map();
export function refreshLooks(db) {
  looks = new Map(db.prepare('SELECT key, name, icon, colour FROM brands').all().map((b) => [b.key, b]));
}

// A workspace's colour, by key: its own, or the one its key always falls back to.
export function workspaceColour(key) {
  const k = String(key ?? '');
  const b = looks.get(k) || (k === 'GROUP' ? { colour: 'indigo' } : null);
  return colourOf(b?.colour) || keyColour(k);
}

// The tile for a workspace, by key (or name for a row with no key).
export function workspaceIcon(key, { size = '' } = {}) {
  const k = String(key ?? '');
  // The Group is above every workspace: a globe on indigo.
  const b = looks.get(k) || (k === 'GROUP' ? { icon: 'globe', colour: 'indigo' } : null);
  const colour = colourOf(b?.colour) || keyColour(k);
  const icon = own(WORKSPACE_ICONS, b?.icon);
  const cls = `ws-icon${size ? ` ws-${size}` : ''}${icon ? '' : ' ws-letters'}`;
  const inner = icon
    ? `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>`
    : esc(k.slice(0, 3));
  return `<span class="${cls}" style="--ws:${colour}" aria-hidden="true">${inner}</span>`;
}
