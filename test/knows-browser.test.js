import test from 'node:test';
import assert from 'node:assert/strict';
import { addPerson, setOwner } from '../src/auth.js';
import { createPersonBrowsers } from '../src/personbrowsers.js';
import { plantRunKey } from '../src/runscope.js';
import { setupSites } from '../src/sites.js';
import * as T from '../src/teams.js';
import { setup } from './helpers.js';

// What comes off a company site is cut to what each reader may have, so the login itself goes by who asked.
test('with Who gets what on, a company login opens for whoever may use it, and each page is known by whose browser it came from', async (t) => {
  const { db, tasks } = setup(); t.after(() => tasks.stop());
  const PW = 'correct horse battery staple';
  await setOwner(db, 'owner@example.test', PW);
  const sam = Number(await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  const place = db.prepare('SELECT id, name FROM brands ORDER BY sort, id LIMIT 1').get();
  T.switchOn(db, 1); T.setPeople(db, place.id, [sam], 1);
  setupSites(db);
  db.prepare("INSERT INTO connected_sites (browser, site, name, url, at) VALUES ('main', 'books.example.com', 'Books', 'https://books.example.com/', 0)").run();
  const { ref } = await tasks.create({ brand: place.name, title: 'Work', brief: 'b', start: false, owner: String(sam) });
  const { id } = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref);
  db.prepare("UPDATE tasks SET session_id = 's-1' WHERE id = ?").run(id); T.setPrivate(db, id, true, sam);
  const b = createPersonBrowsers({ db, sendKey: 'send' });
  const end = plantRunKey({ userId: sam, taskId: id }); t.after(end);
  const open = () => b.step('s-1', 'https://books.example.com/bills').browser;
  assert.equal(open(), 'main', 'off: as before');
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run();
  assert.equal(open(), 'main', 'on: still open, and its pages are cut');
  while (b.pageOf('s-1') != null); // those three are back
  const own = () => b.step('s-1', 'https://elsewhere.example.org/').browser;
  assert.equal(own(), `p${sam}`); assert.equal(b.pageOf('s-1'), sam); assert.equal(b.pageOf('s-1'), null, 'nothing on its way');
  open(); assert.equal(b.pageOf('s-1'), 0);
  // Two at once: neither is taken for his own, whichever is back first.
  for (const two of [[own, open], [open, own]]) { for (const f of two) f(); assert.deepEqual([b.pageOf('s-1'), b.pageOf('s-1') === sam], [null, false]); while (b.pageOf('s-1') != null); }
  own(); b.pageOf('s-1');
  // Two people's own browsers in one conversation: whichever comes back first, neither is taken for the other's.
  const kit = Number(await addPerson(db, { email: 'kit@example.test', name: 'Kit', role: 'member', password: PW })); T.setPeople(db, place.id, [sam, kit], 1); T.setPrivate(db, id, false, sam);
  const asKit = () => { const stop = plantRunKey({ userId: kit, taskId: id }); const r = own(); stop(); return r; };
  own(); end(); assert.equal(asKit(), `p${kit}`, 'her turn, her browser'); assert.deepEqual([b.pageOf('s-1'), b.pageOf('s-1'), b.pageOf('s-1')], [null, null, null]);
  const back = plantRunKey({ userId: sam, taskId: id }); t.after(back);
  const shy = createPersonBrowsers({ db, sendKey: 'send', mayCompany: (id) => id !== sam }); assert.equal(shy.step('s-1', 'https://books.example.com/bills').browser, `p${sam}`, 'an owner’s choice of people still counts');
});
