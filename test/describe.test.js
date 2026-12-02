import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeCall, toolName } from '../public/describe.js';
import { labelPrompt, parseLabels } from '../src/labeller.js';

test('calls are described the way a person would', () => {
  const cases = [
    ['terminal', { command: 'cd /x && date; uptime' }, 'Checked the time and uptime'],
    ['terminal', { command: 'ssh -i ~/.k -o BatchMode=yes sc@1.2.3.4 \'cd /var/www && wp option get blog_public\'' }, 'Worked on the WordPress site on 1.2.3.4'],
    ['terminal', { command: '~/.hermes/hermes-agent/venv/bin/python outreach.py sweep' }, 'Ran the outreach script (sweep)'],
    ['terminal', { command: 'curl -sI https://www.example.com/x' }, 'Fetched example.com'],
    ['terminal', { command: 'grep -n "fix" notes.md' }, 'Searched files for "fix"'],
    ['web_extract', { urls: ['https://www.example.com/pricing'] }, 'Read the example.com page'],
    ['web_search', { query: 'hi-vis rules' }, 'Searched the web for "hi-vis rules"'],
    ['browser_exec', { code: '# Checking the Example Listings page after their edit\nnew_tab("https://listings.example.com")' }, 'Checking the Example Listings page after their edit'],
    ['execute_code', { code: 'import json\nprint(1)' }, 'Worked through some data'],
    ['terminal', { command: 'sed -n 1,80p /x/weekly_report.py' }, 'Read weekly_report.py'],
    ['terminal', { command: 'grep x | head -5' }, 'Searched files for "x"'],
    ['terminal', { command: 'tail -n 3 "f42ce4e3c6c0|finance"' }, 'Read some files'],
    ['read_file', { path: '/a/b/CHARTER.md' }, 'Read CHARTER.md'],
    ['mcp__techteamup__task_update', { status: 'needs_you', needs: 'Approve the post' }, 'Asked for an answer: Approve the post'],
    ['skill_view', { name: 'social-media-creation' }, 'Looked up how we do social media creation'],
  ];
  for (const [tool, args, want] of cases) assert.equal(describeCall(tool, args), want, `${tool} ${JSON.stringify(args)}`);
  assert.equal(toolName('mcp__my_server__do_it'), 'do_it');
});

test('label replies become contiguous ranges; bad replies give nothing', () => {
  const calls = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(parseLabels('Sure: {"steps":[{"from":0,"to":1,"label":"Logged in"},{"from":2,"to":2,"label":"Read the page"}]}', calls), [
    { first_call_id: 'a', last_call_id: 'b', label: 'Logged in' },
    { first_call_id: 'c', last_call_id: 'c', label: 'Read the page' },
  ]);
  assert.deepEqual(parseLabels('{"steps":[{"from":1,"to":2,"label":"x"}]}', calls), []);
  assert.deepEqual(parseLabels('no json', calls), []);
  assert.match(labelPrompt([{ tool: 'terminal', inner: { command: 'ls' }, result: 'x', note: 'Now check' }], 'Job'), /\[0\] terminal: \{"command":"ls"\} -> x \(assistant said: Now check\)/);
});

test('messy shell commands never produce junk file names', () => {
  assert.equal(describeCall('terminal', { command: "cat /nonexistent' | head" }), 'Read some files');
  assert.equal(describeCall('terminal', { command: "head -c 300 x | grep -o 'span>',h)" }), 'Read some files');
});
