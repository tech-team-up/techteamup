// A workspace's icon and colour (set with
// tag_set over MCP) are looked up in the app's own lists. Plain-object lookups also answered to
// built-in names such as "constructor", so tag_set accepted them and the tile printed the text of a
// JavaScript function into the page's svg and style attribute.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tagSet } from '../src/db.js';
import { refreshLooks, workspaceIcon } from '../src/workspaces.js';
import { setup } from './helpers.js';

test('workspace icons and colours come only from their own lists, never from built-in object names', (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  for (const bad of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.throws(() => tagSet(db, { name: 'SC', icon: bad }), /Unknown icon/, `icon ${bad}`);
    assert.throws(() => tagSet(db, { name: 'SC', colour: bad }), /Unknown colour/, `colour ${bad}`);
  }
  // A row that somehow holds such a value (an old database, a hand edit) still draws a clean tile.
  db.prepare("UPDATE brands SET icon = 'constructor', colour = 'constructor' WHERE key = 'SC'").run();
  refreshLooks(db);
  const tile = workspaceIcon('SC');
  assert.doesNotMatch(tile, /function|native code|\[object/);
  assert.match(tile, /^<span class="ws-icon ws-letters" style="--ws:#[0-9a-f]{6}" aria-hidden="true">SC<\/span>$/);
});
