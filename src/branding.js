// The install's own logo and brand colours (Admin settings > Logo and colours). Both live in the database
// (meta 'brand' and 'brand_logo'), so a backup carries them; with neither set every page is as it always was.
// The colours the pages use are worked out in public/brandcolours.js, which the settings page's preview shares.
import crypto from 'node:crypto';
import { brandCss, brandTones, contrast, readColour } from '../public/brandcolours.js';

// The most a logo file may be, the kinds taken, and the size it is kept at (twice the largest it is shown).
export const LOGO_MAX = 5 * 1024 * 1024;
export const LOGO_ACCEPT = '.svg,.png,.jpg,.jpeg,.webp';
const KINDS = new Set(['svg', 'png', 'jpeg', 'webp']);
const KEPT = { width: 720, height: 288 };
const PIXELS = 40_000_000;
const SMALLEST = 24;

// Read and written here, not through db.js: db.js loads the connections, which load the emails, which need this.
const getMeta = (db, key) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
const setMeta = (db, key, value) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));

// What is set now: { main, second, logo: { id, width, height, light, dark } }, each null when not set.
// light and dark: the colour a logo stands on in that theme when it can't be made out on the page itself.
const NONE = Object.freeze({ main: null, second: null, logo: null });
let brand = NONE;
let picture = null; // the logo's PNG, kept in memory: every page and email asks for it
export const appBrand = () => brand;

const bad = (m) => Object.assign(new Error(m), { status: 400 });
const read = (db) => {
  try {
    return { ...NONE, ...JSON.parse(getMeta(db, 'brand') || '{}') };
  } catch {
    return NONE;
  }
};
const keep = (db, next) => {
  setMeta(db, 'brand', JSON.stringify(next));
  brand = next;
  return next;
};
export function loadBrand(db) {
  brand = read(db);
  picture = brand.logo ? Buffer.from(getMeta(db, 'brand_logo') || '', 'base64') : null;
  if (!picture?.length) brand = { ...brand, logo: (picture = null) };
  return brand;
}

// Blank gives that colour back to TechTeamUp's own.
export function saveColours(db, { main = '', second = '' } = {}) {
  const pick = (v, name) => {
    if (!String(v ?? '').trim()) return null;
    const c = readColour(v);
    if (!c) throw bad(`${name} isn't a colour we can read. Give its hex code, e.g. #1D4ED8.`);
    return c;
  };
  return keep(db, { ...read(db), main: pick(main, 'The main colour'), second: pick(second, 'The second colour') });
}

// ---- The logo -----------------------------------------------------------------------------------

const hex = (r, g, b) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
// Where a logo sits: the sidebar in light and in dark (app.css --side).
const PAGE = { light: '#fbfbfc', dark: '#121314' };
const FAINT = 1.35; // under this a part of a logo can't be told from what is behind it

// How much of a see-through logo would be lost on a colour: the parts too close to it that also touch its
// outside. White lettering inside a dark badge touches only the badge, so it isn't lost on white.
function lostOn({ data, width, height }, behind) {
  const n = width * height;
  const seen = new Map();
  const faint = (i) => {
    const k = (data[i * 4] << 16) | (data[i * 4 + 1] << 8) | data[i * 4 + 2];
    if (!seen.has(k)) seen.set(k, contrast(hex(data[i * 4], data[i * 4 + 1], data[i * 4 + 2]), behind) < FAINT);
    return seen.get(k);
  };
  const clear = (i) => data[i * 4 + 3] < 128;
  const been = new Uint8Array(n);
  const queue = [];
  const take = (i) => {
    if (!been[i] && (clear(i) || faint(i))) {
      been[i] = 1;
      queue.push(i);
    }
  };
  let drawn = 0;
  for (let i = 0; i < n; i += 1) {
    if (clear(i)) take(i);
    else drawn += 1;
    const x = i % width;
    if (x === 0 || x === width - 1 || i < width || i >= n - width) take(i);
  }
  let lost = 0;
  while (queue.length) {
    const i = queue.pop();
    if (!clear(i)) lost += 1;
    const x = i % width;
    if (x > 0) take(i - 1);
    if (x < width - 1) take(i + 1);
    if (i >= width) take(i - width);
    if (i < n - width) take(i + width);
  }
  return drawn ? lost / drawn : 0;
}

// The colour it needs behind it in one theme, or null when it reads on the page.
function backing(px, page) {
  if (lostOn(px, page) <= 0.03) return null;
  const tries = ['#ffffff', '#16181b', '#7b8088'].filter((c) => contrast(c, page) > 1.1).map((c) => ({ c, lost: lostOn(px, c) }));
  // Plain white or near-black when either does; the grey only for a logo that is part white and part black.
  return (tries.find((t) => t.lost <= 0.03) || tries.sort((a, b) => a.lost - b.lost)[0]).c;
}

// Any picture file -> { png, width, height, light, dark }. An SVG is drawn once here and kept as a picture,
// so nothing in the file ever runs or loads in anybody's browser.
export async function readLogo(sharp, file) {
  const unread = () => bad("That file isn't a picture we can read. Use an SVG, PNG, JPG or WebP.");
  if (!file?.length) throw bad('That file is empty.');
  if (file.length > LOGO_MAX) throw Object.assign(bad('That file is over 5 MB. Use a smaller one.'), { status: 413 });
  const meta = await sharp(file, { limitInputPixels: PIXELS }).metadata().catch(() => null);
  if (!meta || !KINDS.has(meta.format)) throw unread();
  // Small drawings are drawn large enough to be sharp.
  const density = meta.format === 'svg' ? Math.min(2400, Math.max(72, Math.ceil((72 * KEPT.width * 1.5) / Math.max(1, meta.width || 1)))) : undefined;
  const open = () => sharp(file, { limitInputPixels: PIXELS, ...(density ? { density } : {}) }).rotate().toColourspace('srgb').ensureAlpha();
  try {
    let whole = await open().resize({ width: 1440, height: 1440, fit: 'inside', withoutEnlargement: true }).png().toBuffer({ resolveWithObject: true });
    // The empty space round it goes, so it fills the place it is shown in: clear edges, or one flat colour.
    const { data, info } = await sharp(whole.data).raw().toBuffer({ resolveWithObject: true });
    const corner = [0, info.width - 1, (info.height - 1) * info.width, info.width * info.height - 1].map((i) => [...data.subarray(i * 4, i * 4 + 4)]);
    const see = corner.some((c) => c[3] < 128);
    const flat = !see && corner.every((c) => [0, 1, 2].every((k) => Math.abs(c[k] - corner[0][k]) <= 10));
    if (see || flat) {
      const cut = await sharp(whole.data).trim({ background: see ? { r: 0, g: 0, b: 0, alpha: 0 } : { r: corner[0][0], g: corner[0][1], b: corner[0][2] }, threshold: 12 }).png().toBuffer({ resolveWithObject: true }).catch(() => null);
      if (cut) whole = cut;
    }
    const { data: png, info: size } = await sharp(whole.data).resize({ ...KEPT, fit: 'inside', withoutEnlargement: true }).png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true });
    if (Math.max(size.width, size.height) < SMALLEST) throw bad('That picture is too small to show clearly. Use a larger one.');
    const out = { png, width: size.width, height: size.height };
    if (flat) {
      // A logo on its own flat colour keeps it, with room round it, except where the page is that colour too.
      const own = hex(...corner[0].slice(0, 3));
      return { ...out, light: contrast(own, PAGE.light) < 1.08 ? null : own, dark: contrast(own, PAGE.dark) < 1.08 ? null : own };
    }
    if (!see) return { ...out, light: null, dark: null };
    const small = await sharp(png).resize(360, 360, { fit: 'inside', withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
    const px = { data: small.data, width: small.info.width, height: small.info.height };
    return { ...out, light: backing(px, PAGE.light), dark: backing(px, PAGE.dark) };
  } catch (e) {
    throw e.status ? e : unread();
  }
}

export async function saveLogo(db, sharp, file) {
  const { png, ...rest } = await readLogo(sharp, file);
  const id = crypto.createHash('sha256').update(png).digest('hex').slice(0, 16);
  setMeta(db, 'brand_logo', png.toString('base64'));
  picture = png;
  return keep(db, { ...read(db), logo: { id, ...rest } });
}
export function removeLogo(db) {
  setMeta(db, 'brand_logo', '');
  picture = null;
  return keep(db, { ...read(db), logo: null });
}
// Its address carries its fingerprint, so a browser keeps it for good and a new logo shows at once. Open
// without signing in (auth.js): the sign-in page shows it.
export const logoPng = (id) => (brand.logo && brand.logo.id === id ? picture : null);
const logoUrl = (logo) => `/logo/${logo.id}.png`;

// ---- On the pages --------------------------------------------------------------------------------

// The brand's colours, straight after app.css in every page's head; nothing with none set.
export function brandStyle() {
  const { logo } = brand;
  const css = brandCss(brand);
  const on = (v) => `:root{--logo-bg:${v || 'transparent'}}`;
  const tile = logo && (logo.light || logo.dark) ? `${on(logo.light)}:root[data-theme='dark']{--logo-bg:${logo.dark || 'transparent'}}@media (prefers-color-scheme:dark){:root:not([data-theme='light']){--logo-bg:${logo.dark || 'transparent'}}}` : '';
  return css || tile ? `<style>${css}${tile}</style>` : '';
}

// The logo itself, at most `height` tall. A logo that stands on a colour in either theme gets the same room
// round it in both, so nothing moves when the theme changes.
export function brandLogo({ cls = '', alt = '', height = 34 } = {}) {
  const { logo } = brand;
  if (!logo) return '';
  const tiled = logo.light || logo.dark;
  return `<span class="own-logo${tiled ? ' is-tiled' : ''}${logo.width < logo.height * 1.7 ? ' is-square' : logo.width > logo.height * 2.2 ? ' is-wide' : ''}${cls ? ` ${cls}` : ''}" style="--lh:${height}px;--lr:${(logo.width / logo.height).toFixed(3)}"><img src="${logoUrl(logo)}" alt="${alt}" width="${logo.width}" height="${logo.height}"></span>`;
}
export const hasLogo = () => !!brand.logo;

// The app's own emails (mail.js) are always on white: the button and links in the brand's colours, and the
// logo sent inside the email, since many installs can't be reached from outside.
export function mailBrand() {
  const t = brandTones(brand).light;
  return { button: t['--primary'] || '#06748a', onButton: t['--on-primary'] || '#ffffff', link: t['--link'] || '#06748a', logo: brand.logo && { ...brand.logo, png: picture } };
}
