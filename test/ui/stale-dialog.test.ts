// M10.1: which backend rejections close a Review or Resolve dialog. The dialog components themselves are not
// rendered by any test (no UI test harness exists), so close/reload/refocus behaviour stays on the live checklist.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ERROR_CODES, errorText, errorTitle, isStaleDecision, staleDecisionNotice } from '../../src/ui/view-model.ts';

describe('stale dialog rejections', () => {
  test('every rejection that means the snapshot is out of date closes the dialog', () => {
    for (const code of ['stale-revision', 'stale-evidence', 'evidence-required', 'nothing-to-confirm', 'already-invalidated', 'already-resolved', 'not-invalidated', 'not-found', 'bad-replacement']) {
      assert.ok(isStaleDecision(code), code);
    }
  });

  test('form mistakes and permission errors keep the dialog open so typed text is not lost', () => {
    for (const code of ['reason-required', 'reason-too-long', 'bad-follow-up', 'forbidden', 'forbidden-source', 'transient', 'internal-error', 'bad-request', '']) {
      assert.ok(!isStaleDecision(code), code);
    }
  });

  test('the new codes have text and a title, and the notices say nothing was recorded and to review again', () => {
    for (const code of ['stale-evidence', 'evidence-required']) {
      assert.ok(ERROR_CODES.includes(code));
      assert.notEqual(errorTitle(code), 'Something went wrong');
      assert.match(errorText(code), /nothing was recorded/i);
    }
    assert.match(staleDecisionNotice('review'), /nothing was recorded.*review the latest evidence before deciding again/is);
    assert.match(staleDecisionNotice('resolve'), /nothing was recorded/i);
  });
});
