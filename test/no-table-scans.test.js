// Every lookup by a value on a table that grows uses an index, never a scan.
// An earlier test pinned a hand-picked list of page lookups to their indexes; a lookup not on the list
// ("which task owns this session?") kept scanning every task (~11 ms at 9k wide rows), and the usage
// sync ran it thousands of times a pass, holding the server's only thread for 5-13 s every two
// minutes. This reads every literal statement in src/ instead, so a new unindexed lookup fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/db.js';
import { setupRuns } from '../src/runs.js';
import { setupTokenUse } from '../src/tokens.js';
import { setupLater } from '../src/later.js';
import { setupHeldYes } from '../src/heldyes.js';
import { setupProjects } from '../src/projects.js';
import { setupStrategy } from '../src/strategy.js';
import { setupVoiceSends } from '../src/voicesend.js';
import { APP_FEEDBACK_SCHEMA } from '../src/appfeedback.js';
import { HELP_SCHEMA } from '../src/help.js';
import { createLinkNames } from '../src/linknames.js';
import { migrateCalls } from '../src/voice.js';
import { setupSearch } from '../src/search.js';
import { createSignInAsks } from '../src/signinasks.js';
import { setupFirstSteps } from '../src/firststeps.js';
import { createSkillFiles } from '../src/skillfiles.js';
import { setupSystems } from '../src/clientsystems.js';
import { setupWhatsApp } from '../src/whatsapp.js';
import { setupCards } from '../src/connectcards.js';
import { setupSites } from '../src/sites.js';

const SRC = new URL('../src/', import.meta.url);

// Tables that grow with use (one or more rows per task, run, session, call or file).
const GROWING = ['tasks', 'task_runs', 'workers', 'notes', 'questions', 'question_sets', 'asks', 'subagent_ids', 'files', 'runs', 'cron_runs',
  'step_labels', 'token_calls', 'token_sessions', 'token_daily', 'usage_days', 'routine_outcomes', 'decisions', 'error_events', 'waiting_log',
  'queued', 'sent_now', 'grants', 'urgent_asks', 'key_asks', 'task_tags', 'task_projects', 'later', 'held_yes', 'calls', 'call_lines', 'voice_sends', 'help_reports', 'shown_log', 'spells', 'estimates'];

// Statements that knowingly read the whole table, each with why that is fine.
const ALLOWED = new Map([
  ['SELECT COUNT(*) AS n FROM tasks WHERE brand_id = ?', 'deleting a brand: owner action, rare'],
  ['SELECT * FROM tasks WHERE recent_files LIKE ?', 'LIKE on a JSON list cannot use an index; a file opened from a strip, rare'],
  ['SELECT answer FROM questions WHERE answer LIKE ?', 'LIKE cannot use an index; one look when a file is first shown'],
  ['SELECT * FROM voice_sends WHERE status = \'sent\' AND follow LIKE ?', 'a dozen rows ever'],
  ['DELETE FROM brands WHERE id = ?', 'deleting a brand checks no task uses it: owner action, rare'],
]);
// Bulk passes over recent rows that knowingly read the table once per sync (not one lookup per row).
const ALLOWED_AT = new Map([
  ['runs.js', ['SELECT r.session_id, r.agent, r.source, r.parent_id', 'owners of recent runs, one pass per runs sync']],
  ['runtasks.js', ['FROM runs r', 'routine runs in a window, one pass per sync']],
]);
const allowed = (sql, at) => ALLOWED.has(sql) || sql.includes('LIKE ?') && /questions|recent_files/.test(sql)
  || (ALLOWED_AT.has(at.split(':')[0]) && sql.includes(ALLOWED_AT.get(at.split(':')[0])[0]));

function literalStatements() {
  const out = [];
  for (const f of fs.readdirSync(SRC).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(new URL(f, SRC), 'utf8');
    const re = /\bprepare\(\s*(`[^`]*`|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/g;
    let m;
    while ((m = re.exec(src))) {
      let sql = m[1];
      if (sql[0] === '`' && sql.includes('${')) continue; // built at run time: not checked here
      sql = sql.slice(1, -1).replace(/\\'/g, "'").replace(/\\"/g, '"');
      // A lookup by a value (col = ?). Time-window sweeps (col <= ?) and bulk passes are another class.
      if (!/^\s*(SELECT|UPDATE|DELETE|WITH)\b/i.test(sql) || !/[\w.]+\s*=\s*\?/.test(sql)) continue;
      out.push({ sql: sql.replace(/\s+/g, ' ').trim(), at: `${f}:${src.slice(0, m.index).split('\n').length}` });
    }
  }
  return out;
}

test('every lookup by a value on a growing table uses an index (no full scans)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-scan-'));
  const db = openDb(path.join(dir, 'db.sqlite'));
  try {
    for (const setup of [setupRuns, setupTokenUse, setupLater, setupHeldYes, setupProjects, setupStrategy, setupVoiceSends, migrateCalls, setupSearch]) setup(db);
    db.exec(APP_FEEDBACK_SCHEMA);
    db.exec(HELP_SCHEMA);
    createLinkNames({ db, log: { log() {}, error() {} } });
    createSignInAsks({ db });
    setupFirstSteps(db);
    setupSystems(db);
    setupWhatsApp(db);
    setupCards(db);
    setupSites(db);
    createSkillFiles({ db, dir, files: null });
    const statements = literalStatements();
    assert.ok(statements.length > 100, `found only ${statements.length} statements: the source reader is broken`);
    const scans = [];
    const unknown = [];
    for (const { sql, at } of statements) {
      let plan;
      try {
        plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array((sql.match(/\?/g) || []).length).fill(null)).map((r) => r.detail);
      } catch (e) {
        unknown.push(`${at} ${e.message}`);
        continue;
      }
      for (const d of plan) {
        const t = d.match(/^SCAN (\w+)(?: AS \w+)?(?: USING (?:COVERING )?INDEX \w+)?$/);
        if (!t) continue;
        // "SCAN r" names an alias: find its table in the statement.
        const alias = t[1];
        const table = GROWING.includes(alias) ? alias : sql.match(new RegExp(`\\b(?:FROM|JOIN)\\s+(\\w+)\\s+(?:AS\\s+)?${alias}\\b`, 'i'))?.[1];
        if (table && GROWING.includes(table) && !allowed(sql, at)) scans.push(`${at} ${d}: ${sql.slice(0, 160)}`);
      }
    }
    assert.deepEqual(scans, [], `lookups that scan a growing table (add an index, or ALLOWED with why):\n${scans.join('\n')}`);
    // A statement on a table this test didn't create is unchecked: create it above.
    const missing = unknown.filter((u) => /no such table/.test(u));
    assert.deepEqual(missing, [], `statements on tables this test does not set up:\n${missing.join('\n')}`);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
