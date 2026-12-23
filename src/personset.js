// What a person set by hand (manage.js): a name, a place, a tag, an icon. The assistant files and
// tidies the rest, but never changes these back: its tools keep them and say so.
// kind: task, project, workspace or tag; field: name, project, workspace, look, or tag:<id>.
export function setupPersonSet(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS person_set (
    kind TEXT NOT NULL, item_id INTEGER NOT NULL, field TEXT NOT NULL, user_id INTEGER, created_at INTEGER NOT NULL,
    PRIMARY KEY (kind, item_id, field)
  )`);
  const add = (table, name, def) => {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  };
  add('brands', 'archived_at', 'INTEGER');
  add('projects', 'archived_at', 'INTEGER');
  add('projects', 'sort', 'INTEGER'); // the order a person put them in; none = A to Z
  add('tasks', 'deleted_at', 'INTEGER');
  add('tasks', 'deleted_back', 'TEXT'); // how to put it back: its pause as it was
}

export const personSet = (db, kind, id, field) => db.prepare('SELECT * FROM person_set WHERE kind = ? AND item_id = ? AND field = ?').get(kind, id, field) || null;

// Marks a field as set by a person. Returns how to take the mark back (for Undo).
export function markSet(db, kind, id, field, by = null) {
  const had = personSet(db, kind, id, field);
  db.prepare('INSERT INTO person_set (kind, item_id, field, user_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET user_id = excluded.user_id, created_at = excluded.created_at').run(kind, id, field, by, Date.now());
  return () => {
    if (!had) db.prepare('DELETE FROM person_set WHERE kind = ? AND item_id = ? AND field = ?').run(kind, id, field);
  };
}

const nameOfSetter = (db, s) => db.prepare('SELECT name, email FROM users WHERE id = ?').get(s.user_id ?? 0)?.name || 'The owner';

// Refuses an assistant's change to something a person set. fields: [[kind, id, field, what], ...]
export function keepPersonSet(db, fields) {
  for (const [kind, id, field, what] of fields) {
    const s = id != null && personSet(db, kind, id, field);
    if (s) throw new Error(`${nameOfSetter(db, s)} set ${what} by hand, so it stays as it is. Nothing was changed. They can change it themselves from its menu (... beside its name).`);
  }
}
