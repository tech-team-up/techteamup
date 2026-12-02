import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { workerCard } from '../src/views.js';
import { quiet, setup, WAIT } from './helpers.js';

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

// A small HTML walker: every element with its attributes, its ancestors and its text.
const VOID = new Set(['img', 'br', 'input', 'meta', 'link', 'hr', 'source', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon']);
function parse(html) {
  html = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '');
  const root = { tag: '#root', attrs: {}, kids: [], parent: null, text: '' };
  let cur = root;
  const all = [];
  const re = /<(\/?)([a-zA-Z][\w-]*)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[5] !== undefined) {
      for (let n = cur; n; n = n.parent) n.text += m[5];
      continue;
    }
    const [, close, tag, rawAttrs, self] = m;
    const name = tag.toLowerCase();
    if (close) {
      let n = cur;
      while (n && n.tag !== name) n = n.parent;
      if (n) cur = n.parent;
      continue;
    }
    const attrs = {};
    for (const a of rawAttrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[a[1]] = a[2] ?? '';
    const el = { tag: name, attrs, kids: [], parent: cur, text: '' };
    cur.kids.push(el);
    all.push(el);
    if (!self && !VOID.has(name)) cur = el;
  }
  return all;
}
const cls = (el, c) => (el.attrs.class || '').split(/\s+/).includes(c);
const up = (el, pred) => {
  for (let n = el.parent; n; n = n.parent) if (pred(n)) return n;
  return null;
};
const inLink = (el) => up(el, (n) => n.tag === 'a');
const taskHref = (el, ref) => el.tag === 'a' && new RegExp(`^/t/${ref}(\\?|$)`).test(el.attrs.href || '');

// Every tile in a list: one link to the task, with the title, tags and summary inside it;
// no link inside another; answer buttons only in the action strip, outside the link.
function assertTiles(html, refs, where) {
  const els = parse(html);
  for (const a of els.filter((e) => e.tag === 'a')) assert.equal(inLink(a), null, `${where}: a link inside a link (${a.attrs.href})`);
  assert.equal(els.filter((e) => cls(e, 'card-title') && e.tag === 'a').length, 0, `${where}: a title-only card link is back`);
  for (const [ref, title] of refs) {
    const links = els.filter((e) => taskHref(e, ref));
    assert.equal(links.length, 1, `${where}: ${ref} should be one link target, found ${links.length}`);
    const tile = links[0];
    // A search result is one link too: its row is .sr.
    assert.ok(cls(tile, 'row') || cls(tile, 'card-link') || cls(tile, 'sr'), `${where}: ${ref} link is not the whole tile`);
    assert.ok(tile.text.replace(/<\/?mark>/g, '').includes(title), `${where}: ${ref} title is outside its link`);
    const card = up(tile, (n) => cls(n, 'card'));
    if (card) {
      assert.equal(tile.parent, card, `${where}: ${ref} card link is not the card's own body`);
      const tags = els.filter((e) => cls(e, 'tags') && up(e, (n) => n === card));
      for (const tg of tags) assert.equal(inLink(tg), tile, `${where}: ${ref} tags sit outside the link`);
      const needs = els.find((e) => cls(e, 'needs-box') && up(e, (n) => n === card));
      assert.equal(needs && inLink(needs), tile, `${where}: ${ref} question sits outside the link`);
    }
  }
  const actions = els.filter((e) => e.tag === 'button' || e.tag === 'form' || 'data-reply' in e.attrs || cls(e, 'context'));
  for (const b of actions.filter((e) => up(e, (n) => cls(n, 'card')))) {
    assert.equal(inLink(b), null, `${where}: an action is inside the tile link`);
    assert.ok(up(b, (n) => cls(n, 'card-act')), `${where}: an action is outside the action strip`);
  }
  return els;
}

test('every task tile is one link; answer buttons sit in a separate strip outside it', async (t) => {
  const { base, tasks, db } = await serve(t);
  const titles = ['Pick a headline', 'Send the email', 'Write the post', 'Waiting on the printer', 'Shipped it', 'Plain needs'];
  for (const title of titles) await tasks.create({ brand: 'SC', tags: ['Content'], title, brief: 'b', start: false });
  tasks.update('SC-1', { status: 'needs_you', needs: 'Which headline?', options: ['First', 'Second'] });
  tasks.update('SC-2', { status: 'needs_you', needs: 'Send this draft?', context: 'Subject: Hi\n\nSee https://example.com/x', action: 'Send the email' });
  tasks.update('SC-3', { status: 'working', summary: 'Drafting' });
  tasks.update('SC-4', { status: 'waiting', ...WAIT(), summary: 'Printer has it' });
  tasks.update('SC-5', { status: 'done', result: 'ok' });
  tasks.update('SC-6', { status: 'needs_you', needs: 'Anything else?' });
  const refs = titles.map((title, i) => [`SC-${i + 1}`, title]);

  const inbox = assertTiles(await (await fetch(`${base}/`)).text(), refs, 'inbox');
  // Each Needs you card: the link part first, then a strip; a card with no answers still has Reply.
  const cards = inbox.filter((e) => e.tag === 'article' && cls(e, 'card'));
  assert.equal(cards.length, 3);
  for (const c of cards) assert.deepEqual(c.kids.map((k) => k.attrs.class), ['card-link', 'card-act']);
  const opt = cards.find((c) => c.text.includes('Pick a headline'));
  assert.deepEqual(inbox.filter((e) => e.tag === 'button' && up(e, (n) => n === opt)).map((b) => b.text), ['First', 'Second', 'Snooze until tomorrow']);
  const dec = cards.find((c) => c.text.includes('Send the email'));
  // The card keeps its buttons in the strip; the context itself is only on the task page.
  assert.ok(!inbox.some((e) => cls(e, 'context') && up(e, (n) => n === dec)), 'no context box in the inbox card');
  assert.ok(inbox.some((e) => e.tag === 'button' && e.text === 'Send the email' && up(e, (n) => cls(n, 'card-act')) && up(e, (n) => n === dec)));

  assertTiles(await (await fetch(`${base}/inbox`)).text(), refs, 'live inbox list');
  assertTiles(await (await fetch(`${base}/?tags=content`)).text(), refs, 'tag-filtered inbox');
  // The selected task shows as a plain row, still one link.
  assertTiles(await (await fetch(`${base}/t/SC-1`)).text(), [], 'task page');
  assertTiles(await (await fetch(`${base}/search?q=the`)).text(), refs.filter(([, title]) => /the/i.test(title)), 'search');

  const tt = db.prepare('SELECT id FROM task_types LIMIT 1').get();
  db.prepare("UPDATE tasks SET task_type_id = ? WHERE ref IN ('SC-3', 'SC-5')").run(tt.id);
  assertTiles(await (await fetch(`${base}/type/${tt.id}`)).text(), [['SC-3', 'Write the post'], ['SC-5', 'Shipped it']], "a routine's tasks");
});

test('a worker card in a thread is one link to the worker', () => {
  const html = workerCard('SC-1', { n: 2, kind: 'claude_code', status: 'running', title: 'Build it', started_at: Date.now(), now_line: 'Reading' });
  const els = parse(html);
  const links = els.filter((e) => e.tag === 'a');
  assert.equal(links.length, 1);
  assert.ok(cls(links[0], 'wcard'));
  assert.ok(links[0].text.includes('Build it') && links[0].text.includes('Now: Reading'));
});
