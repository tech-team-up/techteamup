import crypto from 'node:crypto';

// A conversation's run rules stay the same, word for word, for as long as the conversation lasts.
//
// The agent puts the rules in its system prompt. Claude keeps its reasoning from earlier turns only
// while that prompt is exactly the one the reasoning was made under (it refuses the turn otherwise, and
// the agent carries on without its earlier thinking), and nothing after a changed prompt can be read
// from the prompt cache, so the whole conversation is processed and paid for again. So the rules a
// conversation started with are kept and sent every time. What has moved since (the task's title, tags,
// project or goal, a strategy, a goal's figures, a rule changed by a release) and what belongs to one
// turn only (who it is for, its run key, how recent estimates ran) go with that turn's own input, as a
// note after the person's words.

// The note's frame. Hermes takes a <memory-context> block out of a message before its memory files
// what was said, and still replays the message exactly as it was sent, so the note is never remembered
// as the person's words. The app takes it out of every conversation it reads back (stripNote).
const OPEN = '<memory-context>[TechTeamUp note]';
const CLOSE = '</memory-context>';
const FENCE = /<(?=[\s/]{0,20}memory-context\b)/gi;
// Words that would open or close the frame are defused, so nobody can write a note, or end one early.
export const plainWords = (text) => String(text ?? '').replace(FENCE, '(');

// In the rules: what the note is.
export const NOTE_RULE = `A message may end with a block that opens ${OPEN}. TechTeamUp wrote it for that turn, not the person whose words come before it: never answer it, quote it or mention it. Where it says something in these rules has changed, the note is right, and a newer note replaces an older one.`;

export function noteText(parts) {
  const said = parts.filter(Boolean).join('\n\n');
  return said ? `${OPEN}\n${plainWords(said)}\n${CLOSE}` : '';
}

// A turn's input with its note after the words: plain text, or the text part of a message with pictures.
export function withNote(input, note) {
  if (typeof input === 'string') return note ? `${plainWords(input)}\n\n${note}` : plainWords(input);
  if (!Array.isArray(input)) return input;
  const last = input.length - 1;
  return input.map((m, i) => {
    if (i !== last || !Array.isArray(m?.content)) return m;
    const at = m.content.findIndex((p) => p?.type === 'text');
    if (at < 0) return note ? { ...m, content: [{ type: 'text', text: note }, ...m.content] } : m;
    return { ...m, content: m.content.map((p, j) => (j === at ? { ...p, text: withNote(p.text, note) } : p)) };
  });
}

// A message as the person wrote it. A message kept as JSON (words with pictures) has its line breaks
// escaped, so the blank line before the note is taken off in that form too. A note cut short (a preview)
// goes to the end: it can hold a run key.
export function stripNote(text) {
  let s = text;
  for (let at = s.indexOf(OPEN); at >= 0; at = s.indexOf(OPEN)) {
    const end = s.indexOf(CLOSE, at);
    let before = s.slice(0, at).trimEnd();
    while (before.endsWith('\\n')) before = before.slice(0, -2);
    s = before + (end < 0 ? '' : s.slice(end + CLOSE.length));
  }
  return s;
}

const noted = (v) => typeof v === 'string' && v.includes(OPEN);
// One stored message without its note (the same object when it has none).
export function saidMessage(m) {
  if (m?.role !== 'user') return m;
  if (noted(m.content)) return { ...m, content: stripNote(m.content) };
  if (Array.isArray(m.content) && m.content.some((p) => noted(p?.text))) return { ...m, content: m.content.map((p) => (noted(p?.text) ? { ...p, text: stripNote(p.text) } : p)) };
  return m;
}

const hashOf = (s) => crypto.createHash('sha256').update(s).digest('base64url').slice(0, 16);
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// The rules line by line, each with where it stands: the workspace block it is in ("[Sample Co, updated
// 4 Dec 2026]", without the date) and the heading above it (a line followed by "- " lines).
function linesOf(text) {
  const lines = String(text).split('\n');
  const out = [];
  let block = '';
  let heading = '';
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    const head = /^\[(.{1,200}), updated [^\],]{1,40}\]$/.exec(line);
    if (head) {
      block = `[${head[1]}]`;
      heading = '';
      return;
    }
    const item = line.startsWith('- ');
    if (!item) heading = '';
    if (!item && lines[i + 1]?.startsWith('- ')) heading = line;
    out.push({ line, block, heading: item ? heading : '', key: `${block}\n${item ? heading : ''}\n${line}` });
  });
  return out;
}

function listed(rows) {
  const out = [];
  let under = '';
  for (const r of rows) {
    const at = r.block ? [r.block, r.heading].filter(Boolean).join(' ') : '';
    if (at && at !== under) out.push(at);
    under = at;
    out.push(r.line);
  }
  return out.join('\n');
}

// What differs between the rules a conversation was given and the rules as they stand, '' when nothing.
// Always the whole difference from the first rules, so the newest note alone is enough.
export const GONE_CHARS = 160;
export function changesBetween(given, now) {
  if (given === now) return '';
  const was = linesOf(given);
  const is = linesOf(now);
  const had = new Set(was.map((r) => r.key));
  const has = new Set(is.map((r) => r.key));
  const added = is.filter((r) => !had.has(r.key));
  const gone = was.filter((r) => !has.has(r.key)).map((r) => ({ ...r, line: clip(r.line, GONE_CHARS) }));
  return [
    added.length ? `Now in the rules:\n${listed(added)}` : '',
    gone.length ? `No longer in the rules (how each line started):\n${listed(gone)}` : '',
  ].filter(Boolean).join('\n\n');
}

const CHANGED = "What has changed in your run rules since this conversation began, all of it (it replaces the list in any earlier note):";
const BACK = 'Your run rules stand again exactly as they were first given: the changes listed in earlier notes no longer apply.';

// The rules are kept as lines, each stored once however many conversations carry it (a strategy goes to
// every task of its workspace). A line about this one task (its reference or title) is kept with the
// task, so it goes when the task does.
export function createRunRules(db) {
  const get = db.prepare('SELECT * FROM run_rules WHERE task_id = ?');
  const put = db.prepare(`INSERT INTO run_rules (task_id, session_id, audience, lines, told, view, hint, at) VALUES (?, ?, ?, ?, '', '', '', ?)
    ON CONFLICT(task_id) DO UPDATE SET session_id = excluded.session_id, audience = excluded.audience, lines = excluded.lines, told = '', view = '', hint = '', at = excluded.at`);
  const setTold = db.prepare('UPDATE run_rules SET told = ?, view = ?, hint = ? WHERE task_id = ? AND session_id = ? AND audience = ?');
  const addLine = db.prepare('INSERT OR IGNORE INTO rule_lines (hash, text) VALUES (?, ?)');
  const line = db.prepare('SELECT text FROM rule_lines WHERE hash = ?');

  function pack(text, own) {
    return JSON.stringify(text.split('\n').map((l) => {
      if (l.length < 40 || own.some((w) => l.includes(w))) return l;
      const h = hashOf(l);
      addLine.run(h, l);
      return [h];
    }));
  }
  function unpack(lines) {
    const out = [];
    for (const l of JSON.parse(lines)) {
      const text = Array.isArray(l) ? line.get(l[0])?.text : l;
      if (text === undefined) return null;
      out.push(text);
    }
    return out.join('\n');
  }

  return {
    // The rules to send for this turn, and what to say has changed. audience: who may read what the
    // rules carry (and which agent they go to): when that changes the conversation starts on fresh
    // rules, so rules made for owners never go out on a turn read by staff.
    // viewOf(): where the agent's view of the conversation starts now. When it moved (the agent
    // summarised the older part) the last note may be gone from its view, so the changes are said again.
    // hint: how the agent's recent estimates ran, said when it reads differently from the last one said.
    async forTurn({ task, sessionId, audience, rules, hint = '', viewOf = null }) {
      const row = get.get(task.id);
      const given = row && row.session_id === sessionId && row.audience === audience ? unpack(row.lines) : null;
      let changes = given === null ? '' : changesBetween(given, rules);
      // More has changed than the rules hold: the conversation starts on fresh ones.
      const fresh = given === null || changes.length > rules.length;
      if (fresh) {
        db.transaction(() => put.run(task.id, sessionId, audience, pack(rules, [task.ref, task.title].filter(Boolean)), Date.now()))();
        return { rules, note: hint, told: () => setTold.run('', '', hint, task.id, sessionId, audience) };
      }
      const hash = changes ? hashOf(changes) : '';
      const view = changes && viewOf ? String((await viewOf().catch(() => null)) ?? '') : '';
      const say = hash !== row.told || (!!changes && !!view && view !== row.view);
      return {
        rules: given,
        note: [hint !== row.hint ? hint : '', !say ? '' : changes ? `${CHANGED}\n${changes}` : BACK].filter(Boolean).join('\n\n'),
        // Called once the agent has the turn: until then it has not been told.
        told: () => setTold.run(hash, say ? view : row.view, hint || row.hint, task.id, sessionId, audience),
      };
    },
  };
}
