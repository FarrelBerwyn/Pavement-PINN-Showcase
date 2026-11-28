import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { AddressInfo } from 'node:net';
import { createNativeIntegrityLab, type LabRiskContext, type NativeIntegrityContract } from '../../native-poc/integration-lab/nativeIntegrityLab';

const token = 'fg4b-lab-test-token-that-is-not-a-production-session';
const reviewerToken = 'fg4d-reviewer-token-separated-from-native-client-session';
const context: LabRiskContext = {
  latitude: -6.2088,
  longitude: 106.8456,
  accuracyM: 10,
  locationTimestamp: Date.now(),
  receivedAt: Date.now(),
  hasRealDamageDetection: true,
  bestDetectionConfidence: 0.9,
  duplicateCaseCount: 0,
  duplicateEvidence: false
};
const lab = createNativeIntegrityLab({
  enabled: true,
  environment: 'test',
  bearerToken: token,
  reviewerBearerToken: reviewerToken,
  reviewerId: 'reviewer-test-01',
  contexts: new Map(Array.from({ length: 40 }, (_, index) => [`LAB-CASE-${String(index + 1).padStart(3, '0')}`, context]))
});
const server = lab.app.listen(0, '127.0.0.1');
let baseUrl = '';

before(async () => {
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  server.close();
  await once(server, 'close');
});

async function post(path: string, body?: unknown, auth = token) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? '{}' : JSON.stringify(body)
  });
}

async function startLocalLab(labInstance: ReturnType<typeof createNativeIntegrityLab>) {
  const localServer = labInstance.app.listen(0, '127.0.0.1');
  await once(localServer, 'listening');
  const address = localServer.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      localServer.close();
      await once(localServer, 'close');
    }
  };
}

async function postTo(baseUrl: string, path: string, body?: unknown, auth = token) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? '{}' : JSON.stringify(body)
  });
}

function persistedLab(storagePath: string, now?: () => number) {
  return createNativeIntegrityLab({
    enabled: true,
    environment: 'test',
    bearerToken: token,
    reviewerBearerToken: reviewerToken,
    reviewerId: 'reviewer-persistence-test',
    storagePath,
    now,
    contexts: new Map([['LAB-PERSIST-001', context]])
  });
}

let nextCaseNumber = 1;
async function challenge(caseId?: string) {
  const selectedCaseId = caseId ?? `LAB-CASE-${String(nextCaseNumber++).padStart(3, '0')}`;
  const response = await post('/challenge', { caseId: selectedCaseId });
  assert.equal(response.status, 201);
  return await response.json() as { schemaVersion: string; caseId: string; requestId: string; assessmentId: string; evidenceId: string; assessmentVersion: number; previousAssessmentId: string | null; nonce: string };
}

function contract(binding: Awaited<ReturnType<typeof challenge>>, fields: Partial<NativeIntegrityContract> = {}): NativeIntegrityContract {
  return {
    schemaVersion: 'location-integrity/v2',
    platform: 'ANDROID_NATIVE',
    caseId: binding.caseId,
    requestId: binding.requestId,
    nonce: binding.nonce,
    assessmentId: binding.assessmentId,
    evidenceId: binding.evidenceId,
    detectorVersion: 'poc-1.0',
    apiLevel: 35,
    status: 'MOCK_DETECTED',
    signals: {
      nativeMockFlag: 'DETECTED',
      legacyMockProvider: 'DETECTED',
      locationQuality: 'ACCEPTABLE',
      locationFreshness: 'FRESH',
      providerStatus: 'AVAILABLE',
      permissionStatus: 'GRANTED',
      consistencyStatus: 'UNKNOWN',
      runtimeIntegrity: 'NOT_ASSESSED',
      mockConfigurationStatus: 'UNKNOWN'
    },
    reasonCodes: ['PLATFORM_MOCK_FLAG_REPORTED'],
    capturedAt: new Date().toISOString(),
    limitations: ['CLIENT_SIGNAL_UNTRUSTED', 'NOT_PHYSICAL_LOCATION_PROOF'],
    ...fields
  };
}

test('disabled, production, short-token and kill-switch configurations stay closed', async (t) => {
  const configurations = [
    createNativeIntegrityLab({ enabled: false, environment: 'test', bearerToken: token, contexts: new Map() }),
    createNativeIntegrityLab({ enabled: true, environment: 'production', bearerToken: token, contexts: new Map() }),
    createNativeIntegrityLab({ enabled: true, environment: 'test', bearerToken: 'short', contexts: new Map() }),
    createNativeIntegrityLab({ enabled: true, environment: 'test', bearerToken: token, contexts: new Map(), killSwitch: () => true })
  ];
  for (const [index, closed] of configurations.entries()) {
    const local = closed.app.listen(0, '127.0.0.1');
    await once(local, 'listening');
    t.after(() => local.close());
    const address = local.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/challenge`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ caseId: 'LAB-CASE-001' }) });
    assert.equal(response.status, 404, `closed config ${index}`);
  }
});

test('valid MOCK_DETECTED claim is bound, audited, and routed by the existing server risk engine without auto-reject', async () => {
  const binding = await challenge();
  const payload = contract(binding);
  const response = await post('/assessment', payload);
  assert.equal(response.status, 202);
  const { data } = await response.json() as { data: { risk: { score: number; level: string; reviewRouting: string }; automaticRejection: boolean; physicalLocationVerified: boolean; trust: string } };
  assert.equal(data.risk.score, 45);
  assert.equal(data.risk.level, 'HIGH');
  assert.equal(data.risk.reviewRouting, 'MANUAL_REVIEW');
  assert.equal(data.automaticRejection, false);
  assert.equal(data.physicalLocationVerified, false);
  assert.equal(data.trust, 'UNVERIFIED_CLIENT_CLAIM');
  const event = lab.auditEvents()[0];
  assert.equal(event.actor, 'non-production-lab-operator');
  assert.ok(Number.isFinite(Date.parse(event.at)));
  assert.equal(event.action, 'native.location_integrity_assessed');
  assert.equal(event.caseId, 'LAB-CASE-001');
  assert.equal(event.requestId, payload.requestId);
  assert.equal(event.assessmentId, payload.assessmentId);
  assert.equal(event.status, 'MOCK_DETECTED');
  assert.equal(event.reviewRouting, 'MANUAL_REVIEW');
  assert.equal(event.trust, 'UNVERIFIED_CLIENT_CLAIM');
});

test('NORMAL_SIGNAL cannot lower server risk and unavailable remains an explicit neutral signal', async () => {
  const normalBinding = await challenge();
  const normal = contract(normalBinding, {
    status: 'NORMAL_SIGNAL',
    signals: { nativeMockFlag: 'NOT_DETECTED', legacyMockProvider: 'NOT_DETECTED', locationQuality: 'ACCEPTABLE', locationFreshness: 'FRESH', providerStatus: 'AVAILABLE', permissionStatus: 'GRANTED', consistencyStatus: 'UNKNOWN', runtimeIntegrity: 'NOT_ASSESSED', mockConfigurationStatus: 'UNKNOWN' },
    reasonCodes: ['NO_MOCK_FLAG_REPORTED']
  });
  const normalResponse = await post('/assessment', normal);
  assert.equal(normalResponse.status, 202);
  const normalData = await normalResponse.json() as { data: { risk: { score: number; signals: string[] }; physicalLocationVerified: boolean } };
  assert.equal(normalData.data.risk.score, 0);
  assert.equal(normalData.data.physicalLocationVerified, false);

  const unavailableBinding = await challenge();
  const unavailable = contract(unavailableBinding, {
    status: 'SIGNAL_UNAVAILABLE',
    signals: { nativeMockFlag: 'UNAVAILABLE', legacyMockProvider: 'UNAVAILABLE', locationQuality: 'UNAVAILABLE', locationFreshness: 'UNAVAILABLE', providerStatus: 'UNKNOWN', permissionStatus: 'UNKNOWN', consistencyStatus: 'UNKNOWN', runtimeIntegrity: 'NOT_ASSESSED', mockConfigurationStatus: 'UNKNOWN' },
    reasonCodes: ['MOCK_SIGNALS_UNAVAILABLE']
  });
  const unavailableResponse = await post('/assessment', unavailable);
  assert.equal(unavailableResponse.status, 202);
  const unavailableData = await unavailableResponse.json() as { data: { risk: { score: number; signals: string[] } } };
  assert.equal(unavailableData.data.risk.score, 0);
  assert.ok(unavailableData.data.risk.signals.includes('LOCATION_INTEGRITY_UNAVAILABLE'));
});

test('schema rejects forged decision fields, malformed enums and oversized payloads', async () => {
  const binding = await challenge();
  const base = contract(binding);
  const forged = { ...base, riskScore: 0, riskLevel: 'LOW', reviewerDecision: 'VERIFIED', policyVersion: 'forged' };
  assert.equal((await post('/assessment', forged)).status, 400);

  const another = await challenge();
  assert.equal((await post('/assessment', contract(another, { status: 'INVALID' as NativeIntegrityContract['status'] }))).status, 400);

  const huge = 'x'.repeat(9_000);
  assert.equal((await post('/assessment', { ...contract(await challenge()), extra: huge })).status, 413);
});

test('challenge binds case, nonce, timestamp, one-time request and assessment identity', async () => {
  const binding = await challenge();
  const wrongCase = contract(binding, { caseId: 'LAB-CASE-999' });
  assert.equal((await post('/assessment', wrongCase)).status, 409);

  const wrongNonce = contract(binding, { nonce: 'A'.repeat(43) });
  assert.equal((await post('/assessment', wrongNonce)).status, 409);

  const expired = contract(binding, { capturedAt: '2000-01-01T00:00:00.000Z' });
  assert.equal((await post('/assessment', expired)).status, 400);

  const validBinding = await challenge();
  const valid = contract(validBinding);
  assert.equal((await post('/assessment', valid)).status, 202);
  assert.equal((await post('/assessment', valid)).status, 409);

  const duplicateAssessmentBinding = await challenge();
  assert.equal((await post('/assessment', contract(duplicateAssessmentBinding, { assessmentId: valid.assessmentId }))).status, 409);
});

test('server derives canonical status from layered evidence and never infers mock configuration disabled', async () => {
  const binding = await challenge();
  const forgedNormal = contract(binding, {
    status: 'NORMAL_SIGNAL',
    signals: { ...contract(binding).signals, nativeMockFlag: 'DETECTED', legacyMockProvider: 'DETECTED' }
  });
  const response = await post('/assessment', forgedNormal);
  assert.equal(response.status, 202);
  const { data } = await response.json() as { data: { clientSignals: { reportedStatus: string; status: string; signals: { mockConfigurationStatus: string; consistencyStatus: string } }; recommendation: string; ruleIds: string[] } };
  assert.equal(data.clientSignals.reportedStatus, 'NORMAL_SIGNAL');
  assert.equal(data.clientSignals.status, 'MOCK_DETECTED');
  assert.equal(data.clientSignals.signals.mockConfigurationStatus, 'UNKNOWN');
  assert.equal(data.clientSignals.signals.consistencyStatus, 'UNKNOWN');
  assert.equal(data.recommendation, 'VERIFICATION_REQUIRED');
  assert.ok(data.ruleIds.includes('LID-MOCK-001'));
});

test('server issues assessment identity and user verification remains separate from detector evidence', async () => {
  const binding = await challenge();
  const claim = contract(binding);
  const assessed = await post('/assessment', claim);
  assert.equal(assessed.status, 202);
  const { data } = await assessed.json() as { data: { assessmentId: string; assessmentVersion: number; risk: { score: number; reviewRouting: string }; clientSignals: { status: string; reasonCodes: string[] } } };
  assert.equal(data.assessmentId, binding.assessmentId);
  assert.equal(data.assessmentVersion, 1);
  const before = structuredClone(lab.assessments()[0]);

  const response = await post('/verification-response', {
    caseId: binding.caseId,
    assessmentId: data.assessmentId,
    action: 'PROVIDE_EXPLANATION',
    explanation: 'Saya sedang memakai emulator pengujian lokasi.'
  });
  assert.equal(response.status, 201);
  const responseData = await response.json() as { data: { action: string; explanation: string; assessmentId: string; assessmentVersion: number; trust: string }; detectorEvidenceChanged: boolean; riskChanged: boolean; automaticRejection: boolean };
  assert.equal(responseData.data.action, 'PROVIDE_EXPLANATION');
  assert.equal(responseData.data.assessmentId, data.assessmentId);
  assert.equal(responseData.data.assessmentVersion, 1);
  assert.equal(responseData.data.trust, 'USER_PROVIDED_CONTEXT_NOT_DETECTOR_EVIDENCE');
  assert.equal(responseData.detectorEvidenceChanged, false);
  assert.equal(responseData.riskChanged, false);
  assert.equal(responseData.automaticRejection, false);
  assert.deepEqual(lab.assessments()[0], before);
  assert.equal(lab.verificationResponses().length, 1);
  assert.equal(lab.auditEvents().at(-1)?.action, 'lab.user_verification_response');
  assert.equal(lab.auditEvents().at(-1)?.assessmentId, data.assessmentId);
  assert.equal(lab.auditEvents().at(-1)?.responseAction, 'PROVIDE_EXPLANATION');

  assert.equal((await post('/verification-response', {
    caseId: binding.caseId, assessmentId: data.assessmentId, action: 'PROVIDE_EXPLANATION', explanation: 'Duplicate response.'
  })).status, 409, 'the same response action cannot be duplicated');
});

test('recheck requires a user request and creates a new linked assessment version', async () => {
  const firstBinding = await challenge();
  const competingInitial = await challenge(firstBinding.caseId);
  const firstAssessmentResponse = await post('/assessment', contract(firstBinding));
  const first = (await firstAssessmentResponse.json() as { data: { assessmentId: string; assessmentVersion: number; risk: { score: number } } }).data;
  assert.equal((await post('/assessment', contract(competingInitial))).status, 409, 'competing initial challenge cannot overwrite the latest assessment');
  assert.equal((await post('/challenge', { caseId: firstBinding.caseId, previousAssessmentId: first.assessmentId })).status, 409);

  const requested = await post('/verification-response', {
    caseId: firstBinding.caseId, assessmentId: first.assessmentId, action: 'REQUEST_RECHECK'
  });
  assert.equal(requested.status, 201);
  const nextBindingResponse = await post('/challenge', { caseId: firstBinding.caseId, previousAssessmentId: first.assessmentId });
  assert.equal(nextBindingResponse.status, 201);
  const nextBinding = await nextBindingResponse.json() as Awaited<ReturnType<typeof challenge>>;
  const competingRecheckResponse = await post('/challenge', { caseId: firstBinding.caseId, previousAssessmentId: first.assessmentId });
  assert.equal(competingRecheckResponse.status, 201);
  const competingRecheck = await competingRecheckResponse.json() as Awaited<ReturnType<typeof challenge>>;
  assert.equal(nextBinding.assessmentVersion, 2);
  assert.equal(nextBinding.previousAssessmentId, first.assessmentId);
  const secondResponse = await post('/assessment', contract(nextBinding));
  assert.equal(secondResponse.status, 202);
  const second = (await secondResponse.json() as { data: { assessmentId: string; assessmentVersion: number; previousAssessmentId: string | null; risk: { score: number } } }).data;
  assert.notEqual(second.assessmentId, first.assessmentId);
  assert.equal(second.assessmentVersion, 2);
  assert.equal(second.previousAssessmentId, first.assessmentId);
  assert.equal(second.risk.score, first.risk.score, 'reassessment uses current signal and server risk context without adding old points');
  assert.equal((await post('/assessment', contract(competingRecheck))).status, 409, 'a second recheck based on a stale assessment cannot replace the newer version');
  assert.equal((await post('/verification-response', {
    caseId: firstBinding.caseId, assessmentId: first.assessmentId, action: 'CONTINUE_WITH_REVIEW'
  })).status, 409, 'stale assessment cannot receive a new response');
});

test('verification response validates action payload and server-issued assessment binding', async () => {
  const binding = await challenge();
  const forgedBinding = { ...binding, assessmentId: randomUUID() };
  assert.equal((await post('/assessment', contract(forgedBinding))).status, 409);
  assert.equal((await post('/verification-response', {
    caseId: binding.caseId, assessmentId: binding.assessmentId, action: 'PROVIDE_EXPLANATION', explanation: 'Testing explanation.'
  })).status, 409, 'response cannot refer to an assessment that does not exist');
  const assessmentResponse = await post('/assessment', contract(binding));
  assert.equal(assessmentResponse.status, 202);
  assert.equal((await post('/verification-response', {
    caseId: binding.caseId, assessmentId: binding.assessmentId, action: 'PROVIDE_EXPLANATION'
  })).status, 400, 'explanation action requires user text');
  assert.equal((await post('/verification-response', {
    caseId: binding.caseId, assessmentId: binding.assessmentId, action: 'REQUEST_RECHECK', explanation: 'unexpected'
  })).status, 400, 'other actions cannot alter the explanation field');
  assert.equal((await post('/verification-response', {
    caseId: 'LAB-CASE-999', assessmentId: binding.assessmentId, action: 'CONTINUE_WITH_REVIEW'
  })).status, 409);
});

test('user explanation and recheck are separate immutable responses on one assessment', async () => {
  const binding = await challenge();
  assert.equal((await post('/assessment', contract(binding))).status, 202);
  const before = structuredClone(lab.assessments().find((item) => (item as { assessmentId: string }).assessmentId === binding.assessmentId));
  const explain = await post('/verification-response', { caseId: binding.caseId, assessmentId: binding.assessmentId,
    action: 'PROVIDE_EXPLANATION', explanation: 'Test device explanation.' });
  const recheck = await post('/verification-response', { caseId: binding.caseId, assessmentId: binding.assessmentId, action: 'REQUEST_RECHECK' });
  assert.equal(explain.status, 201);
  assert.equal(recheck.status, 201);
  assert.equal((await post('/verification-response', { caseId: binding.caseId, assessmentId: binding.assessmentId,
    action: 'PROVIDE_EXPLANATION', explanation: 'Duplicate explanation.' })).status, 409);
  const nextChallenge = await post('/challenge', { caseId: binding.caseId, previousAssessmentId: binding.assessmentId });
  assert.equal(nextChallenge.status, 201);
  assert.deepEqual(lab.assessments().find((item) => (item as { assessmentId: string }).assessmentId === binding.assessmentId), before);
  assert.deepEqual(lab.verificationResponses().filter((response) => response.assessmentId === binding.assessmentId).map((response) => response.action),
    ['PROVIDE_EXPLANATION', 'REQUEST_RECHECK']);
});

test('unavailable evidence can request alternative verification without changing detector evidence or risk', async () => {
  const binding = await challenge();
  const payload = contract(binding, {
    status: 'SIGNAL_UNAVAILABLE',
    signals: { nativeMockFlag: 'UNAVAILABLE', legacyMockProvider: 'UNAVAILABLE', locationQuality: 'UNAVAILABLE', locationFreshness: 'UNAVAILABLE', providerStatus: 'UNKNOWN', permissionStatus: 'UNKNOWN', consistencyStatus: 'UNKNOWN', runtimeIntegrity: 'NOT_ASSESSED', mockConfigurationStatus: 'UNKNOWN' },
    reasonCodes: ['MOCK_SIGNALS_UNAVAILABLE']
  });
  const assessed = await post('/assessment', payload);
  assert.equal(assessed.status, 202);
  const { data } = await assessed.json() as { data: { assessmentId: string; risk: unknown } };
  const before = structuredClone(lab.assessments().find((item) => (item as { assessmentId: string }).assessmentId === data.assessmentId));
  const response = await post('/verification-response', { caseId: binding.caseId, assessmentId: data.assessmentId, action: 'REQUEST_ALTERNATIVE_VERIFICATION' });
  assert.equal(response.status, 201);
  const body = await response.json() as { data: { action: string }; riskChanged: boolean; detectorEvidenceChanged: boolean };
  assert.equal(body.data.action, 'REQUEST_ALTERNATIVE_VERIFICATION');
  assert.equal(body.riskChanged, false);
  assert.equal(body.detectorEvidenceChanged, false);
  assert.deepEqual(lab.assessments().find((item) => (item as { assessmentId: string }).assessmentId === data.assessmentId), before);
});

test('separate reviewer authentication exposes evidence queue and appends a decision without changing assessment', async () => {
  const binding = await challenge();
  const assessed = await post('/assessment', contract(binding));
  assert.equal(assessed.status, 202);
  const { data } = await assessed.json() as { data: { assessmentId: string; evidenceId: string; assessmentVersion: number; risk: unknown; clientSignals: unknown; automaticRejection: boolean } };
  const before = structuredClone(lab.assessments().find((item) => (item as { assessmentId: string }).assessmentId === data.assessmentId));

  const unauthenticatedQueue = await fetch(`${baseUrl}/review-queue`);
  assert.equal(unauthenticatedQueue.status, 401);
  const userTokenQueue = await fetch(`${baseUrl}/review-queue`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(userTokenQueue.status, 401, 'native/user lab credentials cannot act as reviewer credentials');

  const queue = await fetch(`${baseUrl}/review-queue`, { headers: { authorization: `Bearer ${reviewerToken}` } });
  assert.equal(queue.status, 200);
  const queueData = await queue.json() as { data: Array<{ assessmentId: string; evidenceId: string; limitations: string[] }> };
  assert.ok(queueData.data.some((item) => item.assessmentId === data.assessmentId && item.evidenceId === data.evidenceId));

  const decision = await fetch(`${baseUrl}/review/${data.assessmentId}/decision`, {
    method: 'POST', headers: { authorization: `Bearer ${reviewerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'REQUIRE_ALTERNATIVE_VERIFICATION', note: 'Signal needs an alternative check.' })
  });
  assert.equal(decision.status, 201);
  const decisionData = await decision.json() as { data: { reviewerId: string; assessmentId: string; assessmentVersion: number; action: string }; riskChanged: boolean; detectorEvidenceChanged: boolean; automaticRejection: boolean };
  assert.equal(decisionData.data.reviewerId, 'reviewer-test-01');
  assert.equal(decisionData.data.assessmentId, data.assessmentId);
  assert.equal(decisionData.data.assessmentVersion, data.assessmentVersion);
  assert.equal(decisionData.data.action, 'REQUIRE_ALTERNATIVE_VERIFICATION');
  assert.equal(decisionData.riskChanged, false);
  assert.equal(decisionData.detectorEvidenceChanged, false);
  assert.equal(decisionData.automaticRejection, false);
  assert.deepEqual(lab.assessments().find((item) => (item as { assessmentId: string }).assessmentId === data.assessmentId), before);
  assert.equal(lab.reviewerDecisions().length, 1);
  assert.equal(lab.auditEvents().at(-1)?.action, 'lab.reviewer_decision');
});

test('authentication, missing server context, malformed JSON and audit privacy are enforced', async () => {
  assert.equal((await post('/challenge', { caseId: 'LAB-CASE-001' }, 'wrong-token')).status, 401);
  assert.equal((await post('/challenge', { caseId: 'LAB-NOT-SEEDED' })).status, 404);
  const malformed = await fetch(`${baseUrl}/assessment`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{bad' });
  assert.equal(malformed.status, 400);
  const events = lab.auditEvents();
  assert.ok(events.every((event) => event.actor && event.at && event.action && event.assessmentId));
  assert.ok(events.filter((event) => event.action === 'native.location_integrity_assessed').every((event) => event.trust === 'UNVERIFIED_CLIENT_CLAIM'));
  assert.ok(events.every((event) => !('latitude' in event) && !('longitude' in event) && !('riskScore' in event)));
});

test('local snapshot restores challenges, consumed IDs, assessments, responses, reviewer actions and audit across restart', async (t) => {
  const storageDir = mkdtempSync(join(tmpdir(), 'pinn-integrity-lab-'));
  t.after(() => rmSync(storageDir, { recursive: true, force: true }));
  const storagePath = join(storageDir, 'lab-state.json');
  const firstLab = persistedLab(storagePath);
  const firstServer = await startLocalLab(firstLab);
  const issued = await postTo(firstServer.baseUrl, '/challenge', { caseId: 'LAB-PERSIST-001' });
  assert.equal(issued.status, 201);
  const binding = await issued.json() as Awaited<ReturnType<typeof challenge>>;
  const payload = contract(binding);
  assert.equal((await postTo(firstServer.baseUrl, '/assessment', payload)).status, 202);
  assert.equal((await postTo(firstServer.baseUrl, '/verification-response', {
    caseId: binding.caseId, assessmentId: binding.assessmentId, action: 'PROVIDE_EXPLANATION', explanation: 'Local persistence test context.'
  })).status, 201);
  const decision = await postTo(firstServer.baseUrl, `/review/${binding.assessmentId}/decision`, {
    action: 'REQUIRE_ALTERNATIVE_VERIFICATION', note: 'Persisted reviewer note.'
  }, reviewerToken);
  assert.equal(decision.status, 201);
  await firstServer.close();

  // A fresh lab instance models a process restart: no in-memory maps are reused.
  const restartedLab = persistedLab(storagePath);
  assert.equal(restartedLab.assessments().length, 1);
  assert.equal(restartedLab.verificationResponses().length, 1);
  assert.equal(restartedLab.reviewerDecisions().length, 1);
  assert.equal(restartedLab.auditEvents().length, 3);
  const restartedServer = await startLocalLab(restartedLab);
  t.after(() => restartedServer.close());
  assert.equal((await postTo(restartedServer.baseUrl, '/assessment', payload)).status, 409, 'consumed request and nonce remain rejected after restart');
  const review = await fetch(`${restartedServer.baseUrl}/review/${binding.assessmentId}`, { headers: { authorization: `Bearer ${reviewerToken}` } });
  assert.equal(review.status, 200);
  const reviewData = await review.json() as { data: { decisions: Array<{ note: string | null }>; userResponses: Array<{ explanation: string | null }> } };
  assert.equal(reviewData.data.decisions[0]?.note, 'Persisted reviewer note.');
  assert.equal(reviewData.data.userResponses[0]?.explanation, 'Local persistence test context.');
});

test('persisted challenge expiry is enforced after restart', async (t) => {
  const storageDir = mkdtempSync(join(tmpdir(), 'pinn-integrity-expiry-'));
  t.after(() => rmSync(storageDir, { recursive: true, force: true }));
  const storagePath = join(storageDir, 'lab-state.json');
  let currentTime = Date.now();
  const firstServer = await startLocalLab(persistedLab(storagePath, () => currentTime));
  const issued = await postTo(firstServer.baseUrl, '/challenge', { caseId: 'LAB-PERSIST-001' });
  const binding = await issued.json() as Awaited<ReturnType<typeof challenge>>;
  await firstServer.close();

  currentTime += 60_001;
  const restartedServer = await startLocalLab(persistedLab(storagePath, () => currentTime));
  t.after(() => restartedServer.close());
  assert.equal((await postTo(restartedServer.baseUrl, '/assessment', contract(binding))).status, 410);
});

test('lab rejects client score and routing authority and recomputes a tampered status from signals', async () => {
  const binding = await challenge();
  const base = contract(binding);
  assert.equal((await post('/assessment', { ...base, score: 0 })).status, 400);
  assert.equal((await post('/assessment', { ...base, routing: 'CONTINUE' })).status, 400);

  const statusBinding = await challenge();
  const tamperedStatus = contract(statusBinding, { status: 'NORMAL_SIGNAL' });
  const response = await post('/assessment', tamperedStatus);
  assert.equal(response.status, 202);
  const { data } = await response.json() as { data: { clientSignals: { reportedStatus: string; status: string }; risk: { reviewRouting: string } } };
  assert.equal(data.clientSignals.reportedStatus, 'NORMAL_SIGNAL');
  assert.equal(data.clientSignals.status, 'MOCK_DETECTED');
  assert.equal(data.risk.reviewRouting, 'MANUAL_REVIEW');
});

test('concurrent duplicate submissions consume a persisted challenge exactly once', async (t) => {
  const storageDir = mkdtempSync(join(tmpdir(), 'pinn-integrity-concurrent-'));
  t.after(() => rmSync(storageDir, { recursive: true, force: true }));
  const localServer = await startLocalLab(persistedLab(join(storageDir, 'lab-state.json')));
  t.after(() => localServer.close());
  const issued = await postTo(localServer.baseUrl, '/challenge', { caseId: 'LAB-PERSIST-001' });
  const binding = await issued.json() as Awaited<ReturnType<typeof challenge>>;
  const payload = contract(binding);
  const responses = await Promise.all([
    postTo(localServer.baseUrl, '/assessment', payload),
    postTo(localServer.baseUrl, '/assessment', payload)
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [202, 409]);
  const instance = persistedLab(join(storageDir, 'lab-state.json'));
  assert.equal(instance.assessments().length, 1);
  assert.equal(instance.auditEvents().length, 1);
});
