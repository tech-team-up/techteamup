import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, settingsPage, THEMES } from '../src/views.js';

// The account menu is about the account only; light/dark lives in My settings.
const nav = { tags: [], counts: { total: 0, byTag: {} }, signedIn: true, errors: true, role: 'admin' };
const menus = (html) => html.match(/<details class="account-menu">[\s\S]*?<\/details>/g) || [];

test('the account menu holds account things only, with a person icon, in the sidebar and the phone bar', () => {
  const html = layout({ title: 'Inbox', page: 'home', nav: { ...nav, hold: { on: false } } });
  const all = menus(html);
  assert.equal(all.length, 2, 'one in the sidebar foot, one in the phone top bar');
  for (const m of all) {
    assert.doesNotMatch(m, /data-theme-set|>Light<|>Dark<|>System</, 'no theme choices in the account menu');
    assert.doesNotMatch(m, /<circle cx="12" cy="12" r="4"\/>/, 'not the sun icon');
    assert.match(m, /<summary aria-label="Account"><svg[^>]*>[\s\S]*?<\/svg><span class="account-label">Account<\/span><\/summary>/);
    assert.match(m, /href="\/settings"[^>]*>My settings</);
    assert.match(m, /href="\/admin"[^>]*>Admin settings</);
    assert.match(m, />Log out</);
  }
  assert.doesNotMatch(html, /theme-menu|Account and theme/);
});

test('a member gets no Admin settings; signed out with nothing to show there is no menu at all', () => {
  const member = menus(layout({ title: 'Inbox', page: 'home', nav: { ...nav, role: 'member', errors: false } }));
  assert.ok(member.length >= 1);
  for (const m of member) assert.doesNotMatch(m, /Admin settings/);
  assert.equal(menus(layout({ title: 'x', page: 'home', nav: { ...nav, signedIn: false, errors: false } })).length, 0);
});

test('My settings has Appearance: match my device (the default), light or dark', () => {
  const prefs = { quiet: { on: false, days: [], start: '08:00', end: '18:00', summary: false }, alerts: {}, telegram: { when: 'backup', chat: '' }, email: { when: 'backup' }, follow: 'status' };
  const html = settingsPage({ me: { name: 'Sam', email: 't@example.com', role: 'admin' }, prefs });
  const sec = html.match(/<section class="set-card" aria-labelledby="set-look-h">[\s\S]*?<\/section>/);
  assert.ok(sec, 'an Appearance section');
  assert.match(sec[0], />Appearance</);
  const radios = sec[0].match(/<input type="radio" name="theme"[^>]*>/g);
  assert.deepEqual(radios.map((r) => r.match(/value="(\w+)"/)[1]), THEMES.map(([k]) => k));
  assert.match(radios[0], /value="system"[^>]*checked/, 'device mode is the default');
  assert.match(sec[0], /Match my device/);
  // It sits straight after You, before Alerts.
  assert.ok(html.indexOf('set-look-h') > html.indexOf('set-me-h') && html.indexOf('set-look-h') < html.indexOf('set-alerts-h'));
});
