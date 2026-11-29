import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { idempotency, type IdempotencyFaultBoundary } from '../../server/v5/idempotency';
import { V5Store } from '../../server/v5/store';
import { SYSTEM_ACTOR } from '../../src/domain/v5/stateMachine';

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'idem-concurrency-'));
const reqKey = 'concurrency-key-123456789';
function invoke(middleware: ReturnType<typeof idempotency>, key: string, session: string, body: Record<string, unknown>, onCreate: (reqBody: Record<string, unknown>) => unknown) {
  return new Promise<{ status: number; body?: any; retryAfter?: string }>((resolve) => {
    const res: any = {
      statusCode: 200, headers: {}, setHeader(name: string, value: string) { this.headers[name] = value; return this; },
      status(n: number) { this.statusCode = n; return this; },
      json(value: unknown) { resolve({ status: this.statusCode, body: value, retryAfter: this.headers['Retry-After'] }); return this; },
      end() { resolve({ status: this.statusCode, retryAfter: this.headers['Retry-After'] }); return this; }
    };
    const req: any = { body: structuredClone(body), get: (name: string) => name.toLowerCase() === 'idempotency-key' ? key : name.toLowerCase() === 'x-v5-session' ? session : undefined };
    void middleware(req, res, () => { const result = onCreate(req.body); res.json(result); });
  });
}

function caseCreator(dir: string) {
  const store = new V5Store(dir);
  let creations = 0;
  const create = (body: Record<string, unknown>) => {
    creations++;
    const correlation = String(body.__idempotencyCorrelationId);
    const at = String(body.__idempotencyAt);
    const c = store.newCase({ createdAt: at, createdBy: { kind: 'DEVICE', ref: 'pseudonymous-device', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 20 }, captureTrust: 'LIVE_NONCE', submissionCorrelationId: correlation }, 'IDN', correlation);
    const saved = store.record(c, {}, 'case.submitted', { operation_id: correlation }, SYSTEM_ACTOR, at);
    return { success: true, data: { caseId: saved.id, state: saved.state, marker: body.marker } };
  };
  return { store, create, get creations() { return creations; } };
}

test('same key concurrent identical submissions create one case and one logical event', async () => {
  const dir = temp(); const service = caseCreator(path.join(dir, 'v5'));
  const middleware = idempotency(path.join(dir, 'v5', 'idempotency.json'));
  const results = await Promise.all(Array.from({ length: 20 }, () => invoke(middleware, reqKey, 'session-a', { report: 'same' }, service.create)));
  assert.ok(results.every((result) => result.status === 200), JSON.stringify(results));
  const ids = results.map((result) => result.body.data.caseId);
  assert.equal(new Set(ids).size, 1);
  assert.equal(service.creations, 1);
  const cases = service.store.list();
  assert.equal(cases.length, 1);
  const events = service.store.eventsFor(cases[0].id, cases[0].chainId);
  assert.equal(events.filter((event) => event.type === 'case.submitted').length, 1);
  assert.equal(new Set(events.map((event) => event.event_id)).size, events.length);
});

test('independent and mixed concurrent keys do not cross-wire responses or cases', async () => {
  const dir = temp(); const service = caseCreator(path.join(dir, 'v5'));
  const middleware = idempotency(path.join(dir, 'v5', 'idempotency.json'));
  const groups = [
    { key: 'independent-key-alpha-123', marker: 'alpha' },
    { key: 'independent-key-bravo-123', marker: 'bravo' },
    { key: 'independent-key-charlie-123', marker: 'charlie' }
  ];
  const requests = Array.from({ length: 8 }, () => groups.map(({ key, marker }) => ({ key, marker }))).flat();
  const results = await Promise.all(requests.map(({ key, marker }) => invoke(middleware, key, 'session-mixed', { report: marker, marker }, service.create)));
  assert.ok(results.every((result) => result.status === 200), JSON.stringify(results.filter((r) => r.status !== 200)));
  assert.equal(service.creations, groups.length);
  const casesByMarker = new Map<string, Set<string>>();
  for (const result of results) {
    const { caseId, marker } = result.body.data;
    const ids = casesByMarker.get(marker) ?? new Set<string>(); ids.add(caseId); casesByMarker.set(marker, ids);
  }
  assert.equal(casesByMarker.size, groups.length);
  for (const { marker } of groups) assert.equal(casesByMarker.get(marker)?.size, 1);
  const allIds = [...casesByMarker.values()].flatMap((ids) => [...ids]);
  assert.equal(new Set(allIds).size, groups.length);
  assert.equal(service.store.list().length, groups.length);
  for (const c of service.store.list()) {
    const events = service.store.eventsFor(c.id, c.chainId);
    assert.equal(events.filter((event) => event.type === 'case.submitted').length, 1);
  }
});

test('separate persistence directories remain isolated for the same key and payload', async () => {
  const dirs = [temp(), temp()];
  const services = dirs.map((dir) => caseCreator(path.join(dir, 'v5')));
  const results = await Promise.all(services.map((service, i) => invoke(idempotency(path.join(dirs[i], 'v5', 'idempotency.json')), reqKey, 'same-session', { report: 'isolated' }, service.create)));
  assert.ok(results.every((result) => result.status === 200));
  assert.equal(services[0].store.list().length, 1);
  assert.equal(services[1].store.list().length, 1);
  assert.equal(services[0].creations, 1);
  assert.equal(services[1].creations, 1);
});

test('restart recovers an unfinished processing reservation after lease expiry', async () => {
  const dir = temp(); const file = path.join(dir, 'v5', 'idempotency.json');
  let crashed = false;
  const firstService = caseCreator(path.join(dir, 'v5'));
  const firstMiddleware = idempotency(file, undefined, { leaseMs: 10, fault: (point: IdempotencyFaultBoundary) => { if (!crashed && point === 'AFTER_PROCESSING_STATE') { crashed = true; throw new Error('simulated process stop'); } } });
  const first = await invoke(firstMiddleware, reqKey, 'session-recovery', { report: 'recover' }, firstService.create);
  assert.equal(first.status, 503);
  assert.equal(firstService.store.list().length, 0);
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Reinitialize the actual on-disk case store and middleware as a restarted service would.
  const restartedStore = new V5Store(path.join(dir, 'v5'));
  let creations = 0;
  const restarted = idempotency(file);
  const response = await invoke(restarted, reqKey, 'session-recovery', { report: 'recover' }, (body) => {
    creations++;
    const correlation = String(body.__idempotencyCorrelationId), at = String(body.__idempotencyAt);
    const c = restartedStore.newCase({ createdAt: at, createdBy: { kind: 'DEVICE', ref: 'pseudonymous-device', personId: null }, mode: 'SINGLE', location: { latE6: -6_200_000, lonE6: 106_800_000, accuracyM: 20 }, captureTrust: 'LIVE_NONCE', submissionCorrelationId: correlation }, 'IDN', correlation);
    const saved = restartedStore.record(c, {}, 'case.submitted', { operation_id: correlation }, SYSTEM_ACTOR, at);
    return { success: true, data: { caseId: saved.id, state: saved.state } };
  });
  assert.equal(response.status, 200);
  assert.equal(creations, 1);
  assert.equal(restartedStore.list().length, 1);
  assert.equal(restartedStore.eventsFor(restartedStore.list()[0].id, restartedStore.list()[0].chainId).filter((e) => e.type === 'case.submitted').length, 1);
});

test('lock wait capacity is bounded and returns a documented retry response, not unavailable', async () => {
  const dir = temp(); const file = path.join(dir, 'idempotency.json');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${file}.lock`, 'held by a slow writer');
  const middleware = idempotency(file, undefined, { lockWaitMs: 100 });
  const result = await invoke(middleware, reqKey, 'session-capacity', { report: 'bounded' }, () => assert.fail('lock owner must not pass'));
  assert.equal(result.status, 503);
  assert.equal(result.body.error.code, 'IDEMPOTENCY_RETRY');
  assert.equal(result.retryAfter, '2');
});

test('a 5xx answer is not kept: the same key may retry; 2xx and 4xx answers are replayed', async () => {
  const dir = temp();
  const middleware = idempotency(path.join(dir, 'idempotency.json'));
  let calls = 0;
  const flaky = (body: Record<string, unknown>, res: { status: (n: number) => unknown }) => { calls++; if (calls === 1) { res.status(500); return { success: false, error: { code: 'INTERNAL' } }; } return { success: true, data: { attempt: calls, marker: body.marker } }; };
  const send = (key: string, marker: string) => new Promise<{ status: number; body?: any }>((resolve) => {
    const res: any = { statusCode: 200, headers: {}, setHeader(n: string, v: string) { this.headers[n] = v; return this; }, status(n: number) { this.statusCode = n; return this; }, json(v: unknown) { resolve({ status: this.statusCode, body: v }); return this; }, end() { resolve({ status: this.statusCode }); return this; } };
    const req: any = { body: { marker }, get: (name: string) => name.toLowerCase() === 'idempotency-key' ? key : name.toLowerCase() === 'x-v5-session' ? 'session-a' : undefined };
    void middleware(req, res, () => res.json(flaky(req.body, res)));
  });
  const first = await send('retry-after-error-key-0001', 'm');
  assert.equal(first.status, 500);
  const second = await send('retry-after-error-key-0001', 'm');
  assert.equal(second.status, 200, 'the retry ran again instead of replaying the error');
  assert.equal(second.body.data.attempt, 2);
  const third = await send('retry-after-error-key-0001', 'm');
  assert.deepEqual(third.body, second.body, 'the success is replayed');
  assert.equal(calls, 2, 'and the handler did not run a third time');

  let refusals = 0;
  const refusing = (res: { status: (n: number) => unknown }) => { refusals++; res.status(400); return { success: false, error: { code: 'VALIDATION' } }; };
  const sendBad = () => new Promise<{ status: number }>((resolve) => {
    const res: any = { statusCode: 200, headers: {}, setHeader() { return this; }, status(n: number) { this.statusCode = n; return this; }, json() { resolve({ status: this.statusCode }); return this; }, end() { resolve({ status: this.statusCode }); return this; } };
    const req: any = { body: { marker: 'bad' }, get: (name: string) => name.toLowerCase() === 'idempotency-key' ? 'client-error-key-00000001' : name.toLowerCase() === 'x-v5-session' ? 'session-a' : undefined };
    void middleware(req, res, () => res.json(refusing(res)));
  });
  assert.equal((await sendBad()).status, 400);
  assert.equal((await sendBad()).status, 400);
  assert.equal(refusals, 1, 'a 4xx answer is replayed, not recomputed');
});
