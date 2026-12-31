// The install's own logo and colours (Admin settings > Logo and colours): readable whatever is picked, the
// same as ever with nothing picked, and only an admin's to change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import sharp from 'sharp';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { appBrand, brandLogo, brandStyle, loadBrand, readLogo, removeLogo, saveColours, saveLogo } from '../src/branding.js';
import { mailBody } from '../src/mail.js';
import { brokenPage, forgotPage, layout, loginPage } from '../src/views.js';
import { BEHIND, brandCss, brandTones, contrast, readColour } from '../public/brandcolours.js';
import { quiet, setup } from './helpers.js';

const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
const svg = (inside, box = '0 0 400 100') => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}">${inside}</svg>`);
const NAVY = svg('<rect x="20" y="20" width="60" height="60" fill="#0b2545"/><rect x="100" y="35" width="260" height="30" fill="#0b2545"/>');
const PASSWORD = 'correct horse battery';
const clearUp = (t, db) => t.after(() => {
  removeLogo(db);
  saveColours(db, {});
});
const homePage = () => layout({ title: 'Tasks', page: 'home', nav: { tags: [], brands: [], signedIn: true }, list: '' });
const mail = () => mailBody({ heading: 'Hello', button: { label: 'Open', url: 'https://example.com' } });

test('a colour is read however it is written, and nothing else is', () => {
  for (const [given, want] of [['#1D4ED8', '#1d4ed8'], ['1d4ed8', '#1d4ed8'], [' #0a5 ', '#00aa55'], ['rgb(10, 91, 255)', '#0a5bff'], ['10,91,255', '#0a5bff'], ['10 91 255', '#0a5bff']]) assert.equal(readColour(given), want, given);
  for (const given of ['', 'blue-ish', '#12', '#12345', 'rgb(300, 1, 1)', '#1d4ed8;}body{display:none', '1 2', '1,2,3,4', `1${' '.repeat(1e6)}2 3`, null]) assert.equal(readColour(given), null, String(given).slice(0, 40));
});

// The surfaces and tints app.css has now, beside the ones brandcolours.js lists.
function surfacesOf(from) {
  const at = css.indexOf(from);
  const out = [];
  for (const line of css.slice(at, css.indexOf('}', at)).split('\n')) {
    const [name, rest = ''] = line.trim().split(': ');
    if (!/^--(surface|surface-2|sunken|bg|side|line-2|act-\w+|\w+-bg)$/.test(name) || ['--owner-bg', '--mono-bg'].includes(name)) continue;
    const value = readColour(rest.split(';')[0]);
    if (value) out.push(value);
  }
  return out;
}

test('any brand colour can be read in light and in dark, on every surface and tint', () => {
  const surfaces = { light: [...BEHIND.light, ...surfacesOf(':root, .in-light {')], dark: [...BEHIND.dark, ...surfacesOf(":root[data-theme='dark'], .in-dark {")] };
  assert.ok(surfaces.light.length > 14 && surfaces.dark.length > 18, 'the surfaces were read from app.css');
  const muted = { light: '#5b6270', dark: '#a1a6ad' };
  const faults = [];
  const steps = [0, 45, 100, 155, 210, 255];
  const mains = steps.flatMap((r) => steps.flatMap((g) => steps.map((b) => [r, g, b])));
  for (const [r, g, b] of mains) {
    const main = readColour(`${r},${g},${b}`);
    for (const pick of [{ main }, { main, second: readColour(`${b},${255 - r},${g}`) }, { second: main }]) {
      const tones = brandTones(pick);
      for (const theme of ['light', 'dark']) {
        const v = tones[theme];
        const need = (what, over, behind, least) => {
          const c = contrast(over, behind);
          if (c < least) faults.push(`${theme} ${JSON.stringify(pick)} ${what}: ${over} on ${behind} is ${c.toFixed(2)}`);
        };
        for (const on of [...surfaces[theme], v['--select'], v['--owner-bg']]) {
          if (pick.main) need('a link', v['--link'], on, 4.5);
          need('a chosen item', v['--accent-ink'], on, 4.5);
          need('a focus ring', v['--accent'], on, 3);
        }
        need('own message', v['--owner-ink'], v['--owner-bg'], 7);
        need('small grey words', muted[theme], v['--select'], 4.5);
        if (!pick.main) continue;
        need('a button', v['--on-primary'], v['--primary'], 4.5);
        need('a button under the pointer', v['--on-primary'], v['--primary-hover'], 4.5);
        need('the button on the page', v['--primary'], surfaces[theme][0], theme === 'light' ? 1.29 : 2.99);
        need('the Feedback tab', '#ffffff', v['--tab-accent'], 4.5);
      }
    }
  }
  assert.deepEqual(faults.slice(0, 8), []);
});

test('a colour that already reads is used exactly as picked', () => {
  const { light, dark } = brandTones({ main: '#c8102e' });
  assert.equal(light['--primary'], '#c8102e');
  assert.equal(light['--link'], '#c8102e');
  assert.notEqual(dark['--link'], '#c8102e');
  const yellow = brandTones({ main: '#ffd500' }).light;
  assert.equal(yellow['--primary'], '#ffd500', 'a yellow button stays yellow, with dark words');
  assert.equal(yellow['--on-primary'], '#0e0f10');
  // Too near the words round it to be told apart by colour: underlined.
  assert.equal(brandTones({ main: '#0b2545' }).light['--link-line'], 'underline');
  assert.equal(light['--link-line'], 'none');
});

test('a brand never takes over what a colour means', () => {
  const names = Object.keys(brandTones({ main: '#c8102e', second: '#123456' }).light);
  assert.ok(names.length > 12);
  assert.deepEqual(names.filter((n) => /amber|cyan|green|coral|blue|slate/.test(n)), []);
  for (const state of ['.s-working', '.s-review', '.s-needs_you', '.s-done']) {
    const at = css.indexOf(`\n${state}`);
    const rule = css.slice(at, css.indexOf('}', at));
    assert.ok(at > 0 && !/--(accent|primary|select)/.test(rule), `${state} keeps its own colour`);
  }
  // Words, lines and ticks use --primary-ink; --primary is a fill, with --on-primary on it.
  const stray = css.split('}').filter((rule) => rule.includes('var(--primary)') && !rule.includes('var(--on-primary)') && !rule.includes('--primary-ink: var(--primary)'));
  assert.deepEqual(stray, []);
});

test('nothing picked: no page or email carries anything of a brand', (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  loadBrand(ctx.db);
  assert.equal(brandCss({}), '');
  assert.equal(brandStyle(), '');
  assert.equal(brandLogo(), '');
  const html = homePage() + loginPage({});
  assert.ok(!html.includes('own-logo') && html.includes('<span class="word">TechTeamUp</span>') && html.includes('ttu-logo-dark.svg'));
  const plain = mail();
  assert.ok(plain.html.includes('>TechTeamUp</td>') && plain.html.includes('background:#06748a;color:#ffffff') && !plain.attachments);
});

test('the logo and colours are on every page, before signing in too, and in the emails', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  clearUp(t, ctx.db);
  await saveLogo(ctx.db, sharp, NAVY);
  saveColours(ctx.db, { main: '#c8102e', second: '' });
  const { id } = appBrand().logo;
  const pages = { app: homePage(), 'sign in': loginPage({}), forgot: forgotPage({ mailOn: true }), broken: brokenPage() };
  for (const [name, html] of Object.entries(pages)) {
    assert.ok(html.includes(`/logo/${id}.png`), `${name}: the logo`);
    assert.ok(html.indexOf('--primary:#c8102e') > html.indexOf('app.css'), `${name}: the colours, after the stylesheet they change`);
    assert.ok(!html.includes('ttu-logo') && !html.includes('class="word"'), `${name}: not TechTeamUp's logo as well`);
  }
  const sent = mail();
  assert.ok(sent.html.includes('src="cid:logo"') && sent.html.includes('background:#c8102e;color:#ffffff'));
  assert.equal(sent.attachments[0].cid, 'logo');
  assert.equal((await sharp(sent.attachments[0].content).metadata()).format, 'png');
  // Kept in the database: the same after a restart.
  const before = [brandStyle(), brandLogo()];
  const other = setup();
  t.after(() => other.tasks.stop());
  loadBrand(other.db);
  assert.equal(brandLogo(), '');
  loadBrand(ctx.db);
  assert.deepEqual([brandStyle(), brandLogo()], before);
});

test('a logo stands on a colour only where it would be lost on the page', async () => {
  const at = async (file) => {
    const { light, dark } = await readLogo(sharp, file);
    return [light, dark];
  };
  assert.deepEqual(await at(NAVY), [null, '#ffffff'], 'dark lettering: a white backing in dark mode');
  assert.deepEqual(await at(svg('<rect x="20" y="20" width="300" height="60" fill="#fff"/>')), ['#16181b', null], 'white lettering: a dark one in light mode');
  assert.deepEqual(await at(svg('<rect x="20" y="20" width="300" height="60" fill="#d0312d"/><rect x="60" y="40" width="100" height="20" fill="#fff"/>')), [null, null], 'white inside a red badge is not lost on white');
  assert.deepEqual(await at(svg('<rect x="20" y="20" width="100" height="60" fill="#fff"/><rect x="200" y="20" width="100" height="60" fill="#000"/>')), ['#7b8088', '#7b8088'], 'part white, part black');
  const onWhite = await sharp(NAVY).resize(800).flatten({ background: '#ffffff' }).jpeg().toBuffer();
  const [light, dark] = await at(onWhite);
  assert.equal(light, null);
  assert.ok(contrast(dark, '#ffffff') < 1.05, 'a picture on white keeps its white in dark mode');
});

test('a logo is cut to what is drawn, drawn sharp from a small SVG, and kept as a plain picture', async () => {
  const small = await readLogo(sharp, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" viewBox="0 0 40 20"><rect x="10" y="5" width="20" height="10" fill="#0a5"/></svg>'));
  assert.ok(Math.abs(small.width / small.height - 2) < 0.1 && small.height > 150, `${small.width}x${small.height}`);
  assert.equal((await sharp(small.png).metadata()).format, 'png');
  const huge = await readLogo(sharp, await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#0a5' } }).jpeg().toBuffer());
  assert.ok(huge.width <= 720 && huge.height <= 288);
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#0a5' } }).png().toBuffer();
  for (const [file, says] of [[Buffer.from('not a picture'), /SVG, PNG, JPG or WebP/], [Buffer.alloc(0), /empty/], [Buffer.alloc(5 * 1024 * 1024 + 1), /5 MB/], [tiny, /too small/]]) await assert.rejects(readLogo(sharp, file), says);
});

test('only an admin changes them, and a refused change leaves what was there', async (t) => {
  const ctx = setup();
  const auth = createAuth({ db: ctx.db, log: quiet, delayMs: 0 });
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, auth, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
    ctx.tasks.stop();
  });
  clearUp(t, ctx.db);
  await setOwner(ctx.db, 'owner@example.test', PASSWORD);
  await addPerson(ctx.db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PASSWORD });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, Cookie, fields = {}) => fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { Cookie, Origin: base }, body: new URLSearchParams(fields) });
  const signIn = async (email) => (await post('/login', '', { email, password: PASSWORD })).headers.get('set-cookie').split(';')[0];
  const owner = await signIn('owner@example.test');
  const member = await signIn('sam@example.test');
  const put = (Cookie, body) => fetch(`${base}/admin/look/logo`, { method: 'PUT', headers: { Cookie, Origin: base, Accept: 'application/json' }, body, redirect: 'manual' });
  const NOTHING = { main: null, second: null, logo: null };

  assert.equal((await put(member, NAVY)).status, 403);
  assert.ok((await put('', NAVY)).status >= 300, 'signed out');
  assert.equal((await post('/admin/look/colours', member, { main: '#c8102e' })).status, 403);
  assert.deepEqual(appBrand(), NOTHING);

  assert.equal((await put(owner, NAVY)).status, 200);
  assert.equal((await post('/admin/look/colours', owner, { main: '#C8102E', second: '' })).status, 303);
  const { id } = appBrand().logo;
  const open = await fetch(`${base}/logo/${id}.png`, { redirect: 'manual' });
  assert.equal(open.status, 200, 'the sign-in page can show it');
  assert.equal(open.headers.get('content-type'), 'image/png');
  assert.notEqual((await fetch(`${base}/logo/0123456789abcdef.png`, { redirect: 'manual' })).status, 200);

  const no = await put(owner, Buffer.from('<html>not a logo</html>'));
  assert.equal(no.status, 400);
  assert.match((await no.json()).error, /SVG, PNG, JPG or WebP/);
  assert.equal((await put(owner, Buffer.alloc(5 * 1024 * 1024 + 10))).status, 413);
  const bad = await post('/admin/look/colours', owner, { main: 'reddish', second: '#123456' });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /The main colour isn.{1,5}t a colour we can read/);
  assert.deepEqual([appBrand().main, appBrand().second, appBrand().logo.id], ['#c8102e', null, id]);

  assert.equal((await post('/admin/look/colours', owner, { reset: '1', main: '#c8102e' })).status, 303);
  assert.equal((await post('/admin/look/logo/remove', owner)).status, 303);
  assert.deepEqual(appBrand(), NOTHING);
});
