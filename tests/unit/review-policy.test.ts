import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewActionAllowed } from '../../server/v5/reviewPolicy';

test('reviewer actions require an active human review state', () => {
  assert.equal(reviewActionAllowed('REVIEW', 'VERIFY', false), true);
  assert.equal(reviewActionAllowed('REVIEW', 'REQUEST_EVIDENCE', false), true);
  assert.equal(reviewActionAllowed('NORMAL', 'VERIFY', false), false);
  assert.equal(reviewActionAllowed('AWAITING_EVIDENCE', 'ESCALATE', false), false);
});

test('supervisor decisions require escalation and cannot be used by reviewer', () => {
  assert.equal(reviewActionAllowed('ESCALATED', 'APPROVE', true), true);
  assert.equal(reviewActionAllowed('ESCALATED', 'OVERRIDE', true), true);
  assert.equal(reviewActionAllowed('REVIEW', 'OVERRIDE', true), false);
  assert.equal(reviewActionAllowed('ESCALATED', 'APPROVE', false), false);
});
