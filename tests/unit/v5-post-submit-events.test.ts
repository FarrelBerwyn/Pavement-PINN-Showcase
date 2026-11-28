import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { V5Store } from '../../server/v5/store';
import { SYSTEM_ACTOR } from '../../src/domain/v5/stateMachine';

test('completed submission correlation is not reused as the operation ID for later repeated workflow events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-submit-event-'));
  const store = new V5Store(dir);
  const correlation = 'completed-submission-correlation';
  const now = '2026-11-25T03:00:00.000Z';
  const c = store.newCase({ createdAt: now, createdBy: { kind: 'DEVICE', ref: 'device-ref', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 12 }, captureTrust: 'LIVE_NONCE', submissionCorrelationId: correlation }, 'IDN', correlation);
  let current = store.record(c, {}, 'case.submitted', { operation_id: correlation }, SYSTEM_ACTOR, now);
  current = store.record(current, { idempotencyResponse: { success: true, data: { caseId: current.id } } }, 'case.idempotency_response_saved', { correlation_id: correlation }, SYSTEM_ACTOR, now);
  current = store.record(current, {}, 'work.stage_evidence', { stage: 'BEFORE' }, SYSTEM_ACTOR, now);
  current = store.record(current, {}, 'work.stage_evidence', { stage: 'CUT_EDGES' }, SYSTEM_ACTOR, now);

  const events = store.eventsFor(current.id, current.chainId);
  const stageEvents = events.filter((event) => event.type === 'work.stage_evidence');
  assert.equal(stageEvents.length, 2);
  assert.notEqual(stageEvents[0].event_id, stageEvents[1].event_id);
  assert.deepEqual(stageEvents.map((event) => event.seq), [3, 4]);
  assert.equal(store.verify(current.chainId).ok, true);
});
