// The lead's short pass criteria ("## Review" section or meta review:) reach the reviewer and the judge.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as v4 from '../bin/loopv4.mjs';

test('review guide from a ## Review section or meta, empty when absent', () => {
  assert.equal(v4.reviewGuide({}, 'Goal\n\n## Review\nShows X; Y still works.\n\n## Done when\ncmd'), 'Shows X; Y still works.');
  assert.equal(v4.reviewGuide({ review: 'From meta.' }, 'no section'), 'From meta.');
  assert.equal(v4.reviewGuide({}, 'nothing here'), '');
});
test('reviewer and judge prompts carry the guide only when given', () => {
  const r = v4.reviewTaskText({ brief: 'B', guide: 'G1', diff: 'd', checks: [] });
  assert.match(r, /Pass criteria from the lead[^\n]*\nG1/);
  assert.doesNotMatch(v4.reviewTaskText({ brief: 'B', diff: 'd', checks: [] }), /Pass criteria/);
  const j = v4.judgeTaskText({ brief: 'B', guide: 'G2', cands: [], patchLimit: 40 });
  assert.match(j, /Pass criteria from the lead[^\n]*\nG2/);
});
