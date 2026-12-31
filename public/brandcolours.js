// The colours of an install's own brand (Admin settings > Logo and colours): from the one or two colours
// somebody picked, every colour the pages need, in light and in dark. Shared by the server, which puts them
// on each page, and the settings page, which previews them as they are picked.
//
// A picked colour is used exactly as it is wherever it can be read; where it can't (yellow links on white,
// navy buttons on black) only its lightness moves, as far as it has to, so it stays that brand's colour.
// What a colour means in the app never changes with the brand: amber needs you, cyan is being worked on,
// green is done, coral has failed.

const WHITE = '#ffffff';
const BLACK = '#0e0f10';
const TEXT = 4.5; // what small text needs against what is behind it (WCAG AA)
const PART = 3; // a ring, a line or a button's edge
const GREY = 9; // a black, white or grey brand: with no hue to show it, a chosen item has to stand out by strength
const APART = 3; // under this a link can't be told from the words round it by colour

// "#0a5", "0A5BFF", "rgb(10, 91, 255)" -> "#rrggbb"; null when it isn't a colour.
export function readColour(input) {
  const given = String(input ?? '');
  if (given.length > 40) return null;
  const s = given.trim().toLowerCase();
  const inside = s.startsWith('rgb(') && s.endsWith(')') ? s.slice(4, -1) : s;
  const parts = inside.split(inside.includes(',') ? ',' : ' ').map((v) => v.trim()).filter(Boolean);
  if (parts.length === 3 && parts.every((v) => /^\d{1,3}$/.test(v) && Number(v) <= 255)) return hexOf(parts.map((v) => Number(v) / 255));
  const h = s.match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/)?.[1];
  if (!h) return null;
  return `#${h.length === 3 ? [...h].map((c) => c + c).join('') : h}`;
}

const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const hexOf = (rgb) => `#${rgb.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}`;
const linear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const curved = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

const luminance = (hex) => {
  const [r, g, b] = rgbOf(hex).map(linear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// OKLCH (lightness, strength, hue): moving the lightness alone keeps a colour looking like itself.
function toLch(hex) {
  const [r, g, b] = rgbOf(hex).map(linear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, c: Math.hypot(A, B), h: Math.atan2(B, A) };
}
function fromLch({ l, c, h }) {
  const at = (k) => {
    const A = c * k * Math.cos(h);
    const B = c * k * Math.sin(h);
    const L = (l + 0.3963377774 * A + 0.2158037573 * B) ** 3;
    const M = (l - 0.1055613458 * A - 0.0638541728 * B) ** 3;
    const S = (l - 0.0894841775 * A - 1.291485548 * B) ** 3;
    return [4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S, -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S, -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S];
  };
  // A strength the screen can't show at this lightness is eased off until it can.
  let k = 1;
  while (k > 0 && at(k).some((v) => v < -0.0005 || v > 1.0005)) k -= 0.04;
  return hexOf(at(Math.max(0, k)).map((v) => curved(Math.min(1, Math.max(0, v)))));
}
const shade = (hex, l, most = Infinity) => {
  const o = toLch(hex);
  return fromLch({ l, c: Math.min(o.c, most), h: o.h });
};

// The colour itself when it reads on everything it will sit on, else moved lighter or darker until it does.
function readableOn(hex, behind, need, up) {
  const ok = (c) => behind.every((b) => contrast(c, b) >= need);
  if (ok(hex)) return hex;
  const { l } = toLch(hex);
  for (let i = 1; i <= 100; i += 1) {
    const next = up ? l + i * 0.01 : l - i * 0.01;
    if (next < 0 || next > 1) break;
    const c = shade(hex, next);
    if (ok(c)) return c;
  }
  return up ? WHITE : BLACK;
}

// A filled button and the words on it: white or near-black, whichever reads. The colour moves only to be seen
// against the page (white on white, black on black), or by a hair where neither would quite read on it.
function filled(hex, page, up) {
  let fill = readableOn(hex, [page], up ? PART : 1.3, up);
  let on = contrast(fill, WHITE) >= TEXT ? WHITE : BLACK;
  if (contrast(fill, on) < TEXT) {
    on = up ? BLACK : WHITE;
    fill = readableOn(fill, [on], TEXT, up);
  }
  // Under the pointer: a step darker with white words (lighter when it is near black), a step lighter with dark ones.
  const { l } = toLch(fill);
  const hover = on === WHITE ? shade(fill, l < 0.2 ? l + 0.12 : l - 0.06) : l > 0.93 ? shade(fill, l - 0.05) : shade(fill, Math.min(0.97, l + 0.05));
  return { fill, on, hover: contrast(hover, on) >= TEXT ? hover : fill };
}

// What coloured words can sit on besides the brand's own tints: app.css's surfaces and its amber, cyan,
// green, coral and slate tints. test/branding.test.js fails when a new one there is harder to read on.
export const BEHIND = {
  light: ['#ffffff', '#eef0f3', '#fff4d6', '#e2f6fa', '#ffece7', '#eaf0ff'],
  dark: ['#161718', '#202123', '#2a2412', '#10303a', '#1f2610', '#2e1713', '#22252a', '#17203a'],
};

const INK = { light: '#15171a', dark: '#f2f2f2' }; // app.css --ink

function theme(main, second, up) {
  const page = up ? '#161718' : WHITE;
  const out = {};
  const mark = second || main;
  const words = (hex) => (toLch(hex).c < 0.03 ? GREY : TEXT);
  const behind = [...(up ? BEHIND.dark : BEHIND.light)];
  if (mark) {
    out['--select'] = up ? shade(mark, 0.27, 0.05) : shade(mark, 0.955, 0.03);
    out['--select-line'] = up ? shade(mark, 0.42, 0.07) : shade(mark, 0.87, 0.07);
    out['--owner-bg'] = up ? shade(mark, 0.32, 0.06) : shade(mark, 0.945, 0.035);
    behind.push(out['--select'], out['--owner-bg']);
    out['--owner-ink'] = up ? shade(mark, 0.97, 0.012) : shade(mark, 0.26, 0.04);
    out['--owner-who'] = readableOn(mark, behind, words(mark), up);
    out['--accent'] = readableOn(mark, behind, PART, up);
    out['--accent-ink'] = out['--owner-who'];
    out['--accent-bg'] = out['--select'];
    out['--accent-line'] = out['--select-line'];
  }
  if (main) {
    const b = filled(main, page, up);
    out['--primary'] = b.fill;
    out['--primary-hover'] = b.hover;
    out['--on-primary'] = b.on;
    out['--on-primary-wash'] = b.on === WHITE ? 'rgba(0, 0, 0, 0.16)' : 'rgba(255, 255, 255, 0.24)';
    out['--primary-ink'] = readableOn(main, behind, words(main), up);
    out['--link'] = out['--primary-ink'];
    out['--link-line'] = contrast(out['--link'], INK[up ? 'dark' : 'light']) < APART ? 'underline' : 'none';
    out['--knob'] = contrast(out['--primary-ink'], WHITE) >= 2 ? WHITE : BLACK; // a switch's knob, on --primary-ink
    out['--tab-accent'] = readableOn(main, [WHITE], TEXT, false);
  }
  if (mark) out['--bars'] = `linear-gradient(to right, ${[main || second, mark].map((c, i) => `${readableOn(c, [page], up ? 2 : 1.3, up)} ${i ? '50%' : '0 50%'}`).join(', ')})`;
  return out;
}

// { light, dark }: the values of app.css's colour names under this brand; {} for a theme with nothing picked.
export const brandTones = ({ main = null, second = null } = {}) => ({ light: theme(main, second, false), dark: theme(main, second, true) });

// As a stylesheet, for after app.css: the same three places app.css sets its own.
export function brandCss(colours) {
  const { light, dark } = brandTones(colours);
  const list = (o) => Object.entries(o).map(([k, v]) => `${k}:${v}`).join(';');
  if (!Object.keys(light).length) return '';
  return `:root{${list(light)}}:root[data-theme='dark']{${list(dark)}}@media (prefers-color-scheme:dark){:root:not([data-theme='light']){${list(dark)}}}`;
}
