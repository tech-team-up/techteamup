// A team skill that carries files (a template, a script, a price sheet). Files are something an agent opens and
// runs, and what it learned them from may have been a bad page, so nothing with a file is saved until a person of
// that team has looked at the words and every file (server.js /skill-check/<id>). The agent only proposes.
import { countMax } from './limits.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dropFile } from './drop.js';
import { canSee, person } from './people.js';
import { listSkills, saveSkill, skillPlace } from './teamuse.js';
import { getTaskById } from './db.js';
import { isOutside, startsIn } from './teams.js';

export const SKILL_FILES = countMax('files', 10, { of: 'files', rest: 'put small ones together in one', fail: (m) => bad(m) });
export const SKILL_FILE_MAX = 10 * 1024 * 1024;
const SHOWN = 200_000;
const TEXT = /\.(txt|md|csv|tsv|json|xml|py)$/i;
const bad = (message, status = 400) => Object.assign(new Error(message), { status });

export function createSkillFiles({ db, dir, files, now = Date.now }) {
  const store = path.join(dir, 'skills');
  fs.mkdirSync(store, { recursive: true });
  db.exec(`CREATE TABLE IF NOT EXISTS team_skill_drafts (
    id INTEGER PRIMARY KEY,
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE, about TEXT NOT NULL, body TEXT NOT NULL,
    asked_at INTEGER NOT NULL, ended_at INTEGER, ended_by INTEGER, saved INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS team_skill_files (
    id TEXT PRIMARY KEY,
    brand_id INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
    draft_id INTEGER NOT NULL,
    skill TEXT COLLATE NOCASE,
    name TEXT NOT NULL, size INTEGER NOT NULL, sha TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_skill_files_skill ON team_skill_files(brand_id, skill);
  CREATE INDEX IF NOT EXISTS team_skill_files_draft ON team_skill_files(draft_id);
  CREATE INDEX IF NOT EXISTS team_skill_drafts_task ON team_skill_drafts(task_id, ended_at);
  CREATE INDEX IF NOT EXISTS team_skill_drafts_name ON team_skill_drafts(brand_id, name, ended_at);`);
  const at = (id) => path.join(store, id);
  const ofSkill = (brandId, name) => db.prepare('SELECT * FROM team_skill_files WHERE brand_id = ? AND skill = ? ORDER BY name').all(brandId, name);
  const ofDraft = (id) => db.prepare('SELECT * FROM team_skill_files WHERE draft_id = ? ORDER BY name').all(id);
  // The file as it was when it was proposed, or null: one changed on the disk since is never handed out.
  const asProposed = (f, b) => (crypto.createHash('sha256').update(b).digest('hex') === f.sha ? b : null);
  const read = (f) => {
    try {
      return asProposed(f, fs.readFileSync(at(f.id)));
    } catch {
      return null;
    }
  };
  const drop = (rows) => {
    for (const f of rows) {
      db.prepare('DELETE FROM team_skill_files WHERE id = ?').run(f.id);
      dropFile(at(f.id));
    }
  };
  // What the agent calls. Words alone save as before; with files, or for a skill that has some, a person looks first.
  async function save(who, a) {
    const ids = [...new Set((a.files || []).map((x) => String(x).split('?')[0].split('/').pop()))];
    const place = skillPlace(db, who, a, true);
    const open = () => db.prepare('SELECT id FROM team_skill_drafts WHERE brand_id = ? AND name = ? AND ended_at IS NULL').all(place.id, place.name);
    let old = open();
    // Its files: those of a version still waiting to be checked (else words sent alone would pass it by), or the saved ones.
    const has = old.length ? old.flatMap((o) => ofDraft(o.id)) : ofSkill(place.id, place.name);
    if (!ids.length && !has.length) return saveSkill(db, who, a);
    if (who.lessons) throw bad('This skill has files, so a person checks each change to it. It isn\'t changed after the turn is over.', 409);
    if (typeof who.at !== 'number') throw bad('A skill with files is saved from a task, so the person can check it there.');
    SKILL_FILES.check(ids);
    const rows = ids.map((id) => files.row(id));
    if (rows.some((f) => !f || f.source !== 'upload' || f.task_id !== who.at)) throw bad('Give files that are on this task. Hand one you made over to the task first.', 404);
    if (new Set(rows.map((f) => f.name.toLowerCase())).size !== rows.length) throw bad('Two files have the same name.');
    if (rows.some((f) => f.size > SKILL_FILE_MAX)) throw bad('A skill\u2019s file is 10 MB at most.');
    // Read now: what the person checks is what is kept, whatever happens to the task's own file.
    const parts = await Promise.all(ids.length ? rows.map(async (f) => ({ name: f.name, b: await fs.promises.readFile(f.cached || f.path) })) : has.map(async (f) => ({ name: f.name, b: await fs.promises.readFile(at(f.id)).then((b) => asProposed(f, b), () => null) })));
    if (parts.some((p) => !p.b)) throw bad('One of its files could not be read.');
    const made = parts.map((p) => ({ ...p, id: `sk${crypto.randomBytes(9).toString('hex')}`, sha: crypto.createHash('sha256').update(p.b).digest('hex') }));
    let id;
    try {
      for (const p of made) await fs.promises.writeFile(at(p.id), p.b, { mode: 0o600 });
      id = db.transaction(() => {
        old = open(); // as it is now the files are written: another may have been proposed meanwhile
        for (const o of old) db.prepare('UPDATE team_skill_drafts SET ended_at = ? WHERE id = ?').run(now(), o.id);
        const n = Number(db.prepare('INSERT INTO team_skill_drafts (brand_id, task_id, name, about, body, asked_at) VALUES (?, ?, ?, ?, ?, ?)').run(place.id, who.at, place.name, place.about, place.body, now()).lastInsertRowid);
        for (const p of made) db.prepare('INSERT INTO team_skill_files (id, brand_id, draft_id, name, size, sha) VALUES (?, ?, ?, ?, ?, ?)').run(p.id, place.id, n, p.name, p.b.length, p.sha);
        return n;
      })();
    } catch (e) {
      for (const p of made) dropFile(at(p.id));
      throw e;
    }
    for (const o of old) drop(ofDraft(o.id));
    return { draft: id, taskId: who.at, name: place.name, waiting: true };
  }
  const draft = (id) => db.prepare('SELECT d.*, b.name AS team FROM team_skill_drafts d JOIN brands b ON b.id = d.brand_id WHERE d.id = ?').get(Number(id)) || null;
  const openOn = (taskId) => db.prepare('SELECT id, name, brand_id, task_id FROM team_skill_drafts WHERE task_id = ? AND ended_at IS NULL ORDER BY id').all(taskId);
  // Someone who starts work in the team, and can see the task it came from.
  // Not someone from outside the company: its assistants follow these steps and files on everyone's later work.
  const mayCheck = (user, d) => !!user && !!d && !isOutside(db, user.id) && startsIn(db, user.id).some((t) => t.brand_id === d.brand_id) && canSee(db, person(db, user.id), getTaskById(db, d.task_id));
  // The ones this person may answer: work open to the company is read by people outside the team, who get no button.
  const toCheck = (user, taskId) => openOn(taskId).filter((d) => mayCheck(user, d));
  const shown = (d) => ofDraft(d.id).map((f) => {
    const b = read(f);
    const text = b && TEXT.test(f.name) && b.length <= SHOWN ? b.toString('utf8') : null;
    return { id: f.id, name: f.name, size: f.size, sha: f.sha, ok: !!b, text: text != null && !text.includes('\u0000') && !text.includes('\ufffd') ? text : null };
  });
  // What the person had on screen, so a changed draft or file is never what gets saved.
  const seal = (d) => crypto.createHash('sha256').update(JSON.stringify([d.id, d.name, d.about, d.body, ofDraft(d.id).map((f) => [f.name, f.sha])])).digest('hex');
  function answer(user, id, yes, was) {
    const d = draft(id);
    if (!d || d.ended_at) throw bad('That was answered already, or replaced by a newer one.', 409);
    if (!mayCheck(user, d)) throw bad('Someone from the company, in that workspace, checks this.', 403);
    if (was !== seal(d) || shown(d).some((f) => !f.ok)) throw bad('It has changed since you opened it. Check it again.', 409);
    const old = ofSkill(d.brand_id, d.name);
    db.transaction(() => {
      db.prepare('UPDATE team_skill_drafts SET ended_at = ?, ended_by = ?, saved = ? WHERE id = ?').run(now(), user.id, yes ? 1 : 0, d.id);
      if (!yes) return;
      saveSkill(db, { uid: null, at: d.task_id }, { name: d.name, about: d.about, body: d.body, team: d.team });
      db.prepare('UPDATE team_skill_files SET skill = ? WHERE draft_id = ?').run(d.name, d.id);
    })();
    drop(yes ? old : ofDraft(d.id));
    return d;
  }
  // The files of the skills this work may read: opened in the agent's box with the task's own (server.js boxFiles).
  const readable = (who) => {
    let mine;
    try {
      mine = listSkills(db, who);
    } catch {
      return []; // teams are off, so there are no team skills
    }
    return mine.flatMap((s) => db.prepare('SELECT f.*, b.name AS team FROM team_skill_files f JOIN brands b ON b.id = f.brand_id WHERE b.name = ? AND f.skill = ? ORDER BY f.name').all(s.team, s.name));
  };
  const removed = (brandId, name) => drop(ofSkill(brandId, name));
  return { save, draft, openOn, toCheck, mayCheck, shown, seal, answer, readable, read, removed, ofSkill };
}
