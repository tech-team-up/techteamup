import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { clampable, clickToggles, keyToggles, syncContext } from '../public/context.js';

// A tiny stand-in for the context box and the elements inside it.
const el = (classes = [], { inside = null } = {}) => {
  const set = new Set(classes);
  const attrs = new Map();
  return {
    classList: { contains: (c) => set.has(c), add: (c) => set.add(c), remove: (c) => set.delete(c) },
    getAttribute: (n) => (attrs.has(n) ? attrs.get(n) : null),
    setAttribute: (n, v) => attrs.set(n, String(v)),
    hasAttribute: (n) => attrs.has(n),
    removeAttribute: (n) => attrs.delete(n),
    matches: (sel) => sel === '[data-ctx-toggle]' && set.has('ctx-toggle'),
    closest: (sel) => (inside && sel.split(', ').includes(inside) ? {} : null),
    nextElementSibling: null,
  };
};
const noSel = { isCollapsed: true, toString: () => '' };
const sel = (text) => ({ isCollapsed: false, toString: () => text });

test('only a long (or open) context opens and shuts from its text; a short one is plain text', () => {
  assert.equal(clampable(el(['context'])), false);
  assert.equal(clampable(el(['context', 'long'])), true);
  assert.equal(clampable(el(['context', 'all'])), true);
  assert.equal(clampable(null), false);
  const text = el();
  assert.equal(clickToggles(text, el(['context']), noSel), false);
  assert.equal(clickToggles(text, el(['context', 'long']), noSel), true);
  assert.equal(clickToggles(text, el(['context', 'all']), noSel), true);
  assert.equal(clickToggles(text, el(['context', 'long']), null), true);
});

test('a click on a link inside the context, or one that ends a text selection, leaves it alone', () => {
  const long = el(['context', 'long']);
  assert.equal(clickToggles(el([], { inside: 'a' }), long, noSel), false);
  assert.equal(clickToggles(el([], { inside: 'button' }), long, noSel), false);
  assert.equal(clickToggles(el(), long, sel('Line one')), false);
  // A collapsed (empty) selection is just the caret from the click: it toggles.
  assert.equal(clickToggles(el(), long, { isCollapsed: false, toString: () => '' }), true);
});

test('Enter and Space on the focused text toggle it; keys on a link inside it are the link\'s', () => {
  const box = el(['context', 'long']);
  assert.equal(keyToggles({ target: box, key: 'Enter' }, box), true);
  assert.equal(keyToggles({ target: box, key: ' ' }, box), true);
  assert.equal(keyToggles({ target: box, key: 'a' }, box), false);
  assert.equal(keyToggles({ target: el(), key: 'Enter' }, box), false);
  const short = el(['context']);
  assert.equal(keyToggles({ target: short, key: 'Enter' }, short), false);
});

test('a long context is focusable with aria-expanded in step with its link; a short one is neither', () => {
  const box = el(['context', 'long']);
  const btn = el(['ctx-toggle']);
  box.nextElementSibling = btn;
  syncContext(box);
  assert.equal(box.getAttribute('tabindex'), '0');
  assert.equal(box.getAttribute('aria-expanded'), 'false');
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
  box.classList.add('all');
  syncContext(box);
  assert.equal(box.getAttribute('aria-expanded'), 'true');
  assert.equal(btn.getAttribute('aria-expanded'), 'true');
  // The text changed to something short while shut: plain text again.
  box.classList.remove('all');
  box.classList.remove('long');
  syncContext(box);
  assert.equal(box.hasAttribute('tabindex'), false);
  assert.equal(box.hasAttribute('aria-expanded'), false);
  assert.equal(btn.getAttribute('aria-expanded'), 'false');
});

test('the page wires the text and the link to one toggle, and only a long context gets the pointer', async () => {
  const js = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../public/app.css', import.meta.url), 'utf8');
  assert.match(js, /import \{ clickToggles, keyToggles, syncContext \} from '\.\/context\.js';/);
  assert.match(js, /if \(ctxBtn\) return toggleContext\(ctxBtn\.previousElementSibling\);/);
  assert.match(js, /clickToggles\(e\.target, ctxBox, getSelection\(\)\)\) return toggleContext\(ctxBox\);/);
  assert.match(js, /keyToggles\(e, box\)/);
  assert.match(js, /syncContext\(el\);/);
  assert.match(css, /\.decide-card \.context\.long, \.decide-card \.context\.all \{ cursor: pointer; \}/);
  assert.doesNotMatch(css, /\.decide-card \.context \{[^}]*cursor/);
});
