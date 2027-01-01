import test from 'node:test';
import assert from 'node:assert/strict';
import { addPerson, setOwner } from '../src/auth.js';
import * as K from '../src/knows.js';
import { createPersonBrowsers } from '../src/personbrowsers.js';
import { plantRunKey } from '../src/runscope.js';
import { setupSites } from '../src/sites.js';
import * as T from '../src/teams.js';
import { setup } from './helpers.js';

// The company's own logins open only for somebody who was given what is on those sites, in private work as well.
test('with Who gets what on, a company login opens only where everyone reading has its sites', async (t) => {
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
  assert.equal(open(), `p${sam}`, 'nobody has said Sam gets those sites, so it is his own browser, signed in to nothing of theirs');
  K.addKind(db, { name: K.SITES }); K.suggest(db, sam, [{ kind: K.SITES, level: 'all' }]); K.confirm(db, 1, sam, K.stamp(K.rowsOf(db, sam, 'suggested')));
  assert.equal(open(), 'main');
});
