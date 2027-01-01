// Managing things where they are seen: one short menu on anything named (a workspace, a project, a
// task, a type of work), a + to add one, and Undo after every change. The menu is made here, so what
// someone may do is decided in one place; public/manage.js draws it. What a person sets is recorded
// (personset.js) so the assistant never changes it back.
import crypto from 'node:crypto';
import { whoHref, whoSees } from './whosees.js';
import { addTags, brandAliases, brandTag, cleanTagName, ensureTag, findTag, getTask, setAliases, tagList, tagSet, uniqueTagSlug } from './db.js';
import { ensureProject, fileInto, OTHER, otherProject, projectOf, projectSet } from './projects.js';
import { projectAliases } from './lookup.js';
import { markSet } from './personset.js';
import { notTest } from './testview.js';
import { isAdmin, listAgents, listPeople, ownerIdOf, saveWorkspaceRule, visibleWorkspaces, canSee, workspaceRule } from './people.js';
import { setPeople, startsIn, teamsOn, isPrivate, askWhoSees } from './teams.js';
import { checkColour, checkIcon, refreshLooks, WORKSPACE_COLOURS, WORKSPACE_ICONS } from './workspaces.js';
import { WORDS_FIRST } from './tasks.js';

const OPEN = "('needs_you', 'review', 'working', 'waiting')";
const UNDO_MS = 10 * 60_000;
export const DELETED_DAYS = 30;
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const some = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// The projects each workspace shows in the sidebar, in the order people put them, else A to Z.
export function sideProjects(db) {
  const out = new Map();
  for (const p of db.prepare(`SELECT id, brand_id, name, slug FROM projects WHERE status != 'finished' AND archived_at IS NULL AND name != '${OTHER}' ORDER BY sort IS NULL, sort, name COLLATE NOCASE`).all()) {
    if (!out.has(p.brand_id)) out.set(p.brand_id, []);
    out.get(p.brand_id).push(p);
  }
  return out;
}

// What was put away: archived workspaces and projects, and tasks deleted in the last 30 days.
export function putAway(db, user) {
  const all = !user || isAdmin(user);
  return {
    workspaces: all ? db.prepare('SELECT id, key, name, archived_at AS at FROM brands WHERE archived_at IS NOT NULL ORDER BY archived_at DESC').all() : [],
    projects: all ? db.prepare('SELECT p.id, p.name, p.archived_at AS at, b.name AS workspace FROM projects p JOIN brands b ON b.id = p.brand_id WHERE p.archived_at IS NOT NULL ORDER BY p.archived_at DESC').all() : [],
    tasks: db.prepare('SELECT * FROM tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC').all().filter((t) => all || ownerIdOf(db, t) === user.id).map((t) => ({ ref: t.ref, title: t.title, at: t.deleted_at })),
  };
}

export function createManage({ db, tasks }) {
  const undos = new Map();
  const admin = (user) => !user || isAdmin(user);
  const needAdmin = (user) => {
    if (!admin(user)) throw bad(teamsOn(db) ? 'Only a company owner can change this.' : 'Only an admin can change this.', 403);
  };
  const workspace = (id) => db.prepare('SELECT * FROM brands WHERE id = ?').get(Number(id)) || (() => { throw bad('That workspace has gone.', 404); })();
  const project = (id) => db.prepare('SELECT * FROM projects WHERE id = ?').get(Number(id)) || (() => { throw bad('That project has gone.', 404); })();
  const tag = (id) => db.prepare("SELECT * FROM tags WHERE id = ? AND kind != 'brand'").get(Number(id)) || (() => { throw bad('That tag has gone.', 404); })();
  // A task this person can see; mine = and may change (they lead it, or run the app).
  function task(user, ref, { mine = true } = {}) {
    const t = getTask(db, ref);
    if (!t || t.status === 'chat' || (user && !canSee(db, user, t))) throw bad('That task has gone.', 404);
    // Just sent from the Ask box: its intake is naming and filing it (ask.js), and would write over a change.
    if (t.sorting) throw bad('This is still being filed. Try again in a moment.');
    if (mine && !admin(user) && ownerIdOf(db, t) !== user.id) throw bad('Only the person leading a task changes it.', 403);
    return t;
  }
  // The workspaces this person can put work in.
  function places(user) {
    const live = db.prepare('SELECT b.id, b.key, b.name FROM brands b WHERE b.archived_at IS NULL ORDER BY b.sort, b.id').all();
    if (!user) return live;
    const ids = teamsOn(db) ? new Set(startsIn(db, user.id).map((t) => t.brand_id)) : visibleWorkspaces(db, user);
    return ids ? live.filter((b) => ids.has(b.id)) : live;
  }
  const mayPlace = (user, id) => {
    if (!places(user).some((b) => b.id === Number(id))) throw bad("You can't put work there.", 403);
  };

  const changed = (type) => {
    refreshLooks(db);
    tasks.changed?.();
    tasks.broadcast?.(type);
  };
  // Every change answers with a line for the toast and, when it can be taken back, an undo id.
  // After work changes workspace: who can now see it, when workspace access is on.
  const seenBy = (id) => (teamsOn(db) ? `. Seen by ${whoSees(db, id).words}` : '');
  function said(user, text, back = null, more = {}) {
    if (!back) return { ok: true, text, ...more };
    const id = crypto.randomUUID();
    undos.set(id, { by: user?.id ?? null, back, name: more.name || text });
    setTimeout(() => undos.delete(id), UNDO_MS).unref?.();
    return { ok: true, text, undo: id, ...more };
  }
  // The task a line opens when it is pressed: none once the task is deleted.
  const opens = (ref) => {
    const t = getTask(db, ref);
    return t && !t.deleted_at ? t.ref : '';
  };
  async function undo(user, id) {
    const u = undos.get(String(id || ''));
    if (!u || u.by !== (user?.id ?? null)) throw bad('That can no longer be undone.');
    if (u.kind === 'task' && u.ref) task(user, u.ref);
    else needAdmin(user);
    if ((u.set || []).some((x) => x.read() !== x.is)) throw bad('This has been changed again since, so that can no longer be undone.', 409);
    undos.delete(String(id));
    const more = (await u.back()) || {};
    changed('projects');
    return { ok: true, text: 'Undone', name: (u.kind === 'task' && getTask(db, u.ref)?.title) || u.name, ...(u.kind === 'task' ? { ref: opens(u.ref) } : {}), ...more };
  }
  // What a change set, read again before its undo: changed again since (by someone else, or on another
  // screen), putting the old values back would undo that too.
  let noting = null;
  const row = (table, id, cols) => {
    const read = () => db.prepare(`SELECT ${cols.join(', ')} FROM ${table} WHERE id = ?`).get(id);
    const r = read();
    noting?.push({ read: () => JSON.stringify(read() || null) });
    return () => db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => r[c]), id);
  };

  // --- Moving ------------------------------------------------------------------------------------
  // A task goes with its project: into that project's workspace too, keeping its own number and link.
  function moveHome(taskId, brandId) {
    const t = db.prepare('SELECT id, brand_id, goal_id FROM tasks WHERE id = ?').get(taskId);
    if (t.brand_id === brandId) return;
    const [from, to] = [brandTag(db, t.brand_id), brandTag(db, brandId)];
    const pos = db.prepare('SELECT pos FROM task_tags WHERE task_id = ? AND tag_id = ?').get(taskId, from.id)?.pos ?? 0;
    db.prepare('DELETE FROM task_tags WHERE task_id = ? AND tag_id IN (?, ?)').run(taskId, from.id, to.id);
    db.prepare('INSERT INTO task_tags (task_id, tag_id, pos) VALUES (?, ?, ?)').run(taskId, to.id, pos);
    // A goal of the workspace it left is not one of the new workspace's (the whole group's stays).
    const goal = t.goal_id > 0 ? db.prepare('SELECT brand_id FROM goals WHERE id = ?').get(t.goal_id) : null;
    db.prepare('UPDATE tasks SET brand_id = ?, goal_id = ? WHERE id = ?').run(brandId, goal && goal.brand_id === t.brand_id ? null : t.goal_id, taskId);
  }
  function placeOf(taskId) {
    const back = [row('tasks', taskId, ['brand_id', 'goal_id'])];
    const p = projectOf(db, 'task', taskId);
    const tags = db.prepare('SELECT tag_id, pos FROM task_tags WHERE task_id = ?').all(taskId);
    return () => {
      back[0]();
      if (p) fileInto(db, 'task', taskId, p);
      db.prepare('DELETE FROM task_tags WHERE task_id = ?').run(taskId);
      for (const x of tags) db.prepare('INSERT INTO task_tags (task_id, tag_id, pos) SELECT ?, id, ? FROM tags WHERE id = ?').run(taskId, x.pos, x.tag_id);
    };
  }

  // --- Names ---------------------------------------------------------------------------------------
  // The old name keeps working for the assistant, for searches and for old links.
  const withOld = (list, old, name) => [...list.filter((a) => a.toLowerCase() !== name.toLowerCase()), old].filter((a, i, all) => a.toLowerCase() !== name.toLowerCase() && all.findIndex((x) => x.toLowerCase() === a.toLowerCase()) === i);
  const clean = (s, what) => cleanTagName(s) || (() => { throw bad(`Give the ${what} a name.`); })();
  const taken = (name, selfId = 0) => {
    const o = findTag(db, name);
    if (o && o.id !== selfId) throw bad(`There is already something called ${o.name}.`);
  };
  function takenProject(brandId, name, selfId = 0) {
    const o = db.prepare('SELECT * FROM projects WHERE brand_id = ? AND name = ? COLLATE NOCASE AND id != ?').get(brandId, name, selfId);
    if (o) throw bad(`There is already a project called ${o.name}${o.archived_at ? ' in Archived and deleted' : o.status === 'finished' ? ' (finished)' : ''}.`);
  }

  const openWork = (sql, id) => db.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE t.status IN ${OPEN} AND ${notTest()} AND ${sql}`).get(id).n;
  function refuseBusy(name, open, routines) {
    if (!open && !routines) return;
    const what = [open && some(open, 'open task', 'open tasks'), routines && some(routines, 'routine', 'routines')].filter(Boolean).join(' and ');
    throw bad(`${name} still has ${what}. Finish or move ${open + routines === 1 ? 'it' : 'them'} first.`);
  }

  // --- What each menu does ---------------------------------------------------------------------------
  const DO = {
    workspace: {
      add(user, _, { value }) {
        needAdmin(user);
        const name = clean(value, 'workspace');
        taken(name);
        const t = ensureTag(db, name, 'brand');
        const unmark = markSet(db, 'workspace', t.brand_id, 'name', user?.id);
        // Teams on: closed, with whoever made it in it, and they say who else sees it next (whosees.js).
        if (user && teamsOn(db)) setPeople(db, t.brand_id, [user.id], user.id);
        const asks = !!user && askWhoSees(db, t.brand_id, user.id);
        return said(user, `${name} added`, () => {
          const used = db.prepare('SELECT (SELECT COUNT(*) FROM task_tags WHERE tag_id = ?) + (SELECT COUNT(*) FROM projects WHERE brand_id = ?) AS n').get(t.id, t.brand_id).n;
          if (used) throw bad(`${name} is in use now. Archive it from its menu instead.`);
          unmark();
          db.prepare('DELETE FROM teams WHERE brand_id = ?').run(t.brand_id);
          db.prepare('DELETE FROM tags WHERE id = ?').run(t.id);
          db.prepare('DELETE FROM brands WHERE id = ?').run(t.brand_id);
          return { go: '/' };
        }, { go: asks ? whoHref(t.brand_id) : `/w/${t.slug}` });
      },
      rename(user, id, { value }) {
        needAdmin(user);
        const w = workspace(id);
        const name = clean(value, 'workspace');
        const t = brandTag(db, w.id);
        if (name === w.name) return said(user, 'No change');
        taken(name, t.id);
        const back = [row('brands', w.id, ['name', 'aliases']), row('tags', t.id, ['name', 'slug'])];
        tagSet(db, { name: w.name, rename_to: name });
        setAliases(db, w.id, withOld(brandAliases(w), w.name, name));
        const unmark = markSet(db, 'workspace', w.id, 'name', user?.id);
        return said(user, `Renamed to ${name}`, () => {
          back.forEach((f) => f());
          unmark();
          return { go: `/w/${t.slug}`, from: `/w/${brandTag(db, w.id).slug}` };
        }, { go: `/w/${brandTag(db, w.id).slug}`, from: `/w/${t.slug}` });
      },
      look(user, id, { icon, colour }) {
        needAdmin(user);
        const w = workspace(id);
        const back = row('brands', w.id, ['icon', 'colour']);
        db.prepare('UPDATE brands SET icon = ?, colour = ? WHERE id = ?').run(icon == null ? w.icon : checkIcon(icon), colour == null ? w.colour : checkColour(colour), w.id);
        const unmark = markSet(db, 'workspace', w.id, 'look', user?.id);
        return said(user, `${w.name} changed`, () => { back(); unmark(); });
      },
      goes(user, id, { assign_to, default_owner, default_worker }) {
        needAdmin(user);
        const w = workspace(id);
        const back = row('brands', w.id, ['assign_to', 'default_owner_id', 'default_worker']);
        saveWorkspaceRule(db, w.id, { assign_to, default_owner: default_owner || '', default_worker: default_worker || '' });
        return said(user, `New tasks in ${w.name} changed`, () => void back());
      },
      archive(user, id) {
        needAdmin(user);
        const w = workspace(id);
        const routines = db.prepare('SELECT COUNT(DISTINCT tt.id) AS n FROM task_types tt JOIN type_tags y ON y.type_id = tt.id JOIN tags g ON g.id = y.tag_id WHERE g.brand_id = ? AND tt.enabled = 1').get(w.id).n;
        refuseBusy(w.name, openWork('t.brand_id = ?', w.id), routines);
        if (db.prepare('SELECT COUNT(*) AS n FROM brands WHERE archived_at IS NULL').get().n < 2) throw bad('This is your only workspace, so it stays.');
        db.prepare('UPDATE brands SET archived_at = ? WHERE id = ?').run(Date.now(), w.id);
        return said(user, `${w.name} archived`, () => void db.prepare('UPDATE brands SET archived_at = NULL WHERE id = ?').run(w.id), { gone: `/w/${brandTag(db, w.id).slug}` });
      },
      restore(user, id) {
        needAdmin(user);
        const w = workspace(id);
        db.prepare('UPDATE brands SET archived_at = NULL WHERE id = ?').run(w.id);
        return said(user, `${w.name} is back`);
      },
      order(user, _, { ids }) {
        needAdmin(user);
        const was = db.prepare('SELECT id, sort FROM brands ORDER BY sort, id').all();
        const want = [].concat(ids || []).map(Number).filter((x) => was.some((b) => b.id === x));
        // Any not on screen (archived) keep their place after the ones that are.
        const all = [...new Set([...want, ...was.map((b) => b.id)])];
        const set = db.prepare('UPDATE brands SET sort = ? WHERE id = ?');
        db.transaction(() => all.forEach((b, i) => set.run(i, b)))();
        return said(user, 'Order changed', () => was.forEach((b) => set.run(b.sort, b.id)));
      },
    },
    project: {
      add(user, _, { value, workspace: ws }) {
        needAdmin(user);
        const w = workspace(ws);
        const name = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
        if (!name) throw bad('Give the project a name.');
        takenProject(w.id, name);
        const p = ensureProject(db, name, w.id);
        const unmark = markSet(db, 'project', p.id, 'name', user?.id);
        return said(user, `${p.name} added`, () => {
          if (db.prepare('SELECT (SELECT COUNT(*) FROM task_projects x JOIN tasks t ON t.id = x.task_id WHERE x.project_id = ? AND t.status != \'chat\') + (SELECT COUNT(*) FROM type_projects WHERE project_id = ?) AS n').get(p.id, p.id).n) throw bad(`${p.name} is in use now. Archive it from its menu instead.`);
          unmark();
          // Its chat, if someone opened it meanwhile, stays with the workspace's other work.
          db.prepare('UPDATE task_projects SET project_id = ? WHERE project_id = ?').run(otherProject(db, w.id).id, p.id);
          db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
          return { go: `/w/${brandTag(db, w.id).slug}`, from: `/projects/${p.slug}` };
        }, { go: `/projects/${p.slug}` });
      },
      rename(user, id, { value }) {
        needAdmin(user);
        const p = project(id);
        const name = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 60).trim();
        if (!name) throw bad('Give the project a name.');
        if (name === p.name) return said(user, 'No change');
        if (p.name === OTHER || name.toLowerCase() === OTHER.toLowerCase()) throw bad(`${OTHER} is where one-off tasks go, so that name stays.`);
        takenProject(p.brand_id, name, p.id);
        const back = row('projects', p.id, ['name', 'slug', 'aliases']);
        const r = projectSet(db, { name: p.slug, rename_to: name });
        db.prepare('UPDATE projects SET aliases = ? WHERE id = ?').run(JSON.stringify(withOld(projectAliases(p), p.name, name)), p.id);
        const unmark = markSet(db, 'project', p.id, 'name', user?.id);
        return said(user, `Renamed to ${name}`, () => { back(); unmark(); return { go: `/projects/${p.slug}`, from: `/projects/${r.slug}` }; }, { go: `/projects/${r.slug}`, from: `/projects/${p.slug}` });
      },
      move(user, id, { value }) {
        needAdmin(user);
        const p = project(id);
        const w = workspace(value);
        if (w.archived_at) throw bad(`${w.name} is archived.`);
        if (w.id === p.brand_id) return said(user, 'No change');
        takenProject(w.id, p.name, p.id);
        const ids = db.prepare('SELECT task_id AS id FROM task_projects WHERE project_id = ?').all(p.id).map((t) => t.id);
        const types = db.prepare('SELECT type_id AS id FROM type_projects WHERE project_id = ?').all(p.id).map((t) => t.id);
        const back = [row('projects', p.id, ['brand_id', 'sort']), ...ids.map(placeOf)];
        const [from, to] = [brandTag(db, p.brand_id), brandTag(db, w.id)];
        const typeTags = types.map((t) => [t, db.prepare('SELECT tag_id, pos FROM type_tags WHERE type_id = ?').all(t)]);
        let unmark;
        db.transaction(() => {
          db.prepare('UPDATE projects SET brand_id = ?, sort = NULL WHERE id = ?').run(w.id, p.id);
          for (const t of ids) moveHome(t, w.id);
          for (const t of types) {
            db.prepare('DELETE FROM type_tags WHERE type_id = ? AND tag_id = ?').run(t, from.id);
            addTags(db, 'type', t, [to]);
          }
          unmark = markSet(db, 'project', p.id, 'workspace', user?.id);
        })();
        return said(user, `Moved to ${w.name}${seenBy(w.id)}`, () => db.transaction(() => {
          back.forEach((f) => f());
          for (const [t, list] of typeTags) {
            db.prepare('DELETE FROM type_tags WHERE type_id = ?').run(t);
            for (const x of list) db.prepare('INSERT INTO type_tags (type_id, tag_id, pos) VALUES (?, ?, ?)').run(t, x.tag_id, x.pos);
          }
          unmark();
        })());
      },
      archive(user, id) {
        needAdmin(user);
        const p = project(id);
        if (p.name === OTHER) throw bad(`${OTHER} is where one-off tasks go, so it stays.`);
        refuseBusy(p.name, openWork('t.id IN (SELECT task_id FROM task_projects WHERE project_id = ?)', p.id), db.prepare('SELECT COUNT(*) AS n FROM type_projects y JOIN task_types tt ON tt.id = y.type_id WHERE y.project_id = ? AND tt.enabled = 1').get(p.id).n);
        db.prepare('UPDATE projects SET archived_at = ? WHERE id = ?').run(Date.now(), p.id);
        return said(user, `${p.name} archived`, () => void db.prepare('UPDATE projects SET archived_at = NULL WHERE id = ?').run(p.id), { gone: `/projects/${p.slug}` });
      },
      restore(user, id) {
        needAdmin(user);
        const p = project(id);
        db.prepare('UPDATE projects SET archived_at = NULL WHERE id = ?').run(p.id);
        db.prepare('UPDATE brands SET archived_at = NULL WHERE id = ?').run(p.brand_id);
        return said(user, `${p.name} is back`);
      },
      order(user, _, { ids }) {
        needAdmin(user);
        const list = [].concat(ids || []).map(Number).filter(Number.isInteger);
        const was = list.map((x) => row('projects', project(x).id, ['sort']));
        const set = db.prepare('UPDATE projects SET sort = ? WHERE id = ?');
        db.transaction(() => list.forEach((x, i) => set.run(i, x)))();
        return said(user, 'Order changed', () => was.forEach((f) => f()));
      },
    },
    tag: {
      rename(user, id, { value }) {
        needAdmin(user);
        const t = tag(id);
        const name = clean(value, 'tag');
        if (name === t.name) return said(user, 'No change');
        taken(name, t.id);
        const back = row('tags', t.id, ['name', 'slug']);
        db.prepare('UPDATE tags SET name = ?, slug = ? WHERE id = ?').run(name, uniqueTagSlug(db, name, t.id), t.id);
        const unmark = markSet(db, 'tag', t.id, 'name', user?.id);
        return said(user, `Renamed to ${name}`, () => { back(); unmark(); });
      },
      delete(user, id) {
        needAdmin(user);
        const t = tag(id);
        const links = ['task_tags', 'type_tags', 'project_link_tags'].map((table) => [table, db.prepare(`SELECT * FROM ${table} WHERE tag_id = ?`).all(t.id)]);
        db.transaction(() => {
          for (const [table] of links) db.prepare(`DELETE FROM ${table} WHERE tag_id = ?`).run(t.id);
          db.prepare('DELETE FROM tags WHERE id = ?').run(t.id);
        })();
        const put = (table, r) => db.prepare(`INSERT OR IGNORE INTO ${table} (${Object.keys(r).join(', ')}) VALUES (${Object.keys(r).map(() => '?').join(', ')})`).run(...Object.values(r));
        return said(user, `${t.name} deleted`, () => db.transaction(() => {
          taken(t.name);
          put('tags', t);
          for (const [table, rows] of links) for (const r of rows) if (!r.task_id || db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(r.task_id)) put(table, r);
        })());
      },
    },
    task: {
      async add(user, _, { value, project: pid, worker }) {
        const p = project(pid);
        mayPlace(user, p.brand_id);
        const title = String(value || '').trim();
        if (!title) throw bad('Say what needs doing.');
        const r = await tasks.create({ brand: brandTag(db, p.brand_id).name, title, brief: title, request: title, worker: worker || null, by: user || null, owner: user ? String(user.id) : null });
        const t = getTask(db, r.ref);
        fileInto(db, 'task', t.id, p);
        const unmark = markSet(db, 'task', t.id, 'project', user?.id);
        return said(user, 'Task added', () => { unmark(); tasks.remove(r.ref); }, { ref: r.ref });
      },
      rename(user, ref, { value }) {
        const t = task(user, ref);
        const title = String(value || '').replace(/\s+/g, ' ').trim();
        if (!title) throw bad('Give the task a name.');
        if (title === t.title) return said(user, 'No change');
        tasks.rename(t.ref, title);
        const unmark = markSet(db, 'task', t.id, 'name', user?.id);
        row('tasks', t.id, ['title']);
        return said(user, 'Renamed', () => { tasks.rename(t.ref, t.title); unmark(); });
      },
      // value: a project's id, or w<workspace id> for that workspace's Other. create: a new project's name.
      move(user, ref, { value, create }) {
        const t = task(user, ref);
        let p;
        let made = null;
        if (create) {
          needAdmin(user);
          made = DO.project.add(user, null, { value: create, workspace: t.brand_id });
          p = db.prepare('SELECT * FROM projects WHERE slug = ?').get(made.go.replace('/projects/', ''));
        } else p = /^w\d+$/.test(String(value)) ? otherProject(db, workspace(String(value).slice(1)).id) : project(value);
        mayPlace(user, p.brand_id);
        if (p.archived_at) throw bad(`${p.name} is archived.`);
        if (projectOf(db, 'task', t.id)?.id === p.id) return said(user, 'No change');
        const back = placeOf(t.id);
        let unmark;
        db.transaction(() => {
          moveHome(t.id, p.brand_id);
          fileInto(db, 'task', t.id, p);
          unmark = markSet(db, 'task', t.id, 'project', user?.id);
        })();
        tasks.touched(t.id);
        const name = p.name === OTHER ? workspace(p.brand_id).name : p.name;
        return said(user, `Moved to ${name}${p.brand_id === t.brand_id || isPrivate(db, t.id) ? '' : seenBy(p.brand_id)}`, async () => {
          db.transaction(back)();
          unmark();
          tasks.touched(t.id);
          if (made) await undos.get(made.undo)?.back();
        });
      },
      tag(user, ref, { value, on, create }) {
        const t = task(user, ref);
        let g;
        if (create) {
          needAdmin(user);
          const name = clean(create, 'tag');
          taken(name);
          g = ensureTag(db, name, 'work');
        } else g = tag(value);
        const had = !!db.prepare('SELECT 1 FROM task_tags WHERE task_id = ? AND tag_id = ?').get(t.id, g.id);
        const want = create ? true : on == null ? !had : !!on;
        const put = (yes) => (yes ? addTags(db, 'task', t.id, [g]) : db.prepare('DELETE FROM task_tags WHERE task_id = ? AND tag_id = ?').run(t.id, g.id));
        put(want);
        const unmark = markSet(db, 'task', t.id, `tag:${g.id}`, user?.id);
        tasks.touched(t.id);
        return said(user, want ? `Tagged ${g.name}` : `${g.name} taken off`, () => {
          put(had);
          unmark();
          if (create && !db.prepare('SELECT 1 FROM task_tags WHERE tag_id = ?').get(g.id)) db.prepare('DELETE FROM tags WHERE id = ?').run(g.id);
          tasks.touched(t.id);
        });
      },
      priority(user, ref, { value }) {
        needAdmin(user);
        const t = task(user, ref);
        tasks.setPriority(t.ref, value);
        row('tasks', t.id, ['priority']);
        return said(user, `Priority ${value}`, () => void tasks.setPriority(t.ref, t.priority));
      },
      done(user, ref) {
        const t = task(user, ref);
        const back = tasks.finish(t.ref);
        if (!back) return said(user, WORDS_FIRST['Mark as done']);
        return said(user, 'Marked as done', back);
      },
      pause(user, ref) {
        needAdmin(user);
        const t = task(user, ref);
        tasks.pause(t.ref, {});
        return said(user, 'Paused', () => void tasks.resumeTask(t.ref));
      },
      async resume(user, ref) {
        needAdmin(user);
        const t = task(user, ref);
        await tasks.resumeTask(t.ref);
        return said(user, 'Carrying on');
      },
      delete(user, ref) {
        const t = task(user, ref);
        tasks.remove(t.ref);
        return said(user, 'Task deleted', () => tasks.restore(t.ref), { gone: `/t/${t.ref}` });
      },
      async restore(user, ref) {
        const t = task(user, ref);
        await tasks.restore(t.ref);
        return said(user, 'Task is back', null, { go: `/t/${t.ref}` });
      },
    },
  };

  // Every change by name, e.g. task.rename: only what is listed above can be asked for.
  const CHANGES = new Map(Object.entries(DO).flatMap(([kind, list]) => Object.entries(list).map(([name, fn]) => [`${kind}.${name}`, fn])));
  async function act(user, { m, do: what, ...args } = {}) {
    const [kind, ...rest] = String(m || '').split(':');
    const fn = CHANGES.get(`${kind}.${what}`);
    if (typeof fn !== 'function') throw bad('Reload the page and try again.');
    if (kind === 'task' && what !== 'add' && what !== 'restore' && getTask(db, rest.join(':'))?.deleted_at) throw bad('That task was deleted.', 404);
    const set = [];
    noting = set;
    let going;
    try {
      going = fn(user, rest.join(':'), args);
    } finally {
      noting = null;
    }
    const r = await going;
    const u = r.undo && undos.get(r.undo);
    // A task's line says which task (its name as it now is). The others have it in their words.
    const ref = kind === 'task' ? r.ref || rest.join(':') : null;
    if (ref) Object.assign(r, { name: getTask(db, ref)?.title || '', ref: opens(ref) });
    if (u) Object.assign(u, { name: r.name || r.text, kind, ref, set: set.map((x) => ({ ...x, is: x.read() })) });
    changed(kind === 'task' ? 'task' : kind === 'project' ? 'projects' : 'tags');
    return r;
  }

  // A change made by its own button elsewhere on the page (Approve): the same line, with the same Undo.
  function offer(user, ref, text, back) {
    const r = said(user, text, back, { name: getTask(db, ref)?.title || '', ref: opens(ref) });
    Object.assign(undos.get(r.undo), { kind: 'task', ref });
    return r;
  }

  // --- The menu for one thing -----------------------------------------------------------------------
  const projectChoices = (user) => {
    const by = sideProjects(db);
    return places(user).map((b) => ({ id: b.id, key: b.key, name: b.name, projects: (by.get(b.id) || []).map((p) => ({ id: p.id, name: p.name })) }));
  };
  const item = (d, text, icon, more = {}) => ({ do: d, text, icon, ...more });
  function menu(user, m) {
    const [kind, ...rest] = String(m || '').split(':');
    const id = rest.join(':');
    if (kind === 'task') {
      const t = task(user, id);
      const all = admin(user);
      const p = projectOf(db, 'task', t.id);
      const on = new Set(db.prepare('SELECT tag_id FROM task_tags WHERE task_id = ?').all(t.id).map((x) => x.tag_id));
      return {
        name: t.title,
        items: [
          item('rename', 'Rename', 'pen'),
          item('move', 'Move to a project', 'move'),
          item('tags', 'Tags', 'tag'),
          ...(all && t.status !== 'done' ? [item('priority', 'Priority', 'flag', { k: tasks.priorityLabel(t) || 'Normal' })] : []),
          '-',
          ...(t.status !== 'done' ? [item('done', 'Mark as done', 'done')] : []),
          ...(all && t.status !== 'done' ? [t.paused_at ? item('resume', 'Resume', 'play') : item('pause', 'Pause', 'pause')] : []),
          item('delete', 'Delete', 'bin', { bad: true }),
        ],
        priority: t.priority || 'normal',
        project: p?.name === OTHER ? `w${p.brand_id}` : p?.id ?? null,
        open: all && p && p.name !== OTHER ? { name: p.name, href: `/projects/${p.slug}` } : null,
        workspace: t.brand_id,
        workspaces: projectChoices(user),
        tags: tagList(db).filter((g) => g.kind === 'work').map((g) => ({ id: g.id, name: g.name, on: on.has(g.id) })),
        create: all,
      };
    }
    needAdmin(user);
    if (kind === 'workspace') {
      const w = workspace(id);
      const people = listPeople(db);
      const agents = listAgents(db);
      return {
        name: w.name,
        items: [item('rename', 'Rename', 'pen'), item('look', 'Icon and colour', 'look'), item('project', 'New project', 'plus'), ...(people.length + agents.length > 2 ? [item('goes', 'Who new tasks go to', 'who')] : []), '-', item('archive', 'Archive', 'box')],
        icon: w.icon || '',
        colour: w.colour || '',
        icons: WORKSPACE_ICONS,
        colours: WORKSPACE_COLOURS,
        goes: workspaceRule(db, w.id),
        people: people.map((p) => ({ id: p.id, name: p.label, owner: !!p.is_owner })),
        agents: agents.map((a) => ({ id: a.id, name: a.name })),
      };
    }
    if (kind === 'project') {
      const p = project(id);
      if (p.name === OTHER) return { name: p.name, items: [] };
      return { name: p.name, items: [item('rename', 'Rename', 'pen'), item('place', 'Move to a workspace', 'move'), '-', item('archive', 'Archive', 'box')], workspace: p.brand_id, workspaces: places(user).map((b) => ({ id: b.id, key: b.key, name: b.name, ...(teamsOn(db) ? { sees: whoSees(db, b.id) } : {}) })) };
    }
    if (kind === 'tag') {
      const t = tag(id);
      return { name: t.name, items: [item('rename', 'Rename', 'pen'), '-', item('delete', 'Delete', 'bin', { bad: true })] };
    }
    throw bad('Reload the page and try again.');
  }

  return { act, menu, offer, undo };
}
