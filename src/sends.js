// How an owner's message reached the assistant, shown on the message itself afterwards:
//   Send now into a going run  -> "Sent now 17:27 · the assistant read it at 17:29" (it sits where it was read)
//   Send now after the run had ended (or it ended, or was cut short, before reading it)
//                              -> "Sent now · the run had ended, so this started a new one"
//   Send later                 -> "Sent later, as scheduled for 18:00"
// A message the composer sent straight away needs no label: that is the normal case.
//
// Where each fact lives: when Send now was pressed and what it did, in sent_now (nothing else keeps
// it once the queued row is cleared); when it was read, in the session transcript (the steer row's
// own time); a scheduled message, in the later table. Nothing is copied between them.
import { names } from './names.js';
import { queuedParts } from './timeline.js';
import { hm, stamp } from '../public/when.js';

const key = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// How long after the record a message can be seen and still be that message: words pushed into a
// going run are read when its current step finishes (that step can be long); one that starts a run
// starts it within minutes. The stored transcript's clock and ours differ by a little (SLACK).
const STEER_WINDOW = 7 * 86400_000;
const RUN_WINDOW = 30 * 60_000;
const SLACK = 15_000;

export function sendsFor(db, taskId) {
  const nows = db.prepare('SELECT * FROM sent_now WHERE task_id = ? ORDER BY sent_at').all(taskId);
  let laters = [];
  try {
    laters = db
      .prepare("SELECT id, text, due_at, fired_at FROM later WHERE kind = 'message' AND task_id = ? AND status IN ('sent', 'sending') ORDER BY fired_at")
      .all(taskId)
      .map((r) => ({ ...r, sent_at: r.fired_at || r.due_at }));
  } catch {
    // Send later not set up (its table is made by later.js)
  }
  return { nows, laters };
}

// The record behind a message: the newest one sent before it was seen, whose words it holds.
function find(list, text, ts, used, window) {
  const k = key(text);
  if (!k) return null;
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (used.has(r)) continue;
    if (ts && (r.sent_at > ts + SLACK || ts - r.sent_at > window)) continue;
    const w = key(queuedParts(r.text).words);
    if (w && k.includes(w)) return r;
  }
  return null;
}

// The label for one owner message: { text, readAt } or null. steer: it reached a going turn
// (Hermes' out-of-band row), so ts is when the assistant read it.
export function sendNote({ text, ts, steer }, { nows = [], laters = [] } = {}, used = new Set()) {
  const A = names.assistant;
  if (steer) {
    const r = find(nows.filter((n) => n.how === 'steer'), text, ts, used, STEER_WINDOW);
    if (r) used.add(r);
    const sent = r && hm(r.sent_at) !== hm(ts) ? ` ${hm(r.sent_at)}` : '';
    return { text: `Sent now${sent} · ${A} read it at ${hm(ts)}`, readAt: ts };
  }
  const n = find(nows.filter((x) => x.how === 'new_run'), text, ts, used, RUN_WINDOW);
  if (n) {
    used.add(n);
    return { text: 'Sent now · the run had ended, so this started a new one' };
  }
  const l = find(laters, text, ts, used, RUN_WINDOW);
  if (l) {
    used.add(l);
    return { text: `Sent later, as scheduled for ${stamp(l.due_at, { time: true })}` };
  }
  return null;
}

// Labels every owner message in a thread's items, in order (each record labels one message).
export function labelSends(items, sends) {
  const used = new Set();
  for (const it of items) {
    if (it.kind !== 'owner' || it.brief) continue;
    const note = sendNote(it, sends, used);
    if (note) it.sent = note;
  }
  return items;
}
