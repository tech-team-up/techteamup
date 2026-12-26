import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The Recommended label sits on a primary button: its words must read easily in the light theme and the dark
// one, at rest and with the pointer on it. Worked out from the colours in app.css.
const css = readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
const rgb = (hex) => (hex.length === 4 ? [...hex.slice(1)].map((c) => c + c) : hex.slice(1).match(/../g)).map((x) => parseInt(x, 16));
const lum = (c) => c.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('the Recommended label reads easily on its button in every theme', () => {
  assert.match(css, /\.btn \.rec \{[^}]*background: var\(--on-primary-wash\)/);
  const themes = [...css.matchAll(/--primary: (#\w+);\s*--primary-hover: (#\w+);\s*--on-primary: (#\w+);\s*--on-primary-wash: rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/g)];
  assert.equal(themes.length, 3, 'light, dark, and dark by the device setting');
  for (const [, rest, hover, ink, r, g, b, a] of themes) {
    for (const under of [rest, hover]) {
      const behind = rgb(under).map((v, i) => v * (1 - a) + [r, g, b][i] * a);
      const got = contrast(rgb(ink), behind);
      assert.ok(got >= 7, `${ink} on ${under}: ${got.toFixed(1)}`);
    }
  }
});
