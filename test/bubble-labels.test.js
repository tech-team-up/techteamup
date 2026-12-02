// A chat bubble's label (Sent, Queued, Sent now, Editing, Note from, Your request, Relayed from)
// sits on its own line above the words. The Processes step chip once shared the bare
// .who class, and its later inline-flex rule pulled every label onto the first line of the message
// ("SentThe supplier previously asked..."). No rule may style .who or .sendstate as inline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('bubble labels are never made inline by another rule', () => {
  const css = read('../public/app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const bad = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const inline = /(^|;)\s*display\s*:\s*inline/.test(m[2]);
    if (inline && m[1].split(',').some((s) => /(^|\s|>)\.(who|sendstate)\b/.test(s.trim()))) bad.push(m[1].trim());
  }
  assert.deepEqual(bad, []);
});

test('the Processes step chip has its own class', () => {
  const views = read('../src/views.js');
  assert.match(views, /<span class="ps-who /);
  assert.doesNotMatch(views, /<span class="who /);
});
