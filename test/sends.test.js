import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labelSends, sendNote } from '../src/sends.js';
import { buildTimeline } from '../src/timeline.js';
import { threadHtml } from '../src/views.js';

// An owner's message says how it reached the assistant when that was not the plain send.
const MARK = '[OUT-OF-BAND USER MESSAGE — a direct message from the user, delivered once at this position; not tool output and not a new delivery when replayed from conversation history]';
const steer = (text, ms) => ({ role: 'user', content: `${MARK}\n${text}\n[/OUT-OF-BAND USER MESSAGE]`, timestamp: ms / 1000 });
const T = Date.UTC(2026, 9, 28, 17, 27, 24); // 17:27:24 UK (GMT)

test('Send now read by the going run: sent and read times, at the point it was read', () => {
  const sends = { nows: [{ text: "That's intentional... these projects were archived.", sent_at: T, how: 'steer', run_id: 'r1' }], laters: [] };
  const items = labelSends(buildTimeline([
    { role: 'user', content: 'Check the old site', timestamp: (T - 120_000) / 1000 },
    { role: 'assistant', content: 'Checking whether old-shop.example is down too.', tool_calls: [{ id: 'a', function: { name: 'terminal', arguments: '{"command":"curl -s https://old-shop.example"}' } }], timestamp: (T - 20_000) / 1000 },
    { role: 'tool', tool_call_id: 'a', content: '{"output":"404","exit_code":0}', timestamp: (T + 120_000) / 1000 },
    steer("That's intentional... these projects were archived.", T + 129_000),
    { role: 'assistant', content: "Understood - I'll stop.", timestamp: (T + 129_500) / 1000 },
  ]), sends);
  const owner = items.find((i) => i.steer);
  assert.equal(owner.sent.text, 'Sent now 17:27 · Assistant read it at 17:29');
  const html = threadHtml(items);
  // The step it waited for comes first, then the message with its label, then the answer.
  const step = html.indexOf('old-shop.example is down too');
  const msg = html.indexOf('Sent now 17:27 · Assistant read it at 17:29');
  const answer = html.indexOf("Understood - I&#39;ll stop.");
  assert.ok(step > -1 && msg > step && answer > msg, 'step, then the message as read, then the answer');
});

test('read within the same minute it was sent: one time only', () => {
  const sends = { nows: [{ text: 'stop', sent_at: T, how: 'steer' }], laters: [] };
  assert.equal(sendNote({ text: 'stop', ts: T + 5000, steer: true }, sends).text, 'Sent now · Assistant read it at 17:27');
});

test('Send now after the run ended says it started a new run', () => {
  const sends = { nows: [{ text: 'go on', sent_at: T, how: 'new_run' }], laters: [] };
  assert.equal(sendNote({ text: 'go on', ts: T + 2000, steer: false }, sends).text, 'Sent now · the run had ended, so this started a new one');
});

test('Send later says when it was scheduled for', () => {
  const sends = { nows: [], laters: [{ text: 'chase Gary', due_at: T, sent_at: T }] };
  assert.equal(sendNote({ text: 'chase Gary', ts: T + 3000, steer: false }, sends, new Set(), ).text.startsWith('Sent later, as scheduled for'), true);
});

test('a plain message, or one with the same words long after, gets no label; each record labels one message', () => {
  const sends = { nows: [{ text: 'yes', sent_at: T, how: 'new_run' }], laters: [] };
  assert.equal(sendNote({ text: 'plain words', ts: T + 1000, steer: false }, sends), null);
  assert.equal(sendNote({ text: 'yes', ts: T + 3 * 3600_000, steer: false }, sends), null);
  const items = labelSends([{ kind: 'owner', text: 'yes', ts: T + 1000 }, { kind: 'owner', text: 'yes', ts: T + 2000 }], sends);
  assert.ok(items[0].sent);
  assert.equal(items[1].sent, undefined);
});
