import { test } from 'node:test';
import assert from 'node:assert/strict';
import { argsPreview, buildTimeline, groupSteps, parseTranscript, readResult } from '../src/timeline.js';
import { cronRunState } from '../src/cronsync.js';
import { jobIdFromSession } from '../src/agents/hermes/index.js';
import { plainText, richText, threadHtml as timelineHtml, stepWhy } from '../src/views.js';

const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

test('builds owner, assistant, plain steps (with results) and hidden preambles in order', () => {
  const items = buildTimeline([
    { role: 'user', content: '[IMPORTANT: The user has invoked the "seo" skill, indicating...] long body', timestamp: 1 },
    { role: 'user', content: 'Check the site', timestamp: 2 },
    { role: 'assistant', content: '', tool_calls: JSON.stringify([call('a', 'terminal', { command: 'curl -I https://x.test' })]), timestamp: 3 },
    { role: 'tool', tool_call_id: 'a', content: JSON.stringify({ output: 'HTTP/2 500', exit_code: 1, error: null }), timestamp: 4 },
    { role: 'assistant', content: '', tool_calls: [call('b', 'web_search', { query: 'status' })], timestamp: 5 },
    { role: 'tool', tool_call_id: 'b', content: 'plain result', timestamp: 6 },
    { role: 'user', content: '[Relayed from Telegram] any news?', timestamp: 7 },
    { role: 'assistant', content: '[SILENT]', timestamp: 8 },
  ]);
  assert.deepEqual(items.map((i) => i.kind), ['system', 'owner', 'step', 'step', 'owner', 'assistant']);
  assert.equal(items[0].label, 'Skill instructions: seo');
  assert.equal(items[2].label, 'Fetched x.test');
  assert.equal(items[2].calls[0].tool, 'terminal');
  assert.equal(items[2].calls[0].result, 'HTTP/2 500');
  assert.equal(items[2].error, true);
  assert.equal(items[3].label, 'Searched the web for "status"');
  assert.equal(items[3].error, false);
  assert.equal(items[4].via, 'Telegram');
  assert.equal(items[4].text, 'any news?');
  assert.equal(items[5].silent, true);
  const html = timelineHtml(items);
  assert.match(html, /Relayed from Telegram/);
  assert.match(html, /Finished quietly/);
  assert.match(html, /Assistant worked for under a minute<\/b> · 2 steps/);
  // Tool names and commands only inside an opened step, never in the step line.
  const labels = [...html.matchAll(/<span class="st-label">([^<]*)/g)].map((m) => m[1]);
  assert.deepEqual(labels, ['Fetched x.test', 'Searched the web for &quot;status&quot;']);
  // A failed step says why, under its line.
  assert.equal(items[2].reason, 'Exited with code 1: HTTP/2 500');
  assert.match(html, /<span class="st-why">Exited with code 1: HTTP\/2 500<\/span>/);
  assert.equal(stepWhy("NameError: name 'x' is not defined"), "That try didn't work", 'a program error stays inside the step');
});

test('a step is failed only when its last action failed; a search that finds nothing is not a failure', () => {
  const items = buildTimeline([
    { role: 'assistant', content: 'Checking the live site and Railway project state.', tool_calls: [call('a', 'terminal', { command: 'curl -sI https://x.test' })], timestamp: 1 },
    { role: 'tool', tool_call_id: 'a', content: JSON.stringify({ output: 'HTTP/2 404', exit_code: 0, error: null }), timestamp: 2 },
    // grep with no match: exit 1, no output, no error
    { role: 'assistant', content: '', tool_calls: [call('b', 'terminal', { command: 'grep -r oldsite ~/x' })], timestamp: 3 },
    { role: 'tool', tool_call_id: 'b', content: JSON.stringify({ output: '', exit_code: 1, error: null }), timestamp: 4 },
    { role: 'assistant', content: 'Editing the guide.', tool_calls: [call('c', 'patch', { path: 'AGENTS.md' })], timestamp: 5 },
    { role: 'tool', tool_call_id: 'c', content: JSON.stringify({ error: 'BLOCKED: write to protected agent-instruction file(s) (AGENTS.md) approval prompt timed out' }), timestamp: 6 },
  ]);
  const steps = items.filter((i) => i.kind === 'step');
  assert.equal(steps[0].error, false, 'grep finding nothing answered no; it did not fail');
  assert.equal(steps[0].calls[1].error, false);
  assert.equal(steps[1].error, true);
  assert.match(steps[1].reason, /^BLOCKED: write to protected/);
});

test('like calls merge into one step; prep calls join the next step', () => {
  const items = buildTimeline([
    { role: 'assistant', content: '', tool_calls: [call('a', 'tool_describe', { names: ['browser_navigate'] })] },
    { role: 'tool', tool_call_id: 'a', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [call('b', 'browser_navigate', { url: 'https://wp.test/wp-login.php' })] },
    { role: 'tool', tool_call_id: 'b', content: 'ok' },
    { role: 'assistant', content: '', tool_calls: [call('c', 'browser_type', { url: 'https://wp.test/wp-login.php', text: 'owner' }), call('d', 'browser_click', { url: 'https://wp.test/wp-login.php' })] },
    { role: 'tool', tool_call_id: 'c', content: 'ok' },
    { role: 'tool', tool_call_id: 'd', content: 'ok' },
    { role: 'assistant', content: 'Logged in.' },
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].label, 'Opened wp.test in the browser');
  assert.deepEqual(items[0].calls.map((c) => c.id), ['a', 'b', 'c', 'd']);
});

test("the assistant's own step lines become the steps when it writes them", () => {
  const items = buildTimeline([
    { role: 'user', content: 'Brief' },
    { role: 'assistant', content: 'Reading the supplier pricing page to check delivery cost', tool_calls: [call('a', 'web_extract', { urls: ['https://sc.test/p'] })] },
    { role: 'tool', tool_call_id: 'a', content: 'Delivery £20' },
    { role: 'assistant', content: '', tool_calls: [call('b', 'terminal', { command: 'echo hi' })] },
    { role: 'tool', tool_call_id: 'b', content: 'hi' },
    { role: 'assistant', content: 'Logging into the WordPress site', tool_calls: [call('c', 'browser_navigate', { url: 'https://wp.test' })] },
    { role: 'tool', tool_call_id: 'c', content: 'ok' },
    { role: 'assistant', content: 'Delivery is £20.' },
  ], { brief: true });
  const steps = items.filter((i) => i.kind === 'step');
  assert.deepEqual(steps.map((s) => s.label), ['Reading the supplier pricing page to check delivery cost', 'Logging into the WordPress site']);
  assert.deepEqual(steps[0].calls.map((c) => c.id), ['a', 'b']);
  assert.equal(items[items.length - 1].kind, 'assistant');
});

test('cached labels group calls and leave the rest pending', () => {
  const entries = parseTranscript([
    { role: 'assistant', content: '', tool_calls: [call('a', 'terminal', { command: 'ls' }), call('b', 'terminal', { command: 'cat x' })] },
    { role: 'tool', tool_call_id: 'a', content: 'x' },
    { role: 'tool', tool_call_id: 'b', content: 'y' },
    { role: 'assistant', content: '', tool_calls: [call('c', 'web_search', { query: 'q' })] },
    { role: 'tool', tool_call_id: 'c', content: 'r' },
  ]);
  const { items, pending } = groupSteps(entries, { labels: [{ first_call_id: 'a', last_call_id: 'b', label: 'Checked the report file' }] });
  assert.equal(items[0].label, 'Checked the report file');
  assert.equal(items[0].calls.length, 2);
  assert.deepEqual(pending.map((c) => c.id), ['c']);
});

test('cron sessions treat the first prompt as job instructions', () => {
  const items = buildTimeline([{ role: 'user', content: 'Run the report' }], { cron: true });
  assert.equal(items[0].kind, 'system');
});

test('previews and results', () => {
  assert.equal(argsPreview({ path: '/a/b', content: 'x' }), '/a/b');
  assert.equal(argsPreview({ command: 'cd /x/y && ls -la' }), 'ls -la');
  assert.equal(argsPreview({ foo: 1 }), '{"foo":1}');
  assert.equal(argsPreview({ names: ['mcp__techteamup__task_update'] }), 'task_update');
  assert.equal(readResult('{"success": false}').error, true);
  assert.equal(readResult('BLOCKED: denied').error, true);
});

test('long results are collapsed', () => {
  const html = timelineHtml([{ kind: 'step', label: 'Read it', calls: [{ tool: 't', args: {}, preview: '', result: 'x'.repeat(5000), error: false }] }]);
  assert.match(html, /Full result \(5,000 characters\)/);
});

test('text is escaped and links made clickable', () => {
  assert.equal(richText('<b> see https://x.test/a.'), '&lt;b&gt; see <a href="https://x.test/a" target="_blank" rel="noopener noreferrer">https://x.test/a</a>.');
});

test('cron session ids and run state', () => {
  assert.equal(jobIdFromSession('cron_0000000000ab_20261020_093543'), '0000000000ab');
  assert.equal(jobIdFromSession('api_1'), null);
  const now = 1_000_000;
  assert.equal(cronRunState({ ended_at: null, started_at: now - 60 }, now), 'running');
  assert.equal(cronRunState({ ended_at: null, started_at: now - 5 * 3600 }, now), 'done');
  assert.equal(cronRunState({ ended_at: now, checked: 1, final_text: '[SILENT]' }, now), 'quiet');
});

test('tool_call wrappers and MCP prefixes are unwrapped; the first task message is the brief', () => {
  const items = buildTimeline([
    { role: 'user', content: 'Do the thing' },
    { role: 'assistant', content: '', tool_calls: [call('a', 'tool_call', { calls: [{ name: 'mcp__techteamup__task_update', arguments: { ref: 'SYS-1', status: 'done' } }] })] },
    { role: 'assistant', content: '', tool_calls: [call('b', 'mcp__techteamup__task_get', { ref: 'SYS-1' })] },
    { role: 'user', content: 'thanks' },
  ], { brief: true });
  assert.equal(items[0].brief, true);
  assert.equal(items[1].label, 'Marked the task done');
  assert.equal(items[1].calls[0].tool, 'task_update');
  assert.deepEqual(items[1].calls[0].args, { ref: 'SYS-1', status: 'done' });
  assert.equal(items[2].label, 'Looked up tasks');
  assert.equal(items[3].brief, false);
  assert.match(timelineHtml(items), /<summary>Task brief/);
});

test('one-line previews drop markdown', () => {
  assert.equal(plainText('**Outreach paused after 39 emails sent.**\n- **Sent** 39\n- see [the log](https://x.test) and `queue.jsonl`'), 'Outreach paused after 39 emails sent. Sent 39 see the log and queue.jsonl');
  assert.equal(plainText('# Report\n1. _first_ item'), 'Report first item');
  assert.equal(plainText('file_name_here stays'), 'file_name_here stays');
});

test('UK times: relative within the hour, then clock time, Yesterday, date', async () => {
  const { when, stamp } = await import('../src/views.js');
  const now = Date.parse('2026-10-20T12:00:00Z');
  assert.equal(when(now - 12 * 60000, now), '12m ago');
  assert.equal(when(now - 2 * 3600000, now), '11:00');
  assert.equal(stamp(Date.parse('2026-10-19T17:05:00Z'), { nowMs: now }), 'Yesterday 18:05');
  assert.equal(stamp(Date.parse('2026-10-10T09:00:00Z'), { nowMs: now }), '10 Oct');
});

test('timestamps: UK time with date for older items, full time on hover, from the record', async () => {
  const { timeTag, fullStamp, stamp } = await import('../src/views.js');
  const now = Date.parse('2026-10-21T15:00:00Z');
  // BST in October, GMT in winter: never raw UTC.
  assert.equal(stamp(Date.parse('2026-10-21T09:30:00Z'), { time: true, nowMs: now }), '10:30');
  assert.equal(stamp(Date.parse('2026-10-10T09:00:00Z'), { time: true, nowMs: now }), '10 Oct 10:00');
  assert.equal(stamp(Date.parse('2025-12-01T09:00:00Z'), { time: true, nowMs: now }), '1 Dec 2025 09:00');
  // Just after midnight UK on 1 Jan is still "this year" in the UK.
  assert.equal(stamp(Date.parse('2026-01-01T00:30:00Z'), { time: true, nowMs: Date.parse('2026-01-01T12:00:00Z') }), '00:30');
  assert.equal(fullStamp(Date.parse('2026-10-20T17:05:12Z')), 'Tuesday 20 October 2026, 18:05:12 BST');
  const tag = timeTag(Date.parse('2026-10-10T09:00:00Z'), { nowMs: now });
  assert.match(tag, /^<time class="t" datetime="2026-10-10T09:00:00.000Z" title="Saturday 10 October 2026, 10:00:00 BST">10 Oct 10:00<\/time>$/);
  assert.equal(timeTag(0), '');
});

test('every message and timeline row shows its own time', async () => {
  const at = Date.parse('2026-10-10T09:00:00Z') / 1000;
  const messages = [
    { role: 'user', content: 'Task "X": brief', timestamp: at },
    { role: 'user', content: 'Check the site', timestamp: at + 60 },
    { role: 'assistant', content: 'Looking now', tool_calls: JSON.stringify([call('a', 'terminal', { command: 'ls' })]), timestamp: at + 120 },
    { role: 'tool', tool_call_id: 'a', content: JSON.stringify({ output: 'ok', exit_code: 0, error: null }), timestamp: at + 180 },
    { role: 'assistant', content: 'All fine', timestamp: at + 240 },
    { role: 'user', content: '[IMPORTANT: The user has invoked the "seo" skill] body', timestamp: at + 300 },
  ];
  const html = timelineHtml(buildTimeline(messages, { brief: true }), { request: 'Do X', requestTs: (at - 60) * 1000 });
  const times = [...html.matchAll(/<time [^>]*datetime="([^"]+)"[^>]*>([^<]+)<\/time>/g)].map((m) => [m[1], m[2]]);
  const iso = (s) => new Date((at + s) * 1000).toISOString();
  // Request, brief row, owner message, step (clock only), work block, reply, system note.
  assert.deepEqual(times.map((t) => t[0]), [iso(-60), iso(0), iso(60), iso(180), iso(120), iso(240), iso(300)]);
  assert.match(times[2][1], /^10 Oct( 2026)? 10:01$/); // with the year once that year is over
  assert.equal(times[4][1], '10:02');
  assert.ok(times.every((t) => !/Z|UTC/.test(t[1])));
});

test('links to the app\'s own tasks show the task title, not the ref', async () => {
  const { richText, setTaskTitles } = await import('../src/views.js');
  const { names } = await import('../src/names.js');
  const was = names.baseUrl;
  names.baseUrl = 'https://app.test';
  setTaskTitles((ref) => (ref === 'SC-9' ? 'Post the photos' : null));
  assert.equal(richText('See https://app.test/t/SC-9 now'), 'See <a href="/t/SC-9">Post the photos</a> now');
  names.baseUrl = was;
});
