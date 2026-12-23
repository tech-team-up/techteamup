// Deleting tasks for good (30 days after a person deleted them, manage.js): the row, everything that
// hangs off it, and the files sent on it. The assistant's own chat with it stays on the assistant's side.
import fs from 'node:fs';

export function deleteForGood(db, ids, log = console) {
  if (!ids.length) return 0;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all().map((t) => t.name);
  const links = tables.flatMap((t) => db.prepare(`PRAGMA foreign_key_list("${t}")`).all().map((f) => ({ table: t, ...f, parent: f.table, child: t })));
  const cols = (t) => db.prepare(`PRAGMA table_info("${t}")`).all().map((c) => c.name);
  const some = (list) => JSON.stringify(list);
  const wipe = (table, col, values) => {
    const kids = links.filter((l) => l.parent === table && l.on_delete !== 'SET NULL' && l.on_delete !== 'CASCADE');
    for (const k of kids) {
      const key = k.to || 'id';
      const under = db.prepare(`SELECT DISTINCT "${key}" AS v FROM "${table}" WHERE "${col}" IN (SELECT value FROM json_each(?))`).all(some(values)).map((r) => r.v);
      if (under.length) wipe(k.child, k.from, under);
    }
    db.prepare(`DELETE FROM "${table}" WHERE "${col}" IN (SELECT value FROM json_each(?))`).run(some(values));
  };
  let gone = 0;
  for (const id of ids) {
    try {
      const files = db.prepare("SELECT path FROM files WHERE task_id = ? AND source = 'upload'").all(id).map((f) => f.path);
      db.transaction(() => {
        const ref = db.prepare('SELECT ref FROM tasks WHERE id = ?').get(id)?.ref;
        // Kept against the task by its number alone (usage totals stay: they are the account's).
        for (const t of tables) if (!['tasks', 'token_sessions'].includes(t) && !t.startsWith('search_docs') && cols(t).includes('task_id')) wipe(t, 'task_id', [id]);
        db.prepare('DELETE FROM step_links WHERE task_ref = ?').run(ref);
        db.prepare("DELETE FROM person_set WHERE kind = 'task' AND item_id = ?").run(id);
        wipe('tasks', 'id', [id]);
      })();
      for (const f of files) fs.rmSync(f, { force: true });
      gone++;
    } catch (e) {
      log.error(`deleting task ${id} for good: ${e.message}`);
    }
  }
  return gone;
}
