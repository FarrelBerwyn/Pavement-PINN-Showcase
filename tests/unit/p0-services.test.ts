import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CaptureService } from '../../server/v5/capture';
import { InferenceSemaphore } from '../../server/services/inferenceClient';
import { sharedRateLimit } from '../../server/middleware/sharedRateLimit';
import { idempotency } from '../../server/v5/idempotency';
import type { IdempotencyFaultBoundary } from '../../server/v5/idempotency';
import { V5Store } from '../../server/v5/store';
import { SYSTEM_ACTOR } from '../../src/domain/v5/stateMachine';
import { EventChain } from '../../server/v5/chain';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p0-svc-'));
function response() {
  const out: any = { statusCode: 200, headers: {}, body: null, setHeader(k: string, v: string) { this.headers[k] = v; return this; }, status(n: number) { this.statusCode = n; return this; }, json(v: unknown) { this.body = v; return this; } };
  return out;
}

test('file rate limiter serializes concurrent calls and survives reconstruction', async () => {
  const file = path.join(temp(), 'limits.json');
  const hit = async () => { const res = response(); let passed = false; await sharedRateLimit(file, 'x', 3, 60_000)({ ip: '127.0.0.1' } as any, res as any, (() => { passed = true; }) as any); return passed ? 200 : res.statusCode; };
  const statuses = await Promise.all([hit(), hit(), hit(), hit()]);
  assert.equal(statuses.filter((x) => x === 200).length, 3);
  const limited = response();
  await sharedRateLimit(file, 'x', 3, 60_000)({ ip: '127.0.0.1' } as any, limited as any, (() => assert.fail('limited request passed')) as any);
  assert.equal(limited.statusCode, 429);
});

test('nonce binds session/action/server-checked digest and consumption is atomic across reloads', async () => {
  const dir = temp();
  const one = new CaptureService(dir, true);
  const digest = 'a'.repeat(64);
  const { nonce } = one.issueNonce('device-1', 'OVERVIEW', digest);
  assert.equal(one.checkNonce(nonce, 'device-2', 'OVERVIEW', digest), 'NONCE_INVALID');
  assert.equal(one.checkNonce(nonce, 'device-1', 'CLOSEUP', digest), 'NONCE_ACTION_MISMATCH');
  assert.equal(one.checkNonce(nonce, 'device-1', 'OVERVIEW', 'b'.repeat(64)), 'NONCE_DIGEST_MISMATCH');
  const two = new CaptureService(dir, true);
  const outcomes = await Promise.all([Promise.resolve(two.checkNonce(nonce, 'device-1', 'OVERVIEW', digest)), Promise.resolve(new CaptureService(dir, true).checkNonce(nonce, 'device-1', 'OVERVIEW', digest))]);
  assert.equal(outcomes.filter((x) => x === null).length, 1);
  assert.ok(outcomes.includes('NONCE_REUSED'));
  const expired = one.issueNonce('device-1', 'OVERVIEW', digest, Date.now() - 700_000);
  assert.equal(one.checkNonce(expired.nonce, 'device-1', 'OVERVIEW', digest), 'NONCE_EXPIRED');
});

test('inference semaphore bounds active work, rejects overflow, and releases after failure', async () => {
  const sem = new InferenceSemaphore(1, 1);
  let release!: () => void;
  const blocker = sem.run(() => new Promise<void>((resolve) => { release = resolve; }));
  await Promise.resolve();
  const queued = sem.run(async () => 'queued');
  await assert.rejects(() => sem.run(async () => 'overflow'), /capacity is full/);
  assert.equal(sem.active, 1);
  release();
  await blocker;
  assert.equal(await queued, 'queued');
  await assert.rejects(() => sem.run(async () => { throw new Error('failure'); }), /failure/);
  assert.equal(sem.active, 0);
  assert.equal(await sem.run(async () => 'reused'), 'reused');
});

test('idempotency journal converges ten concurrent retries and replays the persisted response', async () => {
  const middleware = idempotency(path.join(temp(), 'idem.json'));
  let creations = 0;
  const invoke = (body: unknown) => new Promise<any>((resolve) => {
    const res: any = { statusCode: 200, headers: {}, setHeader(k: string, v: string) { this.headers[k] = v; return this; }, status(n: number) { this.statusCode = n; return this; }, json(value: unknown) { resolve({ status: this.statusCode, body: value }); return this; }, end() { resolve({ status: this.statusCode }); return this; } };
    const req: any = { body, get: (name: string) => name.toLowerCase() === 'idempotency-key' ? 'test-key-1234567890' : name.toLowerCase() === 'x-v5-session' ? 'device-session' : undefined };
    void middleware(req, res, () => { creations++; setTimeout(() => { res.json({ success: true, data: { caseId: 'CASE-ONE', state: 'TRIAGE' } }); }, 20); });
  });
  const responses = await Promise.all(Array.from({ length: 10 }, () => invoke({ lat: -6.2, lon: 106.8 })));
  assert.equal(creations, 1);
  assert.ok(responses.every((r) => r.status === 200 && r.body.data.caseId === 'CASE-ONE'), JSON.stringify(responses));
  const replay = await invoke({ lat: -6.2, lon: 106.8 });
  assert.deepEqual(replay, responses[0]);
  const conflict = await invoke({ lat: -7.2, lon: 106.8 });
  assert.equal(conflict.status, 409);
  assert.equal(creations, 1);
});

test('idempotency restart reconciliation finds a case persisted before response commit', async () => {
  const file = path.join(temp(), 'idem.json');
  const session = 'device-session'; const key = 'restart-key-123456789';
  const body = { report: 'same' };
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const scope = createHash('sha256').update(`${session}:${key}`).digest('hex');
  fs.writeFileSync(file, JSON.stringify({ [scope]: { digest, expiresAt: Date.now() + 86_400_000, startedAt: 0, state: 'PROCESSING' } }));
  const resumed = idempotency(file, (correlation) => correlation === scope ? { status: 200, body: { success: true, data: { caseId: 'CASE-RECOVERED', state: 'TRIAGE' } } } : null);
  const out = await new Promise<any>((resolve) => {
    const res: any = { statusCode: 200, setHeader() { return this; }, status(n: number) { this.statusCode = n; return this; }, json(value: unknown) { resolve({ status: this.statusCode, body: value }); return this; } };
    void resumed({ body, get: (name: string) => name.toLowerCase() === 'idempotency-key' ? key : name.toLowerCase() === 'x-v5-session' ? session : undefined } as any, res, () => assert.fail('recovery must replay without creating another case'));
  });
  assert.equal(out.body.data.caseId, 'CASE-RECOVERED');
});

test('expired reservation without a persisted case is safely reclaimed after restart', async () => {
  const file = path.join(temp(), 'idem-expired.json');
  const session = 'device-session'; const key = 'expired-key-123456789'; const body = { report: 'reserved-only' };
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const scope = createHash('sha256').update(`${session}:${key}`).digest('hex');
  fs.writeFileSync(file, JSON.stringify({ [scope]: { digest, expiresAt: Date.now() + 86_400_000, startedAt: 1, leaseUntil: 1, processingOwner: 'dead-process', state: 'PROCESSING' } }));
  let resumed = 0;
  const middleware = idempotency(file);
  const result = await new Promise<any>((resolve) => {
    const res: any = { statusCode: 200, setHeader() { return this; }, status(n: number) { this.statusCode = n; return this; }, json(v: unknown) { resolve({ status: this.statusCode, body: v }); return this; } };
    void middleware({ body, get: (name: string) => name.toLowerCase() === 'idempotency-key' ? key : name.toLowerCase() === 'x-v5-session' ? session : undefined } as any, res, () => { resumed++; res.json({ success: true, data: { caseId: 'CASE-AFTER-RECOVERY' } }); });
  });
  assert.equal(resumed, 1);
  assert.equal(result.body.data.caseId, 'CASE-AFTER-RECOVERY');
});

test('case snapshot durably carries its idempotency correlation and exact response for restart recovery', () => {
  const dir = temp();
  const store = new V5Store(dir);
  const correlation = 'correlation-from-idempotency-journal';
  const c = store.newCase({ createdAt: new Date().toISOString(), createdBy: { kind: 'DEVICE', ref: 'device', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 8 }, captureTrust: 'LIVE_NONCE', submissionCorrelationId: correlation }, 'IDN');
  const originalResponse = { success: true, data: { caseId: c.id, publicCode: c.publicCode, state: c.state, screening: { status: 'MODEL_UNAVAILABLE' } } };
  store.record(c, { idempotencyResponse: originalResponse }, 'case.idempotency_response_saved', { correlation_id: correlation }, SYSTEM_ACTOR, new Date().toISOString());
  const restarted = new V5Store(dir);
  const recovered = restarted.list().find((item) => item.submissionCorrelationId === correlation);
  assert.ok(recovered);
  assert.deepEqual(recovered.idempotencyResponse, originalResponse);
});

test('fault after event append recovers to the same deterministic case id and a valid chain', () => {
  const dir = temp(); let crash = true;
  const correlation = 'fault-after-event-append';
  const makeCase = (store: V5Store) => store.newCase({ createdAt: '2026-11-25T00:00:00.000Z', createdBy: { kind: 'DEVICE', ref: 'device', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 8 }, captureTrust: 'LIVE_NONCE', submissionCorrelationId: correlation }, 'IDN', correlation);
  const first = new V5Store(dir, (boundary) => { if (boundary === 'AFTER_EVENT_APPEND' && crash) { crash = false; throw new Error('injected crash'); } });
  const c1 = makeCase(first);
  assert.throws(() => first.record(c1, {}, 'case.submitted', { correlation_id: correlation }, SYSTEM_ACTOR, c1.createdAt), /injected crash/);
  const restarted = new V5Store(dir);
  const c2 = makeCase(restarted);
  assert.equal(c2.id, c1.id);
  restarted.record(c2, {}, 'case.submitted', { correlation_id: correlation }, SYSTEM_ACTOR, c2.createdAt);
  assert.equal(restarted.list().filter((item) => item.submissionCorrelationId === correlation).length, 1);
  assert.equal(restarted.eventsFor(c2.id, c2.chainId).length, 1, 'retry reuses the original logical event');
  assert.equal(restarted.chain.verify(c2.chainId).ok, true);
});

test('fault after snapshot write recovers the exact durable response without a second case', () => {
  const dir = temp(); let crash = true;
  const correlation = 'fault-after-snapshot';
  const first = new V5Store(dir, (boundary) => { if (boundary === 'AFTER_CASE_SNAPSHOT' && crash) { crash = false; throw new Error('injected crash'); } });
  const c = first.newCase({ createdAt: '2026-11-25T00:00:00.000Z', createdBy: { kind: 'DEVICE', ref: 'device', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 8 }, captureTrust: 'LIVE_NONCE', submissionCorrelationId: correlation }, 'IDN', correlation);
  const response = { success: true, data: { caseId: c.id, publicCode: c.publicCode, state: c.state } };
  assert.throws(() => first.record(c, { idempotencyResponse: response }, 'case.idempotency_response_saved', { correlation_id: correlation }, SYSTEM_ACTOR, c.createdAt), /injected crash/);
  const restarted = new V5Store(dir);
  const found = restarted.list().find((item) => item.submissionCorrelationId === correlation)!;
  assert.deepEqual(found.idempotencyResponse, response);
  assert.equal(restarted.list().length, 1);
  assert.equal(restarted.chain.verify(found.chainId).ok, true);
});

test('deterministic event identity makes append, retry, and restart replay idempotent', () => {
  const dir = temp(); const chain = new EventChain(dir);
  const draft = { type: 'case.submitted', entity: { type: 'case', id: 'CASE-OP-1' }, actor: { ref: 'system:test', role: 'SYSTEM', kind: 'SYSTEM' }, server_received_at: '2026-11-25T00:00:00.000Z', payload: { operation_id: 'op-1', state: 'TRIAGE' }, idempotency: { operationId: 'op-1', transitionId: 'SUBMIT:TRIAGE' } } as const;
  const first = chain.append('prod', draft);
  const retry = chain.append('prod', draft);
  assert.equal(retry.event_id, first.event_id);
  assert.equal(chain.events('prod').length, 1);
  assert.throws(() => chain.append('prod', { ...draft, payload: { operation_id: 'op-1', state: 'REJECTED' } }), /EVENT_ID_CONFLICT/);
  const restarted = new EventChain(dir);
  const replay = restarted.append('prod', draft);
  assert.equal(replay.event_id, first.event_id);
  assert.equal(restarted.events('prod').length, 1);
  const second = restarted.append('prod', { ...draft, type: 'case.screening_started', idempotency: { operationId: 'op-1', transitionId: 'SCREEN:TRIAGE:TRIAGE' }, payload: { operation_id: 'op-1', state: 'TRIAGE' } });
  assert.equal(second.seq, 2);
  assert.equal(restarted.verify('prod').ok, true);
});

test('four journal crash boundaries recover against disk-backed V5Store and stay stable on later retries', async () => {
  const boundaries: IdempotencyFaultBoundary[] = ['AFTER_RESERVATION', 'AFTER_PROCESSING_STATE', 'BEFORE_RESPONSE_JOURNAL_COMMIT', 'AFTER_RESPONSE_JOURNAL_COMMIT'];
  for (const boundary of boundaries) {
    const dir = temp(); const journalFile = path.join(dir, 'v5', 'idempotency.json');
    const session = `device-${boundary}`; const key = `key-${boundary}-1234567890`; const body = { report: boundary };
    let fired = false; let creations = 0;
    const recover = (correlationId: string) => {
      const store = new V5Store(path.join(dir, 'v5'));
      const c = store.list().find((item) => item.submissionCorrelationId === correlationId);
      if (!c) return null;
      if (c.idempotencyResponse) return { status: 200, body: c.idempotencyResponse };
      return { status: 200, body: { success: true, data: { caseId: c.id, publicCode: c.publicCode, state: c.state } } };
    };
    const invoke = async (fault?: (point: IdempotencyFaultBoundary) => void, requestBody: Record<string, unknown> = structuredClone(body)) => {
      const store = new V5Store(path.join(dir, 'v5'));
      const middleware = idempotency(journalFile, recover, { leaseMs: 5, fault });
      return new Promise<any>((resolve) => {
        const res: any = { statusCode: 200, setHeader() { return this; }, status(n: number) { this.statusCode = n; return this; }, json(value: unknown) { resolve({ status: this.statusCode, body: value }); return this; }, end() { resolve({ status: this.statusCode }); return this; } };
        const req: any = { body: requestBody, get: (name: string) => name.toLowerCase() === 'idempotency-key' ? key : name.toLowerCase() === 'x-v5-session' ? session : undefined };
        void middleware(req, res, () => {
          const correlation = req.body.__idempotencyCorrelationId as string;
          const c = store.newCase({ createdAt: req.body.__idempotencyAt, createdBy: { kind: 'DEVICE', ref: 'device', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 8 }, captureTrust: 'LIVE_NONCE', submissionCorrelationId: correlation }, 'IDN', correlation);
          creations++;
          const persisted = store.record(c, {}, 'case.submitted', { operation_id: correlation }, SYSTEM_ACTOR, c.createdAt);
          const responseBody = { success: true, data: { caseId: persisted.id, publicCode: persisted.publicCode, state: persisted.state } };
          store.record(persisted, { idempotencyResponse: responseBody }, 'case.idempotency_response_saved', { operation_id: correlation }, SYSTEM_ACTOR, c.createdAt);
          res.json(responseBody);
        });
      });
    };
    const first = await invoke((point) => { if (!fired && point === boundary) { fired = true; throw new Error(`crash:${point}`); } });
    assert.equal(first.status, 503, `${boundary} stops the first request`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const recovered = await invoke();
    const repeated = await invoke();
    assert.equal(recovered.status, 200, boundary);
    assert.deepEqual(repeated, recovered, `${boundary} stable replay`);
    const store = new V5Store(path.join(dir, 'v5'));
    const cases = store.list();
    assert.equal(cases.length, boundary === 'AFTER_RESERVATION' || boundary === 'AFTER_PROCESSING_STATE' ? 1 : 1, `${boundary} exactly one case`);
    assert.equal(new Set(cases.map((c) => c.id)).size, 1);
    const events = store.eventsFor(cases[0].id, cases[0].chainId);
    assert.equal(events.filter((event) => event.type === 'case.submitted').length, 1, `${boundary} one logical submission event`);
    assert.equal(new Set(events.map((event) => event.event_id)).size, events.length);
    assert.deepEqual(events.map((event) => event.seq), events.map((_event, index) => index + 1));
    assert.deepEqual(cases[0].idempotencyResponse, recovered.body);
    assert.equal(store.chain.verify(cases[0].chainId).ok, true);
    const mismatch = await invoke(undefined, { report: `${boundary}-different` });
    assert.equal(mismatch.status, 409, `${boundary} payload mismatch`);
    assert.equal(creations, 1, `${boundary} exactly one case materialization`);
  }
});

test('expired lease takeover prevents the old processing owner from replacing the recovered response', async () => {
  const file = path.join(temp(), 'lease-takeover.json');
  const middleware = idempotency(file, undefined, { leaseMs: 5 });
  const body = { stable: true };
  let releaseOld!: (value: unknown) => void;
  const oldResponse = new Promise<any>((resolve) => { releaseOld = resolve; });
  let oldReq: any; let oldRes: any;
  const makeRes = (resolve: (value: unknown) => void) => ({ statusCode: 200, setHeader() { return this; }, status(n: number) { this.statusCode = n; return this; }, json(body: unknown) { resolve({ status: this.statusCode, body }); return this; }, end() { resolve({ status: this.statusCode }); return this; } });
  await middleware({ body: structuredClone(body), get: (n: string) => n.toLowerCase() === 'idempotency-key' ? 'takeover-key-123456789' : n.toLowerCase() === 'x-v5-session' ? 'sess' : undefined } as any, (oldRes = makeRes(releaseOld)) as any, () => { /* old worker remains paused */ });
  await new Promise((resolve) => setTimeout(resolve, 15));
  const invokeNew = () => new Promise<any>((resolve) => {
    const res = makeRes(resolve);
    void middleware({ body: structuredClone(body), get: (n: string) => n.toLowerCase() === 'idempotency-key' ? 'takeover-key-123456789' : n.toLowerCase() === 'x-v5-session' ? 'sess' : undefined } as any, res as any, () => res.json({ caseId: 'CASE-NEW-OWNER' }));
  });
  const newResult = await invokeNew();
  oldRes.json({ caseId: 'CASE-OLD-OWNER' });
  await oldResponse;
  const replay = await invokeNew();
  assert.deepEqual(replay, newResult);
  assert.equal(replay.body.caseId, 'CASE-NEW-OWNER');
});
