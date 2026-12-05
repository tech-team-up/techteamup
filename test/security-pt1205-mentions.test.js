import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrub } from '../src/scrub.js';

// Security pass 5 Dec 2026: Help & feedback reports are posted to GitHub by the project's own app, and
// the relay takes reports from anyone. An @mention in a report made GitHub notify that person or team
// from the project, so the relay could be used to ping anyone. Mentions are taken out like names.

test('a report can\'t mention anyone on GitHub', () => {
  const out = scrub('Please look @torvalds, cc @tech-team-up/maintainers and @a-b-c. Mail me at sam@example.com.');
  assert.doesNotMatch(out, /@/);
  assert.match(out, /\[email\]/);
  assert.match(out, /\[mention\]/);
  // Words that only look a little like one are left alone.
  assert.equal(scrub('Version 2 @ 3pm, a@ b'), 'Version 2 @ 3pm, a@ b');
});
