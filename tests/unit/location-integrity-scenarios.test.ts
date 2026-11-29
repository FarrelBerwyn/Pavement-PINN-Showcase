/**
 * Flow E2.3: every Fake-GPS / location-integrity scenario through the real HTTP API. Each scenario
 * must (1) never reject the report, (2) show the reviewer the matching reason with its basis and
 * limitation, (3) show the citizen no reason code, score or accusation, (4) keep neutral wording.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, mock } from 'node:test';
import express from 'express';
import { registerV5Routes } from '../../server/v5/routes';
import type { V5Store } from '../../server/v5/store';
import { bannedWordsIn } from '../../src/domain/v5/wording';
import { TEST_PIN, seedWorkspace } from '../helpers/v6Access';

process.env.INFERENCE_URL = 'http://127.0.0.1:9';
process.env['V5_SESSION-ISSUE_LIMIT'] = '100';

let server: Server;
let base = '';
let store: V5Store;
let codes: Record<string, string> = {};

before(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-scenarios-'));
  codes = seedWorkspace(dataDir);
  const app = express();
  app.use(express.json({ limit: '7mb' }));
  const router = express.Router();
  store = registerV5Routes(router, { dataDir, lenientCapture: true }).store;
  app.use(router);
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.close(); });

const call = async (url: string, opts: { token?: string; body?: unknown } = {}) => {
  const res = await fetch(`${base}${url}`, { method: opts.body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token, 'x-v6-pin': TEST_PIN } : {}) }, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
  return { status: res.status, body: (await res.json()) as any };
};
const login = async (id: string) => (await call('/api/v6/session', { body: { code: codes[id], pin: TEST_PIN } })).body.data.token as string;
const device = async () => (await call('/api/v5/session/device', { body: {} })).body.data.token as string;

/** A minimal JPEG; with `gps` it carries an EXIF GPS block (TIFF little-endian, GPS IFD). */
function jpeg(gps?: [number, number]): Buffer {
  const seg = (marker: number, payload: Buffer) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
  const unique = seg(0xfe, Buffer.from(randomUUID()));
  const parts = [Buffer.from([0xff, 0xd8]), unique];
  if (gps) {
    const t = Buffer.alloc(200);
    t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4);
    t.writeUInt16LE(1, 8); // IFD0: one entry, GPSInfo -> 26
    t.writeUInt16LE(0x8825, 10); t.writeUInt16LE(4, 12); t.writeUInt32LE(1, 14); t.writeUInt32LE(26, 18); t.writeUInt32LE(0, 22);
    t.writeUInt16LE(4, 26); // GPS IFD: 4 entries at 28..76
    const entry = (k: number, tag: number, type: number, count: number, value: number | string) => {
      const o = 28 + k * 12;
      t.writeUInt16LE(tag, o); t.writeUInt16LE(type, o + 2); t.writeUInt32LE(count, o + 4);
      if (typeof value === 'string') t.write(value, o + 8, 'latin1'); else t.writeUInt32LE(value, o + 8);
    };
    const rationals = (off: number, deg: number) => {
      const d = Math.floor(deg), m = Math.floor((deg - d) * 60), s = Math.round(((deg - d) * 60 - m) * 60 * 100);
      [[d, 1], [m, 1], [s, 100]].forEach(([n, q], i) => { t.writeUInt32LE(n, off + i * 8); t.writeUInt32LE(q, off + i * 8 + 4); });
    };
    entry(0, 1, 2, 2, gps[0] < 0 ? 'S\0' : 'N\0');
    entry(1, 2, 5, 3, 80); rationals(80, Math.abs(gps[0]));
    entry(2, 3, 2, 2, gps[1] < 0 ? 'W\0' : 'E\0');
    entry(3, 4, 5, 3, 104); rationals(104, Math.abs(gps[1]));
    parts.push(seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t])));
  }
  parts.push(Buffer.from([0xff, 0xda, 0, 4, 1, 2, 9, 9, 0xff, 0xd9]));
  return Buffer.concat(parts);
}

async function photo(token: string, bytes = jpeg()) {
  const { nonce } = (await call('/api/v5/capture/nonce', { token, body: { action: 'OVERVIEW', evidenceDigest: createHash('sha256').update(bytes).digest('hex') } })).body.data;
  const r = await call('/api/v5/evidence', { token, body: { nonce, image: `data:image/jpeg;base64,${bytes.toString('base64')}`, kind: 'OVERVIEW', gps: { lat: -6.2006, lon: 106.8574, accuracyM: 8, speedMps: 0 }, motionSamples: 1, clientTime: new Date().toISOString() } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.data.id as string;
}

type Sample = { sequence: number; lat: number; lon: number; accuracyM: number; t: number; speedMps: number | null; altitudeM: number | null; headingDeg: number | null };
const jittered = (n: number, lat: number, lon: number, extra: Partial<Sample> = {}): Sample[] =>
  Array.from({ length: n }, (_, i) => ({ sequence: i + 1, lat: lat + i * 0.0000031 + 0.00000017, lon: lon - i * 0.0000027 + 0.00000013, accuracyM: 8 + i * 0.7, t: Date.now() - (n - i) * 1_500, speedMps: null, altitudeM: null, headingDeg: null, ...extra }));

async function submit(token: string, point: [number, number], samples: Sample[] | null, opts: { accuracyM?: number; image?: Buffer } = {}) {
  const evidenceId = await photo(token, opts.image);
  const body: Record<string, unknown> = { mode: 'SINGLE', evidenceIds: [evidenceId], lat: point[0], lon: point[1], accuracyM: opts.accuracyM ?? 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), locationConfirmation: { confirmed: true, at: new Date().toISOString() } };
  if (samples) Object.assign(body, { captureSessionId: randomUUID(), gpsSamples: samples });
  const sent = await call('/api/v5/cases', { token, body });
  return sent;
}

// Location-risk internals the citizen must never see (routing and the AI screening are separate, shown by design).
const CITIZEN_FORBIDDEN = /SAMPLE_|GPS_QUALITY|GPS_SAMPLE|ACCURACY_IMPLAUSIBLY|COORDINATE_PRECISION|SPEED_FIELD|HISTORY_|PHOTO_EXIF|JITTER|locationRisk|riskAssessment|fraudReview|browserDevice|"score"|fraud|palsu|curang/i;

async function expectScenario(name: string, sent: { status: number; body: any }, code: string | null) {
  assert.equal(sent.status, 200, `${name}: ${JSON.stringify(sent.body)}`);
  assert.equal(sent.body.data.state, 'TRIAGE', `${name}: the report is never rejected`);
  const citizenView = JSON.stringify({ ...sent.body.data, routing: undefined, screening: undefined, handledBy: undefined });
  assert.doesNotMatch(citizenView, CITIZEN_FORBIDDEN, `${name}: the citizen sees no reason code, score or accusation (found ${citizenView.match(CITIZEN_FORBIDDEN)?.[0]})`);
  const detail = await call(`/api/v5/cases/${sent.body.data.caseId}/review-detail`, { token: await login('ACC-COORD') });
  assert.equal(detail.status, 200);
  const reasons = detail.body.data.locationRiskAssessment.reasons as { code: string; basis: string; limitation: string }[];
  assert.equal(detail.body.data.locationRiskAssessment.mode, 'SHADOW');
  for (const r of reasons) {
    assert.ok(r.basis.length > 10 && r.limitation.length > 10, `${name}/${r.code}: basis and limitation are given`);
    assert.deepEqual(bannedWordsIn(`${r.basis} ${r.limitation}`), [], `${name}/${r.code}: neutral wording`);
  }
  const codes = reasons.map((r) => r.code);
  if (code) assert.ok(codes.includes(code), `${name}: expected ${code}, got ${codes.join(',')}`);
  else assert.deepEqual(codes.filter((c) => /^(GPS_|SAMPLE_|ACCURACY_|COORDINATE_|SPEED_|HISTORY_|PHOTO_|FINAL_)/.test(c)), [], `${name}: no location indicator, got ${codes.join(',')}`);
  assert.equal(store.get(sent.body.data.caseId)!.hazard, false, `${name}: severity untouched`);
  return codes;
}

test('[E2.3] normal: jittered real-looking samples raise no location indicator', async () => {
  await expectScenario('normal', await submit(await device(), [-6.20061, 106.85741], jittered(4, -6.20061, 106.85741)), null);
});

test('[E2.3] poor accuracy: samples above 100 m', async () => {
  await expectScenario('poor accuracy', await submit(await device(), [-6.21061, 106.84741], jittered(3, -6.21061, 106.84741, { accuracyM: 150 }), { accuracyM: 150 }), 'GPS_QUALITY_LIMITED');
});

test('[E2.3] stale time: samples ten minutes old', async () => {
  const s = jittered(3, -6.22061, 106.83741).map((x) => ({ ...x, t: x.t - 10 * 60_000 }));
  await expectScenario('stale', await submit(await device(), [-6.22061, 106.83741], s), 'GPS_SAMPLE_STALE');
});

test('[E2.3] impossible jump: 20 km in two seconds', async () => {
  const s = jittered(2, -6.23061, 106.82741);
  s[1] = { ...s[1], lat: s[1].lat + 0.2 };
  await expectScenario('jump', await submit(await device(), [-6.23061, 106.82741], s), 'SAMPLE_MOVEMENT_IMPLAUSIBLE');
});

test('[E2.3] no jitter: four identical readings over several seconds', async () => {
  const s = jittered(4, -6.24061, 106.81741).map((x) => ({ ...x, lat: -6.2406123, lon: 106.8174123, accuracyM: 9 }));
  await expectScenario('no jitter', await submit(await device(), [-6.2406123, 106.8174123], s), 'SAMPLE_JITTER_ABSENT');
});

test('[E2.3] accuracy under 1 m', async () => {
  await expectScenario('sub-metre', await submit(await device(), [-6.25061, 106.80741], jittered(3, -6.25061, 106.80741, { accuracyM: 0.4 })), 'ACCURACY_IMPLAUSIBLY_PRECISE');
});

test('[E2.3] rounded coordinates: every reading has 4 decimals or fewer', async () => {
  const s = jittered(3, -6.2606, 106.7974).map((x, i) => ({ ...x, lat: -6.2606 + i * 0.0001, lon: 106.7974 }));
  await expectScenario('rounded', await submit(await device(), [-6.2606, 106.7974], s), 'COORDINATE_PRECISION_LOW');
});

test('[E2.3] speed mismatch: standing still while moving 50 m per second', async () => {
  const s = jittered(2, -6.27061, 106.78741, { speedMps: 0 });
  s[1] = { ...s[1], lat: s[1].lat + 0.0009, t: s[0].t + 2_000 };
  await expectScenario('speed', await submit(await device(), [s[1].lat, s[1].lon], s), 'SPEED_FIELD_INCONSISTENT');
});

test('[E2.3] reused coordinate: the same fix as a report of the same reporter 15 minutes earlier', async () => {
  const token = await device();
  const fix = jittered(1, -6.28061, 106.77741);
  const past = Date.now() - 15 * 60_000;
  mock.timers.enable({ apis: ['Date'], now: past });
  try {
    const first = await submit(token, [fix[0].lat, fix[0].lon], fix.map((x) => ({ ...x, t: past - 1_000 })));
    assert.equal(first.status, 200, JSON.stringify(first.body));
  } finally {
    mock.timers.reset();
  }
  await expectScenario('reuse', await submit(token, [fix[0].lat, fix[0].lon], fix.map((x) => ({ ...x, t: Date.now() - 1_000 }))), 'HISTORY_COORDINATE_REUSE');
});

test('[E2.3] EXIF elsewhere: the photo metadata places it 5 km away', async () => {
  await expectScenario('exif', await submit(await device(), [-6.29061, 106.76741], jittered(3, -6.29061, 106.76741), { image: jpeg([-6.33561, 106.76741]) }), 'PHOTO_EXIF_LOCATION_MISMATCH');
});
