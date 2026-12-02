import test from 'node:test';
import assert from 'node:assert/strict';
import { fullHistory, createHermes } from '../src/agents/hermes/client.js';
import { parseTranscript } from '../src/timeline.js';

// A long task's conversation after context compaction: the owner's earlier messages are kept by
// Hermes as compacted rows, and compaction re-adds shortened copies of a few tool rows.
const call = (id) => ({ id, type: 'function', function: { name: 'terminal', arguments: '{"command":"ls"}' } });
const transcript = [
  { role: 'user', content: 'Can we do checks on the pwa and a full UI audit?', timestamp: 100 },
  { role: 'assistant', content: 'Checking', tool_calls: [call('c1')], timestamp: 101 },
  { role: 'tool', tool_call_id: 'c1', content: 'full output', timestamp: 102 },
  // compaction boundary: shortened copy of an old result, a hidden row, the restated request
  { role: 'tool', tool_call_id: 'c1', content: '[terminal] ran ls (3 lines)', timestamp: 102 },
  { role: 'assistant', content: null, display_kind: 'hidden', timestamp: 103 },
  { role: 'user', content: '[STILL IN PROGRESS — this is the active request, restated after the compaction boundary] Can we do checks on the pwa and a full UI audit?', timestamp: 104 },
  { role: 'user', content: '[Your active task list was preserved across context compression] - [>] audit', timestamp: 104 },
  { role: 'user', content: 'Also a security pass please', timestamp: 105 },
];

test('compacted history: the full copy of each tool result is kept once, hidden rows dropped', () => {
  const out = fullHistory(transcript);
  assert.equal(out.filter((m) => m.role === 'tool').length, 1);
  assert.equal(out.find((m) => m.role === 'tool').content, 'full output');
  assert.ok(!out.some((m) => m.display_kind === 'hidden'));
});

test('compacted history: every owner message shows once; compaction hand-overs are not shown as the owner', () => {
  const owner = parseTranscript(fullHistory(transcript)).filter((e) => e.kind === 'owner').map((e) => e.text);
  assert.deepEqual(owner, ['Can we do checks on the pwa and a full UI audit?', 'Also a security pass please']);
});

test('messages() asks Hermes for the compacted rows too', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ data: transcript }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const h = createHermes({ url: 'http://hermes.test', key: 'k', fetchImpl, log: { log() {}, warn() {}, error() {} } });
  const out = await h.messages('s1');
  assert.ok(urls[0].includes('include_compacted=true'));
  assert.equal(out.filter((m) => m.role === 'tool').length, 1);
});
