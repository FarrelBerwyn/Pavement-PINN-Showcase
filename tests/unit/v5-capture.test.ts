import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import express from 'express';
import { V5Store } from '../../server/v5/store';
import { CaptureService, NONCE_TTL_MS, analyseTrace, isCaptureFailure } from '../../server/v5/capture';
import { registerV5Routes } from '../../server/v5/routes';
import { SYSTEM_ACTOR } from '../../src/domain/v5/stateMachine';
import { TEST_PIN, seedOtherAgency, seedWorkspace } from '../helpers/v6Access';
import { inclusionProof, merkleRoot, verifyInclusion } from '../../server/v5/merkle';
import { bannedWordsIn } from '../../src/domain/v5/wording';
import { normalizePdf, renderTemplate, reportProblems } from '../../server/v5/documents';
import { createFingerprintVerificationService } from '../../server/v5/fingerprintVerification';
import { FileFingerprintEventStore } from '../../server/v5/fingerprintEventStore';
import type { FingerprintHmacKeyring } from '../../server/v5/fingerprintReferences';
import { callInferenceBytes } from '../../server/services/inferenceClient';

// Nothing listens here: these tests cover the path with the AI service down.
process.env.INFERENCE_URL = 'http://127.0.0.1:9';
// This file walks many separate citizens from one test IP within a minute; the per-IP device-session
// limit (10/min in production) is raised for this harness only through its documented env override.
process.env['V5_SESSION-ISSUE_LIMIT'] = '100';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'v5-cap-'));
const JPEG = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
const GPS = { lat: -6.2, lon: 106.85, accuracyM: 8, speedMps: 0 };

test('live capture only: no file input on the capture and citizen screens', () => {
  for (const file of ['src/features/roles/Capture.tsx', 'src/features/roles/StaffPages.tsx', 'src/features/roles/CitizenReports.tsx', 'src/features/community-reports/ReportRoadIssueCard.tsx', 'src/features/community-reports/ReportExtraAngles.tsx', 'src/features/community-reports/LongDamageWalk.tsx']) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /type=["']file["']/, file);
  }
});

test('nothing of the old sample mode is left in the app', () => {
  for (const dir of ['public/demo', 'public/photos', 'public/test-fixtures', 'public/dataset-reference/rdd2022']) assert.equal(fs.existsSync(dir), false, dir);
  for (const file of ['src/features/roles/Capture.tsx', 'src/features/roles/PublicPages.tsx', 'src/features/roles/TrackPages.tsx', 'src/features/roles/StaffPages.tsx', 'src/features/roles/api.ts', 'src/pages/roles/RolePages.tsx', 'server/v5/routes.ts', 'server/v5/capture.ts']) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /demo|sampleId|fast-forward/i, file);
  }
});

test('a citizen is never asked for depth (C-2.6)', () => {
  // The report screen fixes depth at "not measured"; no field or label asks for it.
  const text = fs.readFileSync('src/features/community-reports/ReportRoadIssueCard.tsx', 'utf8');
  assert.match(text, /estimatedDepthCm: 0,/);
  assert.doesNotMatch(text, /<(input|label)[^>]*(depth|kedalaman)/i);
  assert.doesNotMatch(text, />\s*Kedalaman/);
});

test('citizen submit presents an explicit location warning and gates send on confirmation', () => {
  const source = fs.readFileSync('src/features/community-reports/ReportRoadIssueCard.tsx', 'utf8');
  assert.match(source, /Konfirmasi lokasi sebelum mengirim/);
  assert.match(source, /Jangan menggunakan Fake GPS/);
  assert.match(source, /Browser tidak dapat memastikan lokasi fisik/);
  assert.match(source, /checked=\{locationConfirmed\}/);
  assert.match(source, /disabled=\{!locationConfirmed \|\| isSubmitting\}/);
  // The warning comes from the backend P1 preflight (no browser-computed status), and the
  // confirmation names the assessment the citizen saw so the server can bind it.
  assert.doesNotMatch(source, /locationNeedsWarning/, 'no client-side static location warning');
  assert.match(source, /<LocationPreflightPanel state=\{preflight\} onRetry=/);
  assert.match(source, /runLocationPreflight\(snapshot\)/);
  assert.match(source, /locationConfirmation: confirmationFor\(confirmedCheck, /);
  assert.match(source, /disabled=\{preflight\.kind === 'IDLE' \|\| preflight\.kind === 'CHECKING'\}/, 'cannot confirm before the backend answers');
});

test('active citizen submission renders the server location-integrity assessment without calling unavailable normal', () => {
  const source = fs.readFileSync('src/features/community-reports/ReportRoadIssueCard.tsx', 'utf8');
  const submit = fs.readFileSync('src/features/roles/submitReport.ts', 'utf8');
  assert.match(submit, /locationIntegrity: CitizenLocationIntegritySummary/);
  assert.match(source, /setServerLocationIntegrity\(sent\.locationIntegrity\)/);
  assert.match(source, /server-location-integrity/);
  assert.match(source, /Pemeriksaan mock-location native tidak tersedia melalui browser/);
  assert.match(source, /Hal ini bukan bukti lokasi fisik/);
  assert.match(source, /setShowLocationConfirmation\(false\); handleDetectGps\(\)/, 'the citizen recheck action requests a new browser fix');
});

test('spoofing wording is shown only when the backend raised a spoofing indication', () => {
  const source = fs.readFileSync('src/features/community-reports/ReportRoadIssueCard.tsx', 'utf8');
  // Raised means SUSPICIOUS or MOCK_DETECTED; NORMAL, LOW_QUALITY, SIGNAL_UNAVAILABLE and an
  // unavailable check are not.
  assert.match(source, /const preflightSpoofingRaised = preflight\.kind === 'RESULT' && \(preflight\.assessment\.status === 'SUSPICIOUS' \|\| preflight\.assessment\.status === 'MOCK_DETECTED'\);/);
  assert.match(source, /const submittedSpoofingRaised = serverLocationIntegrity\?\.status === 'MOCK_DETECTED' \|\| serverP1\?\.status === 'SUSPICIOUS' \|\| serverP1\?\.status === 'MOCK_DETECTED';/);
  // The Fake GPS reminder lives only in the raised branch of the dialog.
  const dialog = source.match(/\{preflightSpoofingRaised\s*\?\s*(<p[^]*?<\/p>)\s*:\s*(<p[^]*?<\/p>)\}/);
  assert.ok(dialog, 'the dialog intro is chosen by preflightSpoofingRaised');
  assert.match(dialog[1], /Jangan menggunakan Fake GPS/);
  assert.doesNotMatch(dialog[2], /Fake GPS|manipulasi|mock-location/i);
  assert.equal(source.match(/Jangan menggunakan Fake GPS/g)?.length, 1, 'no unconditional copy of the reminder');
  // The mock-location notes after submission sit inside the raised branch only.
  const after = source.match(/\{submittedSpoofingRaised \? <div data-testid="server-location-integrity-spoofing-note"[^]*?<\/div> : ([^}]*)\}/);
  assert.ok(after, 'the post-submit notes are gated by submittedSpoofingRaised');
  assert.match(after[0], /Pemeriksaan mock-location native tidak tersedia melalui browser/);
  assert.doesNotMatch(after[1], /Fake GPS|manipulasi|mock-location/i);
  assert.equal(source.match(/Pemeriksaan mock-location native tidak tersedia melalui browser/g)?.length, 1);
});

test('nonce: reuse and expiry are refused', async () => {
  const service = new CaptureService(tmp());
  const { nonce } = service.issueNonce('dev-1', 'REPORT');
  assert.equal(service.checkNonce(nonce, 'dev-2'), 'NONCE_INVALID', 'bound to its owner');
  assert.equal(service.checkNonce(nonce, 'dev-1'), null);
  assert.equal(service.checkNonce(nonce, 'dev-1'), 'NONCE_REUSED');
  const old = service.issueNonce('dev-1', 'REPORT', 1000);
  assert.equal(service.checkNonce(old.nonce, 'dev-1', 1000 + NONCE_TTL_MS + 1), 'NONCE_EXPIRED');
  assert.equal(service.checkNonce('made-up', 'dev-1'), 'NONCE_INVALID');
});

test('capture refuses bad nonces, vehicle speed and a photo it cannot blur, but records poor GPS quality', async () => {
  const s = new CaptureService(tmp());
  const base = { ownerId: 'd', image: JPEG, kind: 'OVERVIEW', gps: GPS, motionSamples: 3 };
  const code = async (extra: Record<string, unknown>) => {
    const r = await s.capture({ ...base, nonce: s.issueNonce('d', 'REPORT').nonce, ...extra });
    assert.ok(isCaptureFailure(r));
    return isCaptureFailure(r) ? r.code : '';
  };
  assert.equal(await code({ nonce: 'nope' }), 'NONCE_INVALID');
  const poorGpsService = new CaptureService(tmp(), true);
  const poorGps = await poorGpsService.capture({ ...base, nonce: poorGpsService.issueNonce('d', 'REPORT').nonce, gps: { ...GPS, accuracyM: 120 } });
  assert.ok(!isCaptureFailure(poorGps));
  if (!isCaptureFailure(poorGps)) {
    assert.equal(poorGps.checks.gps, 'POOR_120M');
    assert.ok(poorGps.warnings.some((warning) => warning.includes('Location quality is limited')));
  }
  assert.equal(await code({ gps: null }), 'NO_GPS');
  assert.equal(await code({ gps: { ...GPS, speedMps: 8 } }), 'SPEED_LOCK');
  assert.equal(await code({ near: { latE6: -6300000, lonE6: 106850000, maxM: 50 } }), 'OFF_SITE');
  assert.equal(await code({ image: 'data:image/png;base64,AAAA' }), 'VALIDATION');
  assert.equal(await code({}), 'PRIVACY_UNAVAILABLE');
});

test('strict capture refuses an inference response with no privacy model and stores no image', async () => {
  const stub = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ phash: '0123456789abcdef', faces_blurred: null, plates_blurred: null, width: 1, height: 1, jpeg_base64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') }));
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const previousUrl = process.env.INFERENCE_URL;
  process.env.INFERENCE_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  const dir = tmp();
  try {
    const service = new CaptureService(dir);
    const result = await service.capture({ ownerId: 'strict-owner', image: JPEG, kind: 'OVERVIEW', nonce: service.issueNonce('strict-owner', 'REPORT').nonce, gps: GPS, motionSamples: 1 });
    assert.ok(isCaptureFailure(result));
    if (isCaptureFailure(result)) assert.equal(result.code, 'PRIVACY_MODEL_UNAVAILABLE');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'evidence')), []);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'originals')), []);
  } finally {
    if (previousUrl === undefined) delete process.env.INFERENCE_URL;
    else process.env.INFERENCE_URL = previousUrl;
    await new Promise<void>((resolve, reject) => stub.close((error) => error ? reject(error) : resolve()));
  }
});

test('a failed or refused AI analysis is recorded as unavailable with its reason, never as zero detections', async () => {
  let mode: 'FAILED_200' | 'REFUSED_422' | 'OK' = 'FAILED_200';
  const okPrivacy = { phash: '0123456789abcdef', faces_blurred: 0, plates_blurred: null, width: 1, height: 1, jpeg_base64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64') };
  const stub = createServer((req, res) => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    req.resume();
    req.on('end', () => {
      if (req.url?.startsWith('/v1/image/evidence')) return send(200, okPrivacy);
      if (req.url?.startsWith('/v1/cv/analyze-image')) {
        if (mode === 'FAILED_200') return send(200, { status: 'failed', failure: { code: 'IMAGE_UNUSABLE', message: 'Image is too small (1x1).' }, detections: [], image: { width: 1, height: 1 } });
        if (mode === 'REFUSED_422') return send(422, { detail: { code: 'INVALID_IMAGE', message: 'Image could not be decoded.' } });
        return send(200, { status: 'completed', image: { width: 1, height: 1 }, model: { detector: { modelId: 'rdd-test', device: 'CPU' } }, detections: [] });
      }
      return send(404, {});
    });
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const previousUrl = process.env.INFERENCE_URL;
  process.env.INFERENCE_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  try {
    // A fresh store per scenario: the stub returns one perceptual hash, which would read as a reused photo.
    const take = async () => {
      const service = new CaptureService(tmp());
      const r = await service.capture({ ownerId: 'ai-owner', image: JPEG, kind: 'OVERVIEW', nonce: service.issueNonce('ai-owner', 'REPORT').nonce, gps: GPS, motionSamples: 1 });
      assert.ok(!isCaptureFailure(r), JSON.stringify(r));
      return isCaptureFailure(r) ? null! : r;
    };
    const failed = await take();
    assert.equal(failed.ai.status, 'MODEL_UNAVAILABLE', 'a failed analysis is not a REAL result with zero detections');
    assert.deepEqual(failed.ai.failure, { code: 'IMAGE_UNUSABLE', message: 'Image is too small (1x1).' });
    mode = 'REFUSED_422';
    const refused = await take();
    assert.equal(refused.ai.status, 'MODEL_UNAVAILABLE');
    assert.equal(refused.ai.failure?.code, 'INVALID_IMAGE');
    mode = 'OK';
    const real = await take();
    assert.equal(real.ai.status, 'REAL');
    assert.equal(real.ai.modelId, 'rdd-test');
  } finally {
    if (previousUrl === undefined) delete process.env.INFERENCE_URL;
    else process.env.INFERENCE_URL = previousUrl;
    await new Promise<void>((resolve, reject) => stub.close((error) => error ? reject(error) : resolve()));
  }
});

test('inference byte timeout is reported as unavailable, never as a successful result', async () => {
  const slow = createServer((_req, _res) => { /* intentionally withhold response to exercise timeout handling */ });
  await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
  const previousUrl = process.env.INFERENCE_URL;
  process.env.INFERENCE_URL = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
  try {
    const result = await callInferenceBytes('/v1/image/evidence', Buffer.from('test-timeout'), 'image/jpeg', 25);
    assert.deepEqual(result, { ok: false, status: 503, unavailable: true, message: 'Inference service timed out.' });
  } finally {
    if (previousUrl === undefined) delete process.env.INFERENCE_URL;
    else process.env.INFERENCE_URL = previousUrl;
    slow.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => slow.close((error) => error ? reject(error) : resolve()));
  }
});

test('without the AI service nothing is made up: no detection, no blur claim', async () => {
  const s = new CaptureService(tmp(), true);
  const r = await s.capture({ ownerId: 'd', image: JPEG, kind: 'OVERVIEW', nonce: s.issueNonce('d', 'R').nonce, gps: GPS, motionSamples: 1 });
  assert.ok(!isCaptureFailure(r));
  if (isCaptureFailure(r)) return;
  assert.equal(r.captureTrust, 'LIVE_NONCE');
  assert.equal(r.ai.status, 'MODEL_UNAVAILABLE', 'a stopped AI service is reported, not hidden');
  assert.equal(r.ai.detections.length, 0, 'no made-up detection');
  assert.equal(r.privacy.status, 'NOT_AVAILABLE');
  assert.equal(r.privacy.platesBlurred, null, 'plate blur is never claimed');
});

test('evidence is single use across cases and bound to who took it', async () => {
  const s = new CaptureService(tmp(), true);
  const r = await s.capture({ ownerId: 'd', image: JPEG, kind: 'OVERVIEW', nonce: s.issueNonce('d', 'R').nonce, gps: GPS, motionSamples: 1 });
  assert.ok(!isCaptureFailure(r));
  if (isCaptureFailure(r)) return;
  const other = s.claim([r.id], 'someone-else', 'C1');
  assert.ok(isCaptureFailure(other) && other.code === 'FORBIDDEN');
  assert.ok(!isCaptureFailure(s.claim([r.id], 'd', 'C1')));
  const again = s.claim([r.id], 'd', 'C2');
  assert.ok(isCaptureFailure(again) && again.code === 'DUPLICATE_EVIDENCE');
});

test('originals are deleted after 7 days', async () => {
  const dir = tmp();
  const s = new CaptureService(dir, true);
  fs.writeFileSync(path.join(dir, 'originals', 'EV-x.enc'), 'x');
  assert.equal(s.purgeOriginals(Date.now()), 0);
  assert.equal(s.purgeOriginals(Date.now() + 8 * 86_400_000), 1);
  assert.equal(fs.existsSync(path.join(dir, 'originals', 'EV-x.enc')), false);
});

test('trace length and quality from synthetic walks (05 §6.4)', () => {
  const walk = (n: number, stepDeg: number, dtMs: number, acc = 4) => Array.from({ length: n }, (_, i) => ({ lat: -6.2 + i * stepDeg, lon: 106.85, accuracyM: acc, t: i * dtMs }));
  const good = analyseTrace(walk(21, 0.00001, 2000), 3);
  assert.ok(Math.abs(good.lengthM - 22.3) < 0.5, String(good.lengthM));
  assert.equal(good.quality, 'HIGH');
  assert.equal(good.longEnough, true);
  assert.equal(good.enoughPhotos, true);
  const driving = analyseTrace(walk(10, 0.0001, 1000), 3);
  assert.ok(driving.flags.includes('SPEED'));
  const gaps = analyseTrace(walk(6, 0.00001, 20000), 3);
  assert.ok(gaps.flags.includes('GAPS'));
  assert.equal(gaps.quality, 'LOW');
  assert.equal(analyseTrace(walk(4, 0.00001, 2000), 2).enoughPhotos, false);
  assert.equal(analyseTrace(walk(3, 0.00001, 2000), 3).longEnough, false);
  assert.equal(analyseTrace(walk(10, 0.00001, 2000, 50), 3).points, 0, 'poor fixes are dropped');
});

test('Merkle: every inclusion proof verifies, and a wrong leaf fails (RFC 6962)', () => {
  for (const size of [1, 2, 3, 7, 8, 13]) {
    const leaves = Array.from({ length: size }, (_, i) => `event-${i}`);
    const root = merkleRoot(leaves);
    leaves.forEach((leaf, i) => {
      const proof = inclusionProof(leaves, i);
      assert.equal(verifyInclusion(leaf, i, size, proof, root), true, `${size}/${i}`);
      assert.equal(verifyInclusion('tampered', i, size, proof, root), false);
    });
  }
  assert.notEqual(merkleRoot(['a', 'b']), merkleRoot(['b', 'a']));
});

const placeholderValues = (html: string) => Object.fromEntries([...html.matchAll(/\{\{([a-z_]+)\}\}/g)].map((m) => [m[1], '']));

test('the report template has no government kop or emblem, and says it is not official', () => {
  const template = fs.readFileSync('docs/v5/templates/audit_report_independent.html', 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const body = template.slice(template.indexOf('<body>'));
  assert.match(body, /bukan naskah dinas/i);
  assert.doesNotMatch(body, /<img/i, 'no image in the template; only the QR fragment is added');
  assert.doesNotMatch(body, /garuda|pemerintah provinsi|kementerian/i);
});

test('the renderer fails on unknown placeholders and the wording check catches accusations', () => {
  const template = fs.readFileSync('docs/v5/templates/audit_report_independent.html', 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  assert.throws(() => renderTemplate({}), /Unknown template placeholders/);
  const html = renderTemplate(placeholderValues(template));
  assert.deepEqual(reportProblems(html), [], 'the legal disclaimer does not trip the checker');
  assert.ok(reportProblems(`${html}<p>ada korupsi di sini</p>`).length > 0);
  assert.ok(bannedWordsIn('fraud').length > 0);
});

test('PDF clock normalisation repeats bytes for the same snapshot (IN-3)', () => {
  const a = Buffer.from("/CreationDate (D:20261101120000+00'00') x /ModDate (D:20261101120000+00'00')", 'latin1');
  const b = Buffer.from("/CreationDate (D:20261101120755+00'00') x /ModDate (D:20261101120755+00'00')", 'latin1');
  const t = '2026-11-01T03:00:00.000Z';
  assert.deepEqual(normalizePdf(a, t), normalizePdf(b, t));
  assert.equal(normalizePdf(a, t).length, a.length, 'offsets in the file stay valid');
  assert.match(normalizePdf(a, t).toString('latin1'), /D:20261101030000/);
});

// Whole API, AI service down: the workflow still completes and says what was not computed.
let server: Server;
let base = '';
let apiStore: V5Store;
let apiDataDir = '';

const call = async (url: string, opts: { token?: string; body?: unknown; idempotencyKey?: string } = {}) => {
  const res = await fetch(`${base}${url}`, { method: opts.body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token, 'x-v6-pin': TEST_PIN } : {}), ...(opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}) }, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, body: (type.includes('json') ? await res.json() : await res.text()) as any };
};
let codes: Record<string, string> = {};
const login = async (accountId: string) => (await call('/api/v6/session', { body: { code: codes[accountId], pin: TEST_PIN } })).body.data.token as string;
const AT = { lat: -6.2006, lon: 106.8574, accuracyM: 8, speedMps: 0 };
const FP_EVENT_ID = 'evt_20261125.AbCdEf012';
const FP_CAPTURE_SESSION = '456e7890-e89b-42d3-a456-426614174000';
const FP_IDEMPOTENCY_KEY = 'ppReportKey_0123456789abcdef';
const FP_KEYRING: FingerprintHmacKeyring = { activeVersion: 'test-v1', keys: { 'test-v1': Buffer.from('test-fingerprint-reference-key-32-bytes') } };
const FP_LINKED_ID = createHash('sha256').update(`pavement-pinn:fingerprint-link:v1:${FP_IDEMPOTENCY_KEY}:${FP_CAPTURE_SESSION}`).digest('hex');

async function shot(token: string, _name: string, kind: string, stage?: string) {
  const evidenceDigest = createHash('sha256').update(Buffer.from(JPEG.split(',')[1], 'base64')).digest('hex');
  const { nonce } = (await call('/api/v5/capture/nonce', { token, body: { action: kind, evidenceDigest } })).body.data;
  const r = await call('/api/v5/evidence', { token, body: { nonce, image: JPEG, kind, stage, gps: AT, motionSamples: 1, clientTime: new Date().toISOString() } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data.id as string;
}

before(async () => {
  const app = express();
  app.use(express.json({ limit: '7mb' }));
  const router = express.Router();
  apiDataDir = tmp();
  codes = { ...seedWorkspace(apiDataDir), ...seedOtherAgency(apiDataDir) };
  apiStore = registerV5Routes(router, {
    dataDir: apiDataDir,
    lenientCapture: true,
    fingerprintVerification: createFingerprintVerificationService({ enabled: true, secretKey: 'test-server-secret', region: 'ap', timeoutMs: 1000 }, async (url, init) => {
      assert.match(String(url), /\/v4\/events\/evt_20261125\.AbCdEf012$/);
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer test-server-secret');
      return new Response(JSON.stringify({ event_id: FP_EVENT_ID, linked_id: FP_LINKED_ID, timestamp: Date.now(), source: 'browser', sdk: { platform: 'js' }, identification: { visitor_id: 'test-visitor-secret-value', confidence: { score: 0.9 } }, bot: 'bad', vpn: true, vpn_confidence: 'medium', proxy: true, proxy_confidence: 'low', tampering: true, tampering_confidence: 'medium', location_spoofing: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }, Date.now, new FileFingerprintEventStore(path.join(apiDataDir, 'v5', 'fingerprint-integrity.json'), FP_KEYRING))
  }).store;
  app.use(router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => { server.close(); });

test('API walkthrough: report to accepted repair, every number from a real path', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const overview = await shot(device, 'pothole', 'OVERVIEW');
  const captureSessionId = FP_CAPTURE_SESSION;
  const gpsSamples = [
    { sequence: 1, lat: AT.lat, lon: AT.lon, accuracyM: 8, t: Date.now() - 4_000, speedMps: null, altitudeM: null, headingDeg: null },
    // Deliberately inconsistent client claim exercises shadow scoring; it must not reject the report.
    { sequence: 2, lat: AT.lat + 0.2, lon: AT.lon + 0.2, accuracyM: 8, t: Date.now() - 2_000, speedMps: null, altitudeM: null, headingDeg: null }
  ];
  const reportBody = { mode: 'SINGLE', evidenceIds: [overview], lat: AT.lat, lon: AT.lon, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() }, captureSessionId, gpsSamples, fingerprintEventId: FP_EVENT_ID, fingerprintSignals: { vpn: false, bot: 'not_detected', location_spoofing: false }, sizeBand: 'M', classGuess: null };
  const sent = await call('/api/v5/cases', { token: device, body: reportBody, idempotencyKey: FP_IDEMPOTENCY_KEY });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const { caseId, publicCode } = sent.body.data;
  assert.equal(sent.body.data.state, 'TRIAGE', 'screening never accepts on its own');
  assert.equal(sent.body.data.screening.status, 'MODEL_UNAVAILABLE');
  assert.equal(sent.body.data.state, 'TRIAGE', 'high shadow location indicators do not prevent report submission');
  assert.equal('locationRiskAssessment' in sent.body.data, false, 'shadow assessment is not exposed in citizen response');
  const persisted = apiStore.get(caseId)!;
  assert.equal(persisted.locationSamples?.captureSessionId, captureSessionId);
  assert.deepEqual(persisted.locationSamples?.samples.map((s) => s.sequence), [1, 2]);
  assert.equal(persisted.locationSamples?.samples[0].speedMps, null, 'unavailable sensor values remain unavailable');
  assert.equal(persisted.locationRiskAssessment?.mode, 'SHADOW');
  assert.equal(persisted.browserDeviceIntelligence?.status, 'VERIFIED');
  assert.equal(persisted.browserDeviceIntelligence?.signals.bot.status, 'SUSPICIOUS');
  assert.equal(persisted.browserDeviceIntelligence?.signals.vpn.status, 'SUSPICIOUS', 'client-forged safe values cannot override independently fetched provider data');
  assert.equal(persisted.browserDeviceIntelligence?.signals.geoSpoofing.status, 'UNSUPPORTED');
  const shadowEvent = apiStore.eventsFor(caseId, 'prod').find((event) => event.type === 'location.shadow_assessed');
  const botAuditSignal = (shadowEvent?.payload.browser_device_signals as Record<string, { confidence_bps?: unknown }> | undefined)?.bot;
  assert.equal(botAuditSignal?.confidence_bps, 5500, 'fractional provider confidence is stored in the integer-only audit chain as basis points');
  assert.ok((persisted.locationRiskAssessment?.score ?? 0) > 0);
  assert.ok(persisted.locationRiskAssessment?.reasons.some((reason) => reason.code === 'SAMPLE_MOVEMENT_IMPLAUSIBLE'));
  assert.equal(persisted.locationRiskAssessment?.reasons.some((reason) => reason.code === 'PHOTO_EXIF_LOCATION_MISMATCH'), false, 'missing EXIF GPS is unavailable, not fraud');
  assert.equal(persisted.state, 'TRIAGE');
  assert.equal(persisted.hazard, false, 'location assessment does not alter hazard/severity fields');
  assert.ok(apiStore.eventsFor(caseId, 'prod').some((event) => event.type === 'location.shadow_assessed'));
  assert.equal(sent.body.data.locationWarningLevel, 'NORMAL');
  assert.deepEqual(sent.body.data.locationIntegrity, {
    assessmentId: persisted.riskAssessments?.at(-1)?.assessmentId,
    assessedAt: persisted.riskAssessments?.at(-1)?.at,
    assessmentVersion: 1,
    status: 'SIGNAL_UNAVAILABLE',
    quality: 'NOT_ASSESSED',
    freshness: 'NOT_ASSESSED',
    reasonCodes: ['NATIVE_MOCK_SIGNAL_UNAVAILABLE']
  }, 'browser geolocation cannot claim that no native mock flag was reported');
  assert.equal('locationRiskAssessment' in sent.body.data, false, 'citizen receives no shadow score');
  assert.equal('latitude' in sent.body.data.locationIntegrity, false, 'citizen integrity projection excludes coordinates');
  assert.equal('verification' in sent.body.data, false, 'citizen submission response must not reveal internal risk scores or signals');
  const replay = await call('/api/v5/cases', { token: device, body: reportBody, idempotencyKey: FP_IDEMPOTENCY_KEY });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.data.caseId, caseId, 'same event/idempotency key replay returns the original case');
  assert.deepEqual(replay.body, sent.body, 'idempotent replay has stable response semantics');
  const internal = await call(`/api/v5/cases/${caseId}/review-detail`, { token: await login('ACC-COORD') });
  assert.equal(internal.status, 200);
  assert.equal(internal.body.data.locationIntegrity.platformMockSignal, 'UNAVAILABLE');
  assert.equal(internal.body.data.locationIntegrity.status, 'SIGNAL_UNAVAILABLE');
  assert.equal(internal.body.data.locationIntegrity.adapterSource, 'PWA_BROWSER');
  assert.equal(internal.body.data.locationIntegrity.mockDetected, null);
  assert.equal(internal.body.data.assessments[0].locationIntegrity.status, 'SIGNAL_UNAVAILABLE');
  assert.equal(internal.body.data.locationRiskAssessment.mode, 'SHADOW');
  assert.equal(internal.body.data.browserDeviceIntelligence.status, 'VERIFIED');
  assert.equal(internal.body.data.browserDeviceIntelligence.signals.vpn.status, 'SUSPICIOUS');
  assert.equal(JSON.stringify(sent.body).includes('browserDeviceIntelligence'), false, 'external provider assessment is never returned to the reporting citizen');
  assert.equal((await call(`/api/v5/cases/${caseId}/review-detail`, { token: device })).status, 403, 'citizen cannot read reviewer details');
  assert.match(internal.body.data.evidence[0].imageUrl, /\/original$/);
  const originalResponse = await fetch(`${base}${internal.body.data.evidence[0].imageUrl}`, { headers: { 'x-v5-session': await login('ACC-COORD'), 'x-v6-pin': TEST_PIN } });
  assert.equal(originalResponse.status, 200);
  assert.match(originalResponse.headers.get('cache-control') ?? '', /no-store/);
  assert.deepEqual(Buffer.from(await originalResponse.arrayBuffer()), Buffer.from(JPEG.split(',')[1], 'base64'), 'reviewer endpoint decrypts the exact stored original bytes');
  assert.ok(apiStore.eventsFor(caseId, 'prod').some((e) => e.type === 'evidence.original_accessed' && e.payload.evidence_id === overview));
  assert.equal((await call(`/api/v5/evidence/${overview}/original`, { token: device })).status, 403, 'citizen cannot open raw original evidence');
  const publicTrack = await call(`/api/v5/public/track/${publicCode}`);
  assert.equal(JSON.stringify(publicTrack.body).includes('riskAssessments'), false, 'public tracking must not expose internal scores/history');
  assert.equal(JSON.stringify(publicTrack.body).includes('locationIntegrity'), false, 'public tracking must not expose internal integrity details');

  const coord = await login('ACC-COORD');
  const act = async (token: string, action: string, body: Record<string, unknown> = {}) => {
    const c = (await call(`/api/v5/cases/${caseId}`, { token })).body.data;
    return call(`/api/v5/cases/${caseId}/transitions`, { token, body: { action, expectedVersion: c.version, ...body } });
  };
  const ok = (r: { status: number; body: any }) => assert.equal(r.status, 200, JSON.stringify(r.body));
  ok(await act(coord, 'ACCEPT', { reason: 'Photo shows road damage here.', damageClass: 'POTHOLE' }));
  ok(await act(coord, 'ASSIGN_INSPECTION', { inspectorAccountId: 'ACC-INSPECT', dueAt: '2027-01-01T00:00:00.000Z' }));

  const insp = await login('ACC-INSPECT');
  const evidenceIds = [await shot(insp, 'pothole', 'OVERVIEW'), await shot(insp, 'marker-card', 'MARKER_NADIR'), await shot(insp, 'ruler', 'DEPTH_RULER')];
  // The client cannot claim a marker or a ruler match: the server overwrites both.
  ok(await act(insp, 'SUBMIT_INSPECTION', { verdict: 'CONFIRMED', classConfirmed: 'POTHOLE', lengthMm: 800, widthMm: 600, depthMmTyped: 70, evidenceIds, markerDetected: true, rulerCheck: 'MATCH' }));
  const inspected = (await call(`/api/v5/cases/${caseId}`, { token: insp })).body.data;
  assert.equal(inspected.inspection.rulerCheck, 'AI_UNREADABLE');
  assert.equal(inspected.inspection.areaStatus, 'AI_ESTIMATE', 'with the marker service down the size is not MEASURED');
  ok(await act(coord, 'VERIFY_INSPECTION', { reason: 'Measurements and photos are complete.', acknowledgeRulerMismatch: true }));

  const pinn = await call(`/api/v5/cases/${caseId}/pinn`, { token: insp, body: { esalYear: 250000 } });
  assert.equal(pinn.body.data.run.status, 'PINN_UNAVAILABLE', 'no invented life range');
  const cost = await call(`/api/v5/cases/${caseId}/cost`, { token: insp, body: { mix: 'AC_WC', reportedSpendIdr: 1200000 } });
  assert.deepEqual(cost.body.data.cost.fairCostIdr, { low: 388993, mid: 434904, high: 506904 }, 'worked example 8.1 through the API');
  const sizeInputs = (cost.body.data.cost.inputs as { key: string; status: string }[]).filter((x) => x.key === 'L' || x.key === 'W');
  assert.deepEqual(sizeInputs.map((x) => x.status), ['INPUT', 'INPUT'], 'a typed size is the inspector input, not an AI estimate');
  assert.equal(cost.body.data.case.flags[0].code, 'NEEDS_CLARIFICATION_COST');
  assert.ok(cost.body.data.case.flags[0].text.includes('bukan temuan audit'));

  ok(await act(insp, 'PROPOSE_PLAN', { repairType: 'HOT_MIX_FULL_DEPTH_PATCH', category: 'PERMANENT', urgency: 'PRIORITY', rationale: 'Deep pothole.', areaCm2: 999, thicknessMm: 1, volumeCm3: 1 }));
  const planned = (await call(`/api/v5/cases/${caseId}`, { token: insp })).body.data;
  assert.equal(planned.plan.areaCm2, 16800, 'quantities come from the measurements, not the request');

  const blocked = await act(await login('ACC-INSPECT-AS-APPROVER'), 'APPROVE_PLAN', { reason: 'Looks fine to me today.', budgetSource: 'APBD' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.rule, 'SOD-2');
  const approver = await login('ACC-APPROVE');
  ok(await act(approver, 'APPROVE_PLAN', { reason: 'Fair cost and size look right.', budgetSource: 'APBD' }));

  const sameCrew = await act(coord, 'ISSUE_WORK_ORDER', { type: 'SWAKELOLA', executorName: 'Regu Uji', supervisorAccountId: 'ACC-CREW', targetDate: '2027-01-01T00:00:00.000Z' });
  assert.equal(sameCrew.status, 400, 'the crew cannot be chosen as supervisor');
  const issued = await act(coord, 'ISSUE_WORK_ORDER', { type: 'SWAKELOLA', executorName: 'Regu Uji', supervisorAccountId: 'ACC-SUPERVISE', targetDate: '2027-01-01T00:00:00.000Z' });
  ok(issued);

  assert.equal(issued.body.data.guestBadge.url, `${base}/PavementPinn/login/#kode=${issued.body.data.guestBadge.code}`, 'the guest QR opens the app login under its base path');
  const crew = (await call('/api/v6/session', { body: { code: issued.body.data.guestBadge.code } })).body.data.token as string;
  // The contractor's guest badge sees the work, not the review: no risk scores, device signals,
  // GPS trail or location checks, and no internal review events.
  const crewView = (await call(`/api/v5/cases/${caseId}`, { token: crew })).body.data;
  assert.equal(crewView.id, caseId);
  for (const hidden of ['fraudReview', 'riskAssessments', 'locationRiskAssessment', 'browserDeviceIntelligence', 'locationSamples', 'locationIntegrity', 'idempotencyResponse']) assert.equal(crewView[hidden], undefined, `crew sees ${hidden}`);
  assert.ok(crewView.plan && crewView.inspection, 'the crew still sees the plan and the measurements');
  assert.ok(apiStore.get(caseId)!.fraudReview, 'the stored case keeps them');
  const crewList = (await call('/api/v5/cases', { token: crew })).body.data as Record<string, unknown>[];
  assert.deepEqual(crewList.map((x) => x.id), [caseId]);
  assert.equal(crewList[0].fraudReview, undefined);
  const crewEvents = (await call(`/api/v5/cases/${caseId}/events`, { token: crew })).body.data;
  assert.equal(crewEvents.verify.ok, true);
  for (const e of crewEvents.events as { type: string }[]) assert.doesNotMatch(e.type, /^(location|location_integrity)\.|risk|fraud|idempotency|original_accessed/, `crew sees event ${e.type}`);
  assert.ok((crewEvents.events as { type: string }[]).some((e) => e.type === 'work_order.issued'));
  const stage = async (s: string, values?: Record<string, unknown>) => ok(await call(`/api/v5/cases/${caseId}/stage-evidence`, { token: crew, body: { evidenceId: await shot(crew, `stage-${s.toLowerCase().replace(/_/g, '-')}`, 'WORK_STAGE', s), values } }));
  const firstStage = await call(`/api/v5/cases/${caseId}/stage-evidence`, { token: crew, body: { evidenceId: await shot(crew, 'stage-before', 'WORK_STAGE', 'BEFORE') } });
  ok(firstStage);
  assert.equal(firstStage.body.data.case.fraudReview, undefined, 'the stage response uses the crew view too');
  assert.equal((await act(crew, 'START_WORK', { useSavedStages: true })).status, 400, 'cut edges are still missing');
  await stage('CUT_EDGES');
  const started = await act(crew, 'START_WORK', { useSavedStages: true });
  ok(started);
  assert.equal(started.body.data.case.riskAssessments, undefined, 'the transition response uses the crew view too');
  for (const s of ['CLEAN_DRY', 'TACK_COAT', 'DELIVERY_TICKET', 'MIX_TEMP_TRUCK', 'COMPACTION', 'AFTER']) await stage(s);
  assert.equal((await act(crew, 'SUBMIT_WORK_EVIDENCE', { useSavedStages: true })).status, 400, 'mix temperature is still missing');
  await stage('MIX_TEMP_MAT', { temperatureC: 100 });
  ok(await act(crew, 'SUBMIT_WORK_EVIDENCE', { useSavedStages: true, declared: { tonnageKg: 900, reportedSpendIdr: 1200000 } }));
  const submitted = (await call(`/api/v5/cases/${caseId}`, { token: crew })).body.data;
  const codes = submitted.flags.map((f: { code: string }) => f.code);
  assert.ok(codes.includes('LOW_MIX_TEMPERATURE'), 'a low temperature is an indication, not a rejection');
  assert.ok(codes.includes('QUANTITY_DIFFERENCE'));

  const sup = await login('ACC-SUPERVISE');
  assert.equal((await act(sup, 'VERIFY_WORK', {})).status, 400, 'the supervisor needs an own photo');
  ok(await act(sup, 'VERIFY_WORK', { evidenceIds: [await shot(sup, 'stage-supervisor-after', 'WORK_STAGE', 'SUPERVISOR_AFTER')] }));
  ok(await act(approver, 'ACCEPT_WORK', { reason: 'The supervisor checked every stage.', maintenanceMonths: 6, phoDate: new Date().toISOString() }));

  const track = (await call(`/api/v5/public/track/${publicCode}`)).body.data;
  assert.equal(track.stateLabel, 'Repaired — under watch');
  assert.deepEqual(track.followUps.map((f: { milestone: string }) => f.milestone), ['M1', 'M3', 'PRE_FHO', 'M6', 'HEAVY_RAIN']);
  assert.equal(track.underTechnicalReview, true, 'open flags show only as a neutral line');
  assert.doesNotMatch(JSON.stringify(track), /QUANTITY_DIFFERENCE|ACC-|P-INSPECT|proposerPersonId/);

  // Citizens: one answer is an observation; two devices, one with a photo, reopen the case.
  const confirm = (token: string, result: string, evidenceIds: string[] = []) => call(`/api/v5/public/track/${publicCode}/confirm`, { token, body: { result, evidenceIds } });
  const first = await confirm(device, 'DAMAGED');
  assert.equal(first.body.data.state, 'MONITORING');
  const second = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const photo = await shot(second, 'pothole-2', 'FOLLOW_UP');
  const reopened = await confirm(second, 'DAMAGED', [photo]);
  assert.equal(reopened.body.data.state, 'REOPENED');
  assert.equal(reopened.body.data.warrantyFlag, true, 'inside the 6-month maintenance period');

  // Auditor read-only; the log still verifies after the whole walk.
  const auditor = await login('ACC-AUDIT');
  assert.equal((await act(auditor, 'ASSIGN_INSPECTION', { inspectorAccountId: 'ACC-INSPECT', dueAt: '2027-01-01T00:00:00.000Z' })).body.error.rule, 'SOD-8');
  const accused = await call(`/api/v5/cases/${caseId}/flags`, { token: auditor, body: { wordingId: 'W-01', note: 'The crew committed fraud here' } });
  assert.equal(accused.status, 400);
  const neutral = await call(`/api/v5/cases/${caseId}/flags`, { token: auditor, body: { wordingId: 'W-01', note: 'Please compare with the ticket.' } });
  assert.equal(neutral.status, 200);
  assert.equal((await call('/api/v5/public/chain/prod/verify')).body.data.ok, true);
});

test('additional citizen evidence appends, reassesses the full evidence set and records history', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const originalId = await shot(device, 'initial', 'OVERVIEW');
  // Use a region separate from the walkthrough case so this test fixture has no nearby-case signal.
  const location = { mode: 'SINGLE', evidenceIds: [originalId], lat: -8.5, lon: 115.2, accuracyM: AT.accuracyM, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationIntegrity: { status: 'NORMAL_SIGNAL', adapterSource: 'ANDROID_NATIVE', mockDetected: false, detectorVersion: 'forged-client-value', signalMethod: 'forged-method', signalTrustLevel: 'trusted', reasonCodes: ['LOCATION_MOCK_REPORTED'], policyVersion: 'forged-policy', assessmentId: 'forged-assessment' }, riskScore: 100, riskLevel: 'HIGH', reviewerStatus: 'APPROVED', assessmentVersion: 999, policyVersion: 'forged-root-policy' };
  for (const malformed of [
    { ...location, lat: null },
    { ...location, lat: Number.NaN },
    { ...location, lon: 181 },
    { ...location, accuracyM: null },
    { ...location, accuracyM: Number.NaN },
    { ...location, accuracyM: Number.POSITIVE_INFINITY },
    { ...location, accuracyM: -1 },
    { ...location, accuracyM: '8' }
  ]) assert.equal((await call('/api/v5/cases', { token: device, body: { ...malformed, locationConfirmation: { confirmed: true, at: new Date().toISOString() } } })).status, 400);
  const unconfirmed = await call('/api/v5/cases', { token: device, body: location });
  assert.equal(unconfirmed.status, 400, 'the server requires explicit pre-submission confirmation');
  const submitted = await call('/api/v5/cases', { token: device, body: { ...location, locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const { caseId, publicCode } = submitted.body.data;
  assert.equal('verification' in submitted.body.data, false);
  assert.equal(apiStore.get(caseId)?.locationIntegrity?.status, 'SIGNAL_UNAVAILABLE', 'server derives PWA fallback; does not trust client integrity claims');
  assert.equal(apiStore.get(caseId)?.locationIntegrity?.mockDetected, null);
  assert.equal(apiStore.get(caseId)?.locationIntegrity?.signalMethod, 'BROWSER_GEOLOCATION_WITHOUT_MOCK_PROVIDER_FLAG');
  assert.equal(apiStore.get(caseId)?.locationIntegrity?.detectorVersion, 'pwa-fallback/1');
  assert.equal(apiStore.get(caseId)?.locationIntegrity?.reasonCodes?.includes('LOCATION_MOCK_REPORTED'), false);
  assert.equal(apiStore.get(caseId)?.riskAssessments?.[0].locationIntegrity?.adapterSource, 'PWA_BROWSER');
  assert.equal(apiStore.get(caseId)?.riskAssessments?.[0].policyVersion, 'citizen-risk-policy/1-provisional');
  assert.equal(apiStore.get(caseId)?.riskAssessments?.[0].assessmentId?.startsWith('ASSESS-'), true);
  assert.equal(apiStore.get(caseId)?.riskAssessments?.[0].policyId, 'citizen-risk-policy');
  assert.equal(apiStore.get(caseId)?.riskAssessments?.[0].policyStatus, 'PROVISIONAL');
  assert.equal(apiStore.get(caseId)?.fraudReview?.score === 100, false, 'client risk score is ignored');
  assert.notEqual(apiStore.get(caseId)?.fraudReview?.status, 'APPROVED', 'client review status is ignored');
  const originalAssessment = structuredClone(apiStore.get(caseId)?.riskAssessments?.[0]);
  const locationClaim = apiStore.eventsFor(caseId, 'prod').find((event) => event.type === 'location.claim_recorded');
  assert.ok(locationClaim, 'location history must describe a submitted claim, not verified location');
  assert.equal(locationClaim?.payload.citizen_confirmed, true);
  assert.equal(locationClaim?.payload.assessment_id, apiStore.get(caseId)?.riskAssessments?.[0].assessmentId);
  assert.match(String(locationClaim?.payload.statement), /not verified/i);
  assert.equal(apiStore.get(caseId)?.fraudReview?.action, 'REQUEST_EVIDENCE');
  const publicBefore = await call(`/api/v5/public/track/${publicCode}`, { token: device });
  assert.equal(publicBefore.body.data.reviewStatus, 'AWAITING_EVIDENCE');
  assert.equal('riskAssessments' in publicBefore.body.data, false);
  const secondId = await shot(device, 'additional', 'CLOSEUP');
  const added = await call(`/api/v5/public/track/${publicCode}/additional-evidence`, { token: device, body: { evidenceIds: [secondId], locationIntegrity: { status: 'NORMAL_SIGNAL', adapterSource: 'ANDROID_NATIVE', mockDetected: false } } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal('riskLevel' in added.body.data, false, 'citizen response must not expose internal risk classification');
  const stored = apiStore.get(caseId)!;
  assert.deepEqual(stored.evidence.map((e) => e.id), [originalId, secondId]);
  assert.equal(stored.riskAssessments?.length, 2);
  assert.notEqual(stored.riskAssessments?.[0].assessmentId, stored.riskAssessments?.[1].assessmentId);
  assert.equal(stored.riskAssessments?.[1].policyId, 'citizen-risk-policy');
  assert.equal(stored.riskAssessments?.[1].routingDecision, stored.fraudReview?.action);
  const firstAdditionalAssessment = structuredClone(stored.riskAssessments?.[1]);
  assert.deepEqual(stored.riskAssessments?.[0], originalAssessment, 'reassessment appends a version without mutating assessment history');
  assert.deepEqual(stored.riskAssessments?.[1].evidenceIds, [originalId, secondId]);
  assert.equal(stored.riskAssessments?.[1].locationIntegrity?.adapterSource, 'PWA_BROWSER');
  assert.equal(stored.riskAssessments?.[1].locationIntegrity?.status, 'SIGNAL_UNAVAILABLE');
  assert.equal(stored.locationIntegrity?.mockDetected, null);
  assert.equal(stored.fraudReview?.status, 'REVIEW');
  assert.ok(apiStore.eventsFor(caseId, 'prod').some((e) => e.type === 'case.risk_reassessed'));
  const reassessmentEvent = apiStore.eventsFor(caseId, 'prod').find((e) => e.type === 'case.risk_reassessed');
  assert.equal((reassessmentEvent?.payload.assessment as { locationIntegrity?: { adapterSource?: string } })?.locationIntegrity?.adapterSource, 'PWA_BROWSER');
  const detail = await call(`/api/v5/cases/${caseId}/review-detail`, { token: await login('ACC-COORD') });
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.data.evidence.map((e: { id: string }) => e.id), [originalId, secondId]);
  assert.equal(detail.body.data.assessments[1].evidenceIds.length, 2);
  const reviewer = await login('ACC-COORD');
  const requestMore = await call(`/api/v5/cases/${caseId}/review`, { token: reviewer, body: { action: 'REQUEST_EVIDENCE', reasonCode: 'EVIDENCE_MORE', reason: 'Mohon foto tambahan yang memperlihatkan batas kerusakan.' } });
  assert.equal(requestMore.status, 200, JSON.stringify(requestMore.body));
  const firstDecision = apiStore.get(caseId)?.fraudReview?.history.at(-1);
  assert.equal(firstDecision?.assessmentVersion, 2);
  assert.equal(firstDecision?.assessmentId, stored.riskAssessments?.[1].assessmentId);
  const thirdId = await shot(device, 'additional-2', 'OVERVIEW');
  const addedAgain = await call(`/api/v5/public/track/${publicCode}/additional-evidence`, { token: device, body: { evidenceIds: [thirdId], locationIntegrity: { status: 'MOCK_DETECTED', mockDetected: true, reasonCodes: ['FAKE_CLIENT_SIGNAL'] }, riskScore: 100 } });
  assert.equal(addedAgain.status, 200, JSON.stringify(addedAgain.body));
  const afterSecondReassessment = apiStore.get(caseId)!;
  assert.equal(afterSecondReassessment.riskAssessments?.length, 3);
  assert.deepEqual(afterSecondReassessment.riskAssessments?.[0], originalAssessment);
  assert.deepEqual(afterSecondReassessment.riskAssessments?.[1], firstAdditionalAssessment);
  assert.equal(new Set(afterSecondReassessment.riskAssessments?.map((item) => item.assessmentId)).size, 3);
  assert.equal(afterSecondReassessment.fraudReview?.history.at(-1)?.assessmentId, afterSecondReassessment.riskAssessments?.[2].assessmentId);
  assert.equal(afterSecondReassessment.fraudReview?.history.at(-1)?.assessmentVersion, 3);
  assert.equal(afterSecondReassessment.riskAssessments?.[2].locationIntegrity?.adapterSource, 'PWA_BROWSER');
  assert.equal(afterSecondReassessment.riskAssessments?.[2].signals.includes('FAKE_CLIENT_SIGNAL'), false);
  assert.notEqual(afterSecondReassessment.riskAssessments?.[2].locationIntegrity?.status, 'MOCK_DETECTED');
  const reloadedCase = new V5Store(path.join(apiDataDir, 'v5')).get(caseId);
  assert.deepEqual(reloadedCase?.riskAssessments, afterSecondReassessment.riskAssessments, 'assessment IDs, policy metadata, and versions survive snapshot reload');
  assert.deepEqual(reloadedCase?.fraudReview?.history, afterSecondReassessment.fraudReview?.history);
  const verified = await call(`/api/v5/cases/${caseId}/review`, { token: reviewer, body: { action: 'VERIFY', reasonCode: 'EVIDENCE_REVIEWED', reason: 'Evidence tambahan diperiksa dan mendukung laporan.' } });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));
  assert.equal(apiStore.get(caseId)?.fraudReview?.history.at(-1)?.assessmentVersion, 3, 'review action is bound to current risk assessment');
  assert.equal(apiStore.get(caseId)?.fraudReview?.history.at(-1)?.assessmentId, afterSecondReassessment.riskAssessments?.[2].assessmentId);
  const reviewEvents = apiStore.eventsFor(caseId, 'prod').filter((event) => event.type === 'case.fraud_review');
  assert.equal((reviewEvents[0]?.payload.review_audit as { assessment_id?: string })?.assessment_id, stored.riskAssessments?.[1].assessmentId);
  assert.equal((reviewEvents[1]?.payload.review_audit as { assessment_id?: string })?.assessment_id, afterSecondReassessment.riskAssessments?.[2].assessmentId);
  const noLongerAllowed = await call(`/api/v5/public/track/${publicCode}/additional-evidence`, { token: device, body: { evidenceIds: [secondId] } });
  assert.equal(noLongerAllowed.status, 409);
  const stranger = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  assert.equal((await call(`/api/v5/public/track/${publicCode}/additional-evidence`, { token: stranger, body: { evidenceIds: [secondId] } })).status, 404);
});

test('API ignores every client integrity enum and forged policy/provenance fields', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const statuses = ['NORMAL_SIGNAL', 'MOCK_DETECTED', 'SUSPICIOUS', 'SIGNAL_UNAVAILABLE'];
  for (const [index, status] of statuses.entries()) {
    const evidenceId = await shot(device, `forged-${status}`, 'OVERVIEW');
    const response = await call('/api/v5/cases', { token: device, body: {
      mode: 'SINGLE', evidenceIds: [evidenceId], lat: -8.5 + index, lon: 115.2 + index, accuracyM: AT.accuracyM,
      locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(),
      locationConfirmation: { confirmed: true, at: new Date().toISOString() },
      locationIntegrity: { status, source: 'ANDROID_NATIVE', adapterSource: 'ANDROID_NATIVE', mockDetected: status === 'MOCK_DETECTED', detectorVersion: 'forged', signalMethod: 'forged', reasonCodes: ['CLIENT_FORGED'], policyVersion: 'forged' },
      riskScore: 100, riskLevel: 'HIGH', assessmentId: 'CLIENT-ASSESSMENT', assessmentVersion: 999,
      policyId: 'CLIENT-POLICY', policyVersion: 'CLIENT-POLICY/99', reviewerStatus: 'APPROVED'
    } });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const stored = apiStore.get(response.body.data.caseId)!;
    assert.equal(stored.locationIntegrity?.status, 'SIGNAL_UNAVAILABLE');
    assert.equal(stored.locationIntegrity?.adapterSource, 'PWA_BROWSER');
    assert.equal(stored.locationIntegrity?.mockDetected, null);
    assert.equal(stored.locationIntegrity?.detectorVersion, 'pwa-fallback/1');
    assert.equal(stored.locationIntegrity?.reasonCodes?.includes('CLIENT_FORGED'), false);
    assert.equal(stored.riskAssessments?.[0].policyId, 'citizen-risk-policy');
    assert.equal(stored.riskAssessments?.[0].policyVersion, 'citizen-risk-policy/1-provisional');
    assert.notEqual(stored.fraudReview?.status, 'APPROVED');
  }
});

test('Policy A: a citizen stale GPS fix is refused before any side effect; the photo stays usable with a fresh fix', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const evidenceId = await shot(device, 'stale-citizen', 'OVERVIEW');
  const casesBefore = apiStore.list().length;
  const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const refused = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [evidenceId], lat: -8.6, lon: 115.3, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: staleAt, locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.equal(refused.body.error.code, 'LOCATION_GPS_REQUIRED');
  assert.equal(refused.body.error.rule, 'GPS_FIX_STALE');
  assert.equal(apiStore.list().length, casesBefore, 'no case is created');
  // The refusal ran before the photo was claimed: the same photo goes in with a fresh fix.
  const fresh = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [evidenceId], lat: -8.6, lon: 115.3, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
});

test('stale location metadata (staff path) produces a shadow warning without exposing risk internals', async () => {
  // Policy A applies to citizen reports; staff roles keep the shadow-only path for stale metadata.
  // (The citizen evidence-request path, AWAITING_EVIDENCE, is covered by the photo-evidence test above.)
  const device = await login('ACC-INSPECT');
  const evidenceId = await shot(device, 'stale-location', 'OVERVIEW');
  const staleAt = new Date(Date.now() - 10 * 60_000).toISOString();
  const response = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [evidenceId], lat: -8.6, lon: 115.3, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: staleAt, locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.data.locationWarningLevel, 'SUSPICIOUS');
  assert.equal(response.body.data.locationIntegrity.status, 'SUSPICIOUS');
  assert.equal(response.body.data.locationIntegrity.freshness, 'STALE_OR_INVALID');
  assert.ok(response.body.data.locationIntegrity.reasonCodes.includes('LOCATION_TIME_SUSPICIOUS'));
  assert.notEqual(response.body.data.reviewStatus, null, 'routed to human review, never rejected');
  assert.equal('verification' in response.body.data, false);
  const stored = apiStore.get(response.body.data.caseId)!;
  assert.ok(stored.fraudReview?.signals.includes('LOCATION_TIME_SUSPICIOUS'));
  assert.equal(stored.locationIntegrity?.warningLevel, 'SUSPICIOUS');
  const track = await call(`/api/v5/public/track/${response.body.data.publicCode}`, { token: device });
  assert.equal(JSON.stringify(track.body).includes('LOCATION_TIME_SUSPICIOUS'), false);
  assert.equal('fraudReview' in track.body.data, false);
  assert.equal('riskAssessments' in track.body.data, false);
});

test('a real phone fix with fractional accuracy and sensor values is accepted and logged as integers', async () => {
  // Browsers report pos.coords.accuracy as e.g. 14.736; every audit payload number must still be an integer.
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const evidenceId = await shot(device, 'real-phone-fix', 'OVERVIEW');
  const t = Date.now();
  const gpsSamples = [
    { sequence: 1, lat: -6.20061, lon: 106.85742, accuracyM: 16.4, t: t - 3_000, speedMps: 0.42, altitudeM: 12.3, headingDeg: 181.5 },
    { sequence: 2, lat: -6.20062, lon: 106.85741, accuracyM: 14.736, t: t - 1_000, speedMps: null, altitudeM: null, headingDeg: null }
  ];
  const sent = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [evidenceId], lat: -6.20062, lon: 106.85741, accuracyM: 14.736, locationSource: 'device_gps', locationCapturedAt: new Date(t - 1_000).toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() }, captureSessionId: '11111111-2222-4333-8444-555555555555', gpsSamples, sizeBand: 'M', classGuess: null } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  assert.equal(sent.body.data.state, 'TRIAGE');
  const events = apiStore.eventsFor(sent.body.data.caseId, 'prod');
  for (const type of ['case.risk_assessed', 'location.claim_recorded', 'location.shadow_assessed', 'case.idempotency_response_saved']) assert.ok(events.some((e) => e.type === type), `${type} recorded`);
  const risk = events.find((e) => e.type === 'case.risk_assessed')!;
  assert.equal((risk.payload.locationIntegrity as { accuracyM: number }).accuracyM, 15, 'rounded to whole metres in the log');
  assert.equal(apiStore.get(sent.body.data.caseId)!.locationSamples?.samples[0].speedMps, 0.42, 'the case keeps the measured value');
  assert.equal((await call('/api/v5/public/chain/prod/verify')).body.data.ok, true);
});

test('shadow location data never blocks a report and missing GPS is unavailable, not suspicious', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const confirmation = () => ({ confirmed: true, at: new Date().toISOString() });
  // 1. Samples from a phone whose clock is off, or a form left open for 31 minutes: the report goes in,
  //    the samples are ignored and the log says so.
  const stale = [{ sequence: 1, lat: -6.2101, lon: 106.8601, accuracyM: 9, t: Date.now() - 31 * 60_000, speedMps: null, altitudeM: null, headingDeg: null }];
  const first = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [await shot(device, 'stale-samples', 'OVERVIEW')], lat: -6.2101, lon: 106.8601, accuracyM: 9, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: confirmation(), captureSessionId: '22222222-3333-4444-8555-666666666666', gpsSamples: stale } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(apiStore.get(first.body.data.caseId)!.locationSamples, null);
  const claim = apiStore.eventsFor(first.body.data.caseId, 'prod').find((e) => e.type === 'location.claim_recorded')!;
  assert.equal(claim.payload.gps_samples_status, 'IGNORED_INVALID');

  // 2. Policy A: a citizen map pin never replaces the device GPS fix. It is refused as an
  //    eligibility rule, not as suspicion. A staff map pin (no GPS accuracy, the client sends 999)
  //    stays unavailable, not "suspicious".
  const pinRefused = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [await shot(device, 'map-pin-citizen', 'OVERVIEW')], lat: -6.9175, lon: 107.6191, accuracyM: 999, locationSource: 'map_pin', locationCapturedAt: new Date().toISOString(), locationConfirmation: confirmation() } });
  assert.equal(pinRefused.status, 400, JSON.stringify(pinRefused.body));
  assert.equal(pinRefused.body.error.code, 'LOCATION_GPS_REQUIRED');
  assert.equal(pinRefused.body.error.rule, 'GPS_SOURCE_REQUIRED');
  const staff = await login('ACC-INSPECT');
  const pin = await call('/api/v5/cases', { token: staff, body: { mode: 'SINGLE', evidenceIds: [await shot(staff, 'map-pin', 'OVERVIEW')], lat: -6.9175, lon: 107.6191, accuracyM: 999, locationSource: 'map_pin', locationCapturedAt: new Date().toISOString(), locationConfirmation: confirmation() } });
  assert.equal(pin.status, 200, JSON.stringify(pin.body));
  assert.notEqual(pin.body.data.locationIntegrity.status, 'SUSPICIOUS');
  assert.ok(!pin.body.data.locationIntegrity.reasonCodes.includes('GPS_ACCURACY_LOW'));
  assert.ok(pin.body.data.locationIntegrity.reasonCodes.includes('DEVICE_GPS_SIGNAL_UNAVAILABLE'));
  assert.ok(!(apiStore.get(pin.body.data.caseId)!.fraudReview?.signals ?? []).includes('GPS_ACCURACY_LOW'));

  // 3. A real GPS report shortly after a refused map pin far away is not "implausible travel":
  //    the refused pin left no history. (A fresh device, so it has no earlier report at all.)
  const traveller = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const pinFirst = await call('/api/v5/cases', { token: traveller, body: { mode: 'SINGLE', evidenceIds: [await shot(traveller, 'pin-bandung', 'OVERVIEW')], lat: -6.9175, lon: 107.6191, accuracyM: 999, locationSource: 'map_pin', locationCapturedAt: new Date().toISOString(), locationConfirmation: confirmation() } });
  assert.equal(pinFirst.status, 400, JSON.stringify(pinFirst.body));
  const gps = [{ sequence: 1, lat: -6.2001, lon: 106.8501, accuracyM: 8, t: Date.now() - 1_000, speedMps: null, altitudeM: null, headingDeg: null }];
  const after = await call('/api/v5/cases', { token: traveller, body: { mode: 'SINGLE', evidenceIds: [await shot(traveller, 'after-pin', 'OVERVIEW')], lat: -6.2001, lon: 106.8501, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: confirmation(), captureSessionId: '33333333-4444-4555-8666-777777777777', gpsSamples: gps } });
  assert.equal(after.status, 200, JSON.stringify(after.body));
  const codes = apiStore.get(after.body.data.caseId)!.locationRiskAssessment!.reasons.map((r) => r.code);
  assert.ok(!codes.includes('HISTORY_TRAVEL_IMPLAUSIBLE'), codes.join(','));

  // A poor real GPS fix still counts as a quality signal (the map-pin rule does not hide it).
  const poor = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [await shot(device, 'poor-gps', 'OVERVIEW')], lat: -6.2501, lon: 106.8001, accuracyM: 120, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: confirmation() } });
  assert.ok(poor.body.data.locationIntegrity.reasonCodes.includes('GPS_ACCURACY_LOW'));
  assert.equal(poor.body.data.state, 'TRIAGE', 'and still never rejects');

  // Every reason text written to the audit log passes the neutral-wording check.
  for (const caseId of [first.body.data.caseId, pin.body.data.caseId, after.body.data.caseId]) {
    const shadow = apiStore.eventsFor(caseId, 'prod').find((e) => e.type === 'location.shadow_assessed')!;
    assert.deepEqual(bannedWordsIn(JSON.stringify(shadow.payload)), [], caseId);
  }
});

test('free text that reaches the append-only log or the public page passes the neutral-wording check', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const sent = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [await shot(device, 'wording', 'OVERVIEW')], lat: -6.2301, lon: 106.8301, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const { caseId } = sent.body.data;
  const eventsBefore = apiStore.eventsFor(caseId, 'prod').length;
  const reviewer = await login('ACC-COORD');
  const accusing = 'Petugas itu korupsi dan curang.';

  const explanation = await call(`/api/v5/cases/${caseId}/location-integrity/response`, { token: device, body: { action: 'PROVIDE_EXPLANATION', challengeId: 'c', nonce: 'n', assessmentId: 'a', assessmentVersion: 1, explanation: accusing }, idempotencyKey: 'wordingExplanationKey_0001' });
  assert.equal(explanation.status, 400);
  assert.match(explanation.body.error.message, /neutral/);

  const assessment = ((await call(`/api/v5/cases/${caseId}/review-detail`, { token: reviewer })).body.data.integrityWorkflow as { kind: string; assessmentId: string; assessmentVersion: number }[]).find((i) => i.kind === 'ASSESSMENT')!;
  const note = await call(`/api/v5/cases/${caseId}/location-integrity/reviewer-action`, { token: reviewer, body: { assessmentId: assessment.assessmentId, assessmentVersion: assessment.assessmentVersion, action: 'ESCALATE', note: accusing } });
  assert.equal(note.status, 400);

  const review = await call(`/api/v5/cases/${caseId}/review`, { token: reviewer, body: { action: 'REQUEST_EVIDENCE', reasonCode: 'EVIDENCE_MORE', reason: `Mohon foto lagi, ${accusing}` } });
  assert.equal(review.status, 400, 'this reason is published on the public tracking page');

  const auditor = await login('ACC-AUDIT');
  assert.equal((await call(`/api/v5/cases/${caseId}/flags`, { token: auditor, body: { wordingId: 'W-01', value: 'jelas fiktif', note: 'Mohon dibandingkan.' } })).status, 400);
  assert.equal((await call(`/api/v5/cases/${caseId}/flags`, { token: auditor, body: { wordingId: 'W-01', code: 'pekerjaan fiktif', note: 'Mohon dibandingkan.' } })).status, 400);

  assert.equal(apiStore.eventsFor(caseId, 'prod').length, eventsBefore, 'nothing was written to the log');
  // Neutral text still goes through.
  assert.equal((await call(`/api/v5/cases/${caseId}/location-integrity/reviewer-action`, { token: reviewer, body: { assessmentId: assessment.assessmentId, assessmentVersion: assessment.assessmentVersion, action: 'ACCEPT_WITH_REVIEW', note: 'Titik sesuai foto.' } })).status, 200);
});

test('public endpoints show neither the citizen GPS trail nor internal review events', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const jpegBytes = Buffer.from(JPEG.split(',')[1], 'base64');
  const { nonce } = (await call('/api/v5/capture/nonce', { token: device, body: { action: 'OVERVIEW', evidenceDigest: createHash('sha256').update(jpegBytes).digest('hex') } })).body.data;
  const trail = [{ lat: -6.20101, lon: 106.85101, accuracyM: 6, timestamp: Date.now() - 2_000, speedMps: 0, altitudeM: 20, headingDeg: 90, sequence: 1 }];
  const shotRes = await call('/api/v5/evidence', { token: device, body: { nonce, image: JPEG, kind: 'OVERVIEW', gps: AT, gpsSamples: trail, motionSamples: 1, clientTime: new Date().toISOString() } });
  assert.equal(shotRes.status, 200, JSON.stringify(shotRes.body));
  const evidenceId = shotRes.body.data.id as string;
  const sent = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [evidenceId], lat: -6.2011, lon: 106.8511, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  // A reviewer opens the original: an internal audit event the public must not see.
  assert.equal((await fetch(`${base}/api/v5/evidence/${evidenceId}/original`, { headers: { 'x-v5-session': await login('ACC-COORD'), 'x-v6-pin': TEST_PIN } })).status, 200);

  const meta = await call(`/api/v5/evidence/${evidenceId}`);
  assert.equal(meta.status, 200);
  const text = JSON.stringify(meta.body);
  for (const hidden of ['gpsSamples', '"gps"', 'clientTime', 'usedByCaseId', 'checks', 'warnings', 'phash', '106.851', '-6.201']) assert.equal(text.includes(hidden), false, `public evidence metadata exposes ${hidden}`);
  assert.equal(meta.body.data.imageUrl, `/api/v5/evidence/${evidenceId}/image`);

  const track = await call(`/api/v5/public/track/${sent.body.data.publicCode}`);
  const types = (track.body.data.timeline as { type: string; label: string }[]).map((e) => e.type);
  assert.ok(types.includes('case.submitted'));
  for (const type of types) assert.doesNotMatch(type, /^(location|location_integrity|evidence|routing)\.|risk|fraud|idempotency/, `public timeline shows ${type}`);
  for (const e of track.body.data.timeline as { type: string; label: string }[]) assert.notEqual(e.label, e.type, `${e.type} has no public label`);
});

test('malformed damage guesses are stored as not given, never logged or shown as typed', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const sent = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [await shot(device, 'odd-guess', 'OVERVIEW')], lat: -6.2401, lon: 106.8401, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() }, classGuess: 1.5, sizeBand: 'jalan ini pasti fiktif' } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const stored = apiStore.get(sent.body.data.caseId)!;
  assert.equal(stored.damageClass, null);
  assert.equal(stored.sizeBand, null);
  const good = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [await shot(device, 'good-guess', 'OVERVIEW')], lat: -6.2402, lon: 106.8402, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() }, classGuess: 'POTHOLE', sizeBand: 'M' } });
  assert.equal(apiStore.get(good.body.data.caseId)!.damageClass, 'POTHOLE');
  assert.equal(apiStore.get(good.body.data.caseId)!.sizeBand, 'M');
});

/** A fresh citizen case taken to INSPECTION_VERIFIED through the API (no cost run yet). */
async function verifiedInspectionCase(lat: number, lon: number) {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const sent = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [await shot(device, `case-${lat}-${lon}`, 'OVERVIEW')], lat, lon, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const caseId = sent.body.data.caseId as string;
  const act = async (token: string, action: string, body: Record<string, unknown> = {}) => {
    const c = (await call(`/api/v5/cases/${caseId}`, { token })).body.data;
    return call(`/api/v5/cases/${caseId}/transitions`, { token, body: { action, expectedVersion: c.version, ...body } });
  };
  const coord = await login('ACC-COORD');
  const insp = await login('ACC-INSPECT');
  const ok = (r: { status: number; body: any }) => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r; };
  ok(await act(coord, 'ACCEPT', { reason: 'Photo shows road damage here.', damageClass: 'POTHOLE' }));
  ok(await act(coord, 'ASSIGN_INSPECTION', { inspectorAccountId: 'ACC-INSPECT', dueAt: '2027-01-01T00:00:00.000Z' }));
  const evidenceIds = [await shot(insp, 'o', 'OVERVIEW'), await shot(insp, 'm', 'MARKER_NADIR'), await shot(insp, 'r', 'DEPTH_RULER')];
  ok(await act(insp, 'SUBMIT_INSPECTION', { verdict: 'CONFIRMED', classConfirmed: 'POTHOLE', lengthMm: 800, widthMm: 600, depthMmTyped: 70, evidenceIds }));
  ok(await act(coord, 'VERIFY_INSPECTION', { reason: 'Measurements and photos are complete.', acknowledgeRulerMismatch: true }));
  return { caseId, device, publicCode: sent.body.data.publicCode as string, coord, insp, act, ok };
}

test('API: a PERMANENT plan without a cost estimate is refused in Indonesian; a TEMPORARY one goes ahead and the PDF says so', async () => {
  const k = await verifiedInspectionCase(-6.2451, 106.8451);
  const plan = { repairType: 'HOT_MIX_FULL_DEPTH_PATCH', urgency: 'PRIORITY', rationale: 'Lubang di jalur roda.', areaCm2: 4800, thicknessMm: 50, volumeCm3: 24000 };
  const refused = await k.act(k.insp, 'PROPOSE_PLAN', { ...plan, category: 'PERMANENT', costEstimateId: 'COST-MADE-UP' });
  assert.equal(refused.status, 400, 'a client-sent estimate id does not count');
  assert.match(refused.body.error.message, /wajib punya estimasi biaya/);
  const temporary = await k.act(k.insp, 'PROPOSE_PLAN', { ...plan, category: 'TEMPORARY', repairType: 'COLD_MIX_PATCH' });
  k.ok(temporary);
  assert.equal(temporary.body.data.case.plan.costEstimateId, null);
  const { buildPlaceholders } = await import('../../server/v5/documents');
  const c = apiStore.get(k.caseId)!;
  const values = buildPlaceholders({ docId: 'DOC-T-v1', version: 1, supersedes: null, c, events: [], evidenceHashes: [], snapshot: { chainId: 'prod', firstSeq: 1, lastSeq: 1, root: '0'.repeat(64), period: 'p', time: new Date().toISOString() }, verifyUrl: 'https://x/v/DOC-T-v1', authorityAddress: '-', authorityContact: '-' }, 'data:image/png;base64,');
  assert.match(values.cost_table, /tanpa estimasi biaya/);
  assert.match(values.cost_summary, /tanpa estimasi biaya/);
});

test("another agency's case answers 404 everywhere, as if it did not exist, and cannot be deleted", async () => {
  const k = await verifiedInspectionCase(-6.2471, 106.8471);
  const other = await login('OTHER-OM');
  const otherFe = await login('OTHER-FE');
  const version = apiStore.get(k.caseId)!.version;
  const evidenceId = apiStore.get(k.caseId)!.evidence[0].id;
  const checks: [string, Promise<{ status: number }>][] = [
    ['GET case', call(`/api/v5/cases/${k.caseId}`, { token: other })],
    ['GET events', call(`/api/v5/cases/${k.caseId}/events`, { token: other })],
    ['GET review-detail', call(`/api/v5/cases/${k.caseId}/review-detail`, { token: other })],
    ['POST transitions', call(`/api/v5/cases/${k.caseId}/transitions`, { token: other, body: { action: 'SET_PENDING', expectedVersion: version, reason: 'Menunggu anggaran tahun depan.' } })],
    ['POST transitions (FE)', call(`/api/v5/cases/${k.caseId}/transitions`, { token: otherFe, body: { action: 'PROPOSE_PLAN', expectedVersion: version } })],
    ['POST cost', call(`/api/v5/cases/${k.caseId}/cost`, { token: otherFe, body: { mix: 'AC_WC' } })],
    ['POST flags', call(`/api/v5/cases/${k.caseId}/flags`, { token: other, body: { wordingId: 'W-01', note: 'Mohon dibandingkan.' } })],
    ['POST audit report', call('/api/v5/documents/audit-report', { token: other, body: { caseId: k.caseId } })],
    ['GET original photo', fetch(`${base}/api/v5/evidence/${evidenceId}/original`, { headers: { 'x-v5-session': other, 'x-v6-pin': TEST_PIN } })]
  ];
  for (const [label, pending] of checks) assert.equal((await pending).status, 404, label);
  const del = await fetch(`${base}/api/v5/cases/${k.caseId}`, { method: 'DELETE', headers: { 'content-type': 'application/json', 'x-v5-session': other, 'x-v6-pin': TEST_PIN }, body: JSON.stringify({ reasonCode: 'TEST_DELETE' }) });
  assert.equal(del.status, 404, 'an OM cannot delete another agency case');
  assert.ok(apiStore.get(k.caseId), 'the case still exists');
  assert.equal(apiStore.get(k.caseId)!.version, version, 'and nothing was recorded on it');
  // The owning agency still works normally.
  assert.equal((await call(`/api/v5/cases/${k.caseId}`, { token: k.coord })).status, 200);
});

test('the price book takes decimal prices; the audit log keeps them as integer sen', async () => {
  const om = await login('ACC-COORD');
  const header = 'region_code,region_name,item_group,item_name_as_written,unit_as_written,price_idr,valid_year,source_doc';
  const csv = `${header}\n31,Instansi Uji,asphalt,Aspal Beton AC Wearing Course Uji,Ton,1273100.55,2026,HSPK Uji (data uji)`;
  const imported = await call('/api/v6/prices/import', { token: om, body: { csv, fileName: 'desimal.csv' } });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const prices = (await call('/api/v6/prices', { token: om })).body.data;
  const row = (prices.acWcRows as { id: string; price: string }[]).find((r) => r.price === '1273100.55');
  assert.ok(row, 'the decimal price is kept as written');
  assert.equal((await call('/api/v6/prices/ac-wc-choice', { token: om, body: { rowId: row.id } })).status, 200);
  const chosen = apiStore.chain.events('prod').filter((e) => e.type === 'prices.ac_wc_chosen').at(-1)!;
  assert.equal(chosen.payload.price_sen, 127310055);

  // A submitted value with decimals no longer breaks the integer-only log (it used to answer 500).
  const k = await verifiedInspectionCase(-6.2481, 106.8481);
  const options = [{ key: 'HOT_MIX_PATCH', totalIdr: { low: 1_000_000, mid: 1_200_000, high: 1_500_000 } }];
  apiStore.record(apiStore.get(k.caseId)!, { costComparison: { bestLabel: null, ranAt: new Date().toISOString(), options } as never }, 'cost.compared', { region: '31', options: [], best: null }, SYSTEM_ACTOR, new Date().toISOString());
  const submitted = await call(`/api/v6/cases/${k.caseId}/submitted-value`, { token: om, body: { optionKey: 'HOT_MIX_PATCH', submittedIdr: 1234567.89 } });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const logged = apiStore.eventsFor(k.caseId, 'prod').find((e) => e.type === 'cost.submitted_compared')!;
  assert.equal(logged.payload.submitted_sen, 123456789);
  assert.equal((await call('/api/v5/public/chain/prod/verify')).body.data.ok, true);
});

test('public coordinates are rounded to 4 decimals; staff keep full precision', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const sent = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [await shot(device, 'precise', 'OVERVIEW')], lat: -6.24713579, lon: 106.84719753, accuracyM: 5, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const list = (await call('/api/v5/public/cases')).body.data as { publicCode: string; lat: number; lon: number }[];
  const mine = list.find((x) => x.publicCode === sent.body.data.publicCode)!;
  assert.deepEqual([mine.lat, mine.lon], [-6.2471, 106.8472]);
  for (const x of list) for (const v of [x.lat, x.lon]) assert.ok(Math.abs(v * 1e4 - Math.round(v * 1e4)) < 1e-6, `${x.publicCode}: ${v} has more than 4 decimals`);
  const track = JSON.stringify((await call(`/api/v5/public/track/${sent.body.data.publicCode}`)).body);
  assert.equal(/-6\.2471\d|106\.8471\d|-6247136|106847198/.test(track), false, 'the tracking page carries no precise coordinate');
  const staff = (await call(`/api/v5/cases/${sent.body.data.caseId}`, { token: await login('ACC-COORD') })).body.data;
  assert.deepEqual([staff.location.latE6, staff.location.lonE6], [-6247136, 106847198], 'staff see full precision');
});

test('a report the server cannot finish answers 500 JSON and the process keeps serving', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const evidenceId = await shot(device, 'forced-failure', 'OVERVIEW');
  const original = apiStore.record.bind(apiStore);
  apiStore.record = (() => { throw new Error('simulated store failure'); }) as typeof apiStore.record;
  try {
    const sent = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [evidenceId], lat: -6.3, lon: 106.9, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
    assert.equal(sent.status, 500);
    assert.equal(sent.body.error.code, 'INTERNAL');
    assert.doesNotMatch(JSON.stringify(sent.body), /simulated store failure/, 'no internal detail to the client');
  } finally {
    apiStore.record = original;
  }
  assert.equal((await call('/api/v5/config')).status, 200, 'the server still answers');
});

test('a reviewer can act on the location check of a report whose citizen never opened the check dialog', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const evidenceId = await shot(device, 'no-challenge', 'OVERVIEW');
  const sent = await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [evidenceId], lat: -6.21, lon: 106.86, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } } });
  assert.equal(sent.status, 200, JSON.stringify(sent.body));
  const { caseId } = sent.body.data;
  assert.equal(apiStore.eventsFor(caseId, 'prod').some((e) => e.type === 'location_integrity.assessment_created'), false, 'no citizen challenge was opened');
  const reviewer = await login('ACC-COORD');
  const detail = await call(`/api/v5/cases/${caseId}/review-detail`, { token: reviewer });
  assert.equal(detail.status, 200);
  const assessment = (detail.body.data.integrityWorkflow as { kind: string; assessmentId?: string; assessmentVersion?: number; status?: string; source?: string; limitations?: string[]; derived?: boolean }[]).find((item) => item.kind === 'ASSESSMENT');
  assert.ok(assessment, 'the reviewer sees the server assessment the action endpoint checks against');
  assert.equal(assessment.derived, true, 'marked as derived from the stored report, not a recorded check');
  assert.equal(assessment.source, 'PWA_BROWSER');
  assert.equal(assessment.status, 'SIGNAL_UNAVAILABLE', 'a browser report is never called normal');
  assert.ok(assessment.limitations?.includes('This assessment does not prove physical location.'));
  const before = apiStore.get(caseId)!;
  const acted = await call(`/api/v5/cases/${caseId}/location-integrity/reviewer-action`, { token: reviewer, body: { assessmentId: assessment.assessmentId, assessmentVersion: assessment.assessmentVersion, action: 'ACCEPT_WITH_REVIEW', note: 'Foto dan titik sesuai.' } });
  assert.equal(acted.status, 200, JSON.stringify(acted.body));
  const after = apiStore.get(caseId)!;
  assert.equal(after.state, before.state, 'a reviewer action never changes the case state');
  assert.equal(after.hazard, before.hazard, 'nor the damage severity');
  const again = await call(`/api/v5/cases/${caseId}/review-detail`, { token: reviewer });
  const kinds = (again.body.data.integrityWorkflow as { kind: string }[]).map((item) => item.kind);
  assert.deepEqual(kinds, ['ASSESSMENT', 'REVIEWER_ACTION']);
});

test('API: the complaint draft opens after 30 real days, and the ladder follows the clock', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token;
  const id = await shot(device, 'x', 'OVERVIEW');
  const { publicCode, caseId } = (await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [id], lat: -6.9, lon: 110.4, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } } })).body.data;
  assert.match(publicCode, /^IDN-/, 'outside the pilot regions');
  assert.equal((await call(`/api/v5/public/track/${publicCode}/complaint-draft`)).status, 409);
  // The report is dated 31 days back, as if it had really waited that long.
  const c = apiStore.get(caseId)!;
  apiStore.record(c, { ladderStartAt: new Date(Date.now() - 31 * 86_400_000).toISOString() }, 'migration.note', {}, { kind: 'SYSTEM', accountId: 'system:test', personId: null, role: 'SYSTEM', scope: '*' }, new Date().toISOString());
  assert.equal((await call(`/api/v5/public/track/${publicCode}`)).body.data.ladder.level, 'COMPLAINT');
  const draft = await call(`/api/v5/public/track/${publicCode}/complaint-draft`);
  assert.match(draft.body, /tidak dikirim otomatis/);
  assert.equal(bannedWordsIn(draft.body).length, 0);
});

test('active PINN location workflow binds citizen challenges, rechecks and reviewer actions to durable case history', async () => {
  const device = (await call('/api/v5/session/device', { body: {} })).body.data.token as string;
  const evidenceId = await shot(device, 'active-location-integrity', 'OVERVIEW');
  const submitted = await call('/api/v5/cases', { token: device, body: {
    mode: 'SINGLE', evidenceIds: [evidenceId], lat: AT.lat, lon: AT.lon, accuracyM: AT.accuracyM,
    locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(),
    locationConfirmation: { confirmed: true, at: new Date().toISOString() }
  }, idempotencyKey: 'locationSubmissionKey_20261126' });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.body));
  const caseId = submitted.body.data.caseId as string;

  const challenge = await call(`/api/v5/cases/${caseId}/location-integrity/challenge`, { token: device, body: { purpose: 'INITIAL' }, idempotencyKey: 'locationChallengeKey_20261126' });
  // The permanent log carries no hash of the citizen's bearer token, only the HMAC actor reference.
  const tokenHash = createHash('sha256').update(device).digest('hex');
  const issuedEvent = apiStore.eventsFor(caseId, 'prod').filter((e) => e.type === 'location_integrity.challenge_issued').at(-1)!;
  assert.equal('sessionHash' in issuedEvent.payload, false);
  assert.equal(JSON.stringify(apiStore.eventsFor(caseId, 'prod')).includes(tokenHash), false, 'no token hash anywhere in the case events');
  assert.equal(issuedEvent.actor.ref, apiStore.get(caseId)!.createdBy.ref);
  assert.equal(challenge.status, 200, JSON.stringify(challenge.body));
  const initial = challenge.body.data.assessment as { assessmentId: string; assessmentVersion: number; status: string; source: string };
  assert.equal(initial.status, 'SIGNAL_UNAVAILABLE', 'browser cannot supply Android mock-provider evidence');
  assert.equal(initial.source, 'PWA_BROWSER');
  assert.equal(typeof challenge.body.data.challenge.nonce, 'string');
  assert.equal(JSON.stringify(challenge.body).includes('riskScore'), false);

  const realDateNow = Date.now;
  try {
    Date.now = () => realDateNow() + 11 * 60_000;
    const expired = await call(`/api/v5/cases/${caseId}/location-integrity/response`, { token: device, body: {
      ...challenge.body.data.challenge, assessmentId: initial.assessmentId, assessmentVersion: initial.assessmentVersion,
      action: 'CONTINUE_WITH_REVIEW'
    }, idempotencyKey: 'locationExpiredChallenge_20261126' });
    assert.equal(expired.status, 410, 'expired challenges cannot be consumed');
  } finally { Date.now = realDateNow; }

  const explanationKey = 'locationExplanationKey_20261126';
  const explanationBody = { ...challenge.body.data.challenge, assessmentId: initial.assessmentId, assessmentVersion: initial.assessmentVersion, action: 'PROVIDE_EXPLANATION', explanation: 'Saya meminta pemeriksaan lokasi ulang.' };
  const riskBefore = apiStore.get(caseId)?.riskAssessments;
  const explanation = await call(`/api/v5/cases/${caseId}/location-integrity/response`, { token: device, body: explanationBody, idempotencyKey: explanationKey });
  assert.equal(explanation.status, 200, JSON.stringify(explanation.body));
  assert.equal(explanation.body.data.technicalEvidenceChanged, false);
  assert.equal(explanation.body.data.riskChanged, false);
  assert.deepEqual(apiStore.get(caseId)?.riskAssessments, riskBefore);
  const idempotentReplay = await call(`/api/v5/cases/${caseId}/location-integrity/response`, { token: device, body: explanationBody, idempotencyKey: explanationKey });
  assert.equal(idempotentReplay.status, 200, 'same idempotency key returns the original result');
  const nonceReplay = await call(`/api/v5/cases/${caseId}/location-integrity/response`, { token: device, body: explanationBody, idempotencyKey: 'locationReplayKey_20261126' });
  assert.equal(nonceReplay.status, 409, 'a new request key cannot consume a used challenge');

  const recheckChallenge = await call(`/api/v5/cases/${caseId}/location-integrity/challenge`, { token: device, body: { purpose: 'INITIAL' }, idempotencyKey: 'locationRecheckChallenge_20261126' });
  assert.equal(recheckChallenge.status, 200, JSON.stringify(recheckChallenge.body));
  const recheck = await call(`/api/v5/cases/${caseId}/location-integrity/response`, { token: device, body: {
    ...recheckChallenge.body.data.challenge, assessmentId: recheckChallenge.body.data.assessment.assessmentId,
    assessmentVersion: recheckChallenge.body.data.assessment.assessmentVersion, action: 'REQUEST_RECHECK',
    capturedAt: new Date(Date.now() - 10 * 60_000).toISOString(), accuracyM: 80
  }, idempotencyKey: 'locationRecheckResponse_20261126' });
  assert.equal(recheck.status, 200, JSON.stringify(recheck.body));
  const nextAssessment = recheck.body.data.assessment;
  assert.equal(nextAssessment.previousAssessmentId, initial.assessmentId);
  assert.equal(nextAssessment.assessmentVersion, initial.assessmentVersion + 1);
  assert.equal(nextAssessment.status, 'SUSPICIOUS');
  assert.ok(nextAssessment.reasonCodes.includes('GPS_ACCURACY_LOW'));
  assert.ok(nextAssessment.reasonCodes.includes('LOCATION_TIME_SUSPICIOUS'));
  assert.deepEqual(apiStore.get(caseId)?.riskAssessments, riskBefore, 'a citizen recheck does not rewrite the server risk assessment');

  const stranger = (await call('/api/v5/session/device', { body: {} })).body.data.token as string;
  const foreignChallenge = await call(`/api/v5/cases/${caseId}/location-integrity/challenge`, { token: stranger, body: { purpose: 'INITIAL' }, idempotencyKey: 'locationForeignChallenge_20261126' });
  assert.equal(foreignChallenge.status, 404, 'case ownership is bound to the signed device session');

  const coordinator = await login('ACC-COORD');
  const reviewerAction = await call(`/api/v5/cases/${caseId}/location-integrity/reviewer-action`, { token: coordinator, body: {
    assessmentId: nextAssessment.assessmentId, assessmentVersion: nextAssessment.assessmentVersion,
    action: 'REQUIRE_ALTERNATIVE_VERIFICATION', note: 'Gunakan jalur verifikasi lain.'
  }, idempotencyKey: 'locationReviewerAction_20261126' });
  assert.equal(reviewerAction.status, 200, JSON.stringify(reviewerAction.body));
  const staleReviewerAction = await call(`/api/v5/cases/${caseId}/location-integrity/reviewer-action`, { token: coordinator, body: {
    assessmentId: nextAssessment.assessmentId, assessmentVersion: initial.assessmentVersion,
    action: 'CLOSE'
  }, idempotencyKey: 'locationStaleReviewerAction_20261126' });
  assert.equal(staleReviewerAction.status, 409, 'stale assessment versions are rejected');

  const beforeRestartEvents = apiStore.eventsFor(caseId, 'prod').filter((event) => event.type.startsWith('location_integrity.'));
  assert.ok(beforeRestartEvents.some((event) => event.type === 'location_integrity.response_recorded'));
  assert.ok(beforeRestartEvents.some((event) => event.type === 'location_integrity.recheck_completed'));
  assert.ok(beforeRestartEvents.some((event) => event.type === 'location_integrity.reviewer_action'));
  assert.equal(beforeRestartEvents.some((event) => JSON.stringify(event.payload).includes(challenge.body.data.challenge.nonce)), false, 'event chain stores nonce digests, not raw nonces');

  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  const restartedApp = express();
  restartedApp.use(express.json({ limit: '7mb' }));
  const restartedRouter = express.Router();
  apiStore = registerV5Routes(restartedRouter, { dataDir: apiDataDir, lenientCapture: true }).store;
  restartedApp.use(restartedRouter);
  await new Promise<void>((resolve) => { server = restartedApp.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const replayAfterRestart = await call(`/api/v5/cases/${caseId}/location-integrity/response`, { token: device, body: explanationBody, idempotencyKey: 'locationRestartReplayKey_20261126' });
  assert.equal(replayAfterRestart.status, 409, 'used challenge remains consumed after server restart');
  const detail = await call(`/api/v5/cases/${caseId}/review-detail`, { token: coordinator });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.integrityWorkflow.filter((item: { kind: string }) => item.kind === 'ASSESSMENT').length, 2);
  assert.equal(detail.body.data.integrityWorkflow.at(-1).kind, 'REVIEWER_ACTION');
  assert.equal(apiStore.verify('prod').ok, true, 'the persisted case event chain remains valid after restart');
});
