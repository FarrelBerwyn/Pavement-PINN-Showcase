/** Shared helpers for the flow-proof suite (playwright.verify.config.ts). */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, type APIRequestContext } from '@playwright/test';

export const DATA_DIR = process.env.VERIFY_DATA_DIR!;
export const OUT = process.env.VERIFY_OUT ?? path.resolve('verification');
export const BASE = `http://127.0.0.1:${process.env.VERIFY_APP_PORT ?? 5390}`;
export const PY = `http://127.0.0.1:${process.env.VERIFY_PY_PORT ?? 8100}`;
const ACCESS = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'test-access.local.json'), 'utf8')) as { id: string; code: string; pin: string }[];
export const KRW = 'dpupr-karawang';
export const JKT = 'sudin-bm-jaktim';
/** Karawang regency road and a Jakarta Timur point (routed to the two seeded workspaces). */
export const AT_KRW = { lat: -6.3056, lon: 107.3006 };
export const AT_JKT = { lat: -6.2006, lon: 106.8574 };

export const staff = (id: string) => ACCESS.find((a) => a.id === id) ?? (() => { throw new Error(`no staff ${id}`); })();

/** Evidence written next to the test, for the summary (verification/logs/flows/<name>.json). */
export function evidence(name: string, data: unknown) {
  const dir = path.join(OUT, 'logs', 'flows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), `${JSON.stringify(data, null, 2)}\n`);
}

export interface Session { token: string; pin: string; id: string }
export type Res = { status: number; body: any };

export class Api {
  constructor(private readonly request: APIRequestContext) {}
  private headers(s?: Session | string, extra: Record<string, string> = {}) {
    const token = typeof s === 'string' ? s : s?.token;
    const pin = typeof s === 'string' ? undefined : s?.pin;
    return { 'content-type': 'application/json', ...(token ? { 'x-v5-session': token } : {}), ...(pin ? { 'x-v6-pin': pin } : {}), ...extra };
  }
  async get(url: string, s?: Session | string): Promise<Res> {
    const r = await this.request.get(`${BASE}${url}`, { headers: this.headers(s) });
    return { status: r.status(), body: await r.json().catch(async () => r.text()) };
  }
  async post(url: string, body: unknown, s?: Session | string, extra: Record<string, string> = {}): Promise<Res> {
    const r = await this.request.post(`${BASE}${url}`, { headers: this.headers(s, extra), data: body as Record<string, unknown> });
    return { status: r.status(), body: await r.json().catch(async () => r.text()) };
  }
  async del(url: string, body: unknown, s: Session): Promise<Res> {
    const r = await this.request.delete(`${BASE}${url}`, { headers: this.headers(s), data: body as Record<string, unknown> });
    return { status: r.status(), body: await r.json().catch(async () => r.text()) };
  }
  async login(id: string): Promise<Session> {
    const row = staff(id);
    const r = await this.post('/api/v6/session', { code: row.code, pin: row.pin });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { token: r.body.data.token, pin: row.pin, id };
  }
  async guest(code: string): Promise<Session> {
    const r = await this.post('/api/v6/session', { code });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { token: r.body.data.token, pin: '', id: 'guest' };
  }
  async device(): Promise<string> {
    const r = await this.post('/api/v5/session/device', {});
    expect(r.status).toBe(200);
    return r.body.data.token;
  }
  /** A live-capture photo through nonce + evidence (the real privacy blur and AI run on it). */
  async shot(s: Session | string, kind: string, stage?: string, bytes = syntheticJpeg(), at = AT_KRW): Promise<{ id: string; ai: any }> {
    const evidenceDigest = createHash('sha256').update(bytes).digest('hex');
    const n = await this.post('/api/v5/capture/nonce', { action: kind, evidenceDigest }, s);
    expect(n.status, JSON.stringify(n.body)).toBe(200);
    const r = await this.post('/api/v5/evidence', { nonce: n.body.data.nonce, image: `data:image/jpeg;base64,${bytes.toString('base64')}`, kind, stage, gps: { ...at, accuracyM: 8, speedMps: 0 }, motionSamples: 1, clientTime: new Date().toISOString() }, s);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { id: r.body.data.id, ai: r.body.data.ai };
  }
  async report(device: string, at = AT_KRW, extra: Record<string, unknown> = {}, bytes?: Buffer): Promise<{ caseId: string; publicCode: string; body: any }> {
    const photo = await this.shot(device, 'OVERVIEW', undefined, bytes, at);
    const now = new Date().toISOString();
    const r = await this.post('/api/v5/cases', { mode: 'SINGLE', evidenceIds: [photo.id], lat: at.lat, lon: at.lon, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: now, locationConfirmation: { confirmed: true, at: now }, sizeBand: 'M', classGuess: 'POTHOLE', ...extra }, device);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return { caseId: r.body.data.caseId, publicCode: r.body.data.publicCode, body: r.body };
  }
  async act(caseId: string, s: Session, action: string, body: Record<string, unknown> = {}): Promise<Res> {
    const c = await this.get(`/api/v5/cases/${caseId}`, s);
    expect(c.status, `${action}: read case ${JSON.stringify(c.body).slice(0, 300)}`).toBe(200);
    return this.post(`/api/v5/cases/${caseId}/transitions`, { action, expectedVersion: c.body.data.version, ...body }, s);
  }
  async ok(caseId: string, s: Session, action: string, body: Record<string, unknown> = {}): Promise<any> {
    const r = await this.act(caseId, s, action, body);
    expect(r.status, `${action}: ${JSON.stringify(r.body).slice(0, 400)}`).toBe(200);
    return r.body.data;
  }
}

let seed = Math.floor(Math.random() * 1e9);
/** A fresh photo (random grey blocks): the server refuses reused photos. Pillow from the inference venv. */
export function syntheticJpeg(): Buffer {
  seed += 7919;
  const code = 'import io,random,sys\nfrom PIL import Image\nr=random.Random(int(sys.argv[1]))\nim=Image.new("L",(800,600))\nfor y in range(12):\n  for x in range(16):\n    im.paste(r.randrange(256),(x*50,y*50,x*50+50,y*50+50))\nb=io.BytesIO();im.convert("RGB").save(b,"JPEG",quality=85);sys.stdout.buffer.write(b.getvalue())';
  const out = spawnSync(path.resolve('inference/.venv/bin/python'), ['-I', '-c', code, String(seed)], { maxBuffer: 8 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`synthetic photo: ${out.stderr.toString()}`);
  return out.stdout;
}

/**
 * An RDD2022 road-damage photo (tests/fixtures) with a unique comment. The comment changes the bytes,
 * not the picture: the server's perceptual hash still sees the same photo, so each fixture may be
 * uploaded as evidence by ONE test only (api-flows: D40/108, D20/803; ui-flows: D40/937).
 */
export function rddPhoto(file: string): Buffer {
  const bytes = fs.readFileSync(path.join('tests/fixtures/dataset-reference/rdd2022', file));
  const comment = Buffer.from(randomUUID());
  const seg = Buffer.from([0xff, 0xfe, 0, 0]);
  seg.writeUInt16BE(comment.length + 2, 2);
  return Buffer.concat([bytes.subarray(0, 2), seg, comment, bytes.subarray(2)]);
}

/** Moves a whole case to INSPECTION_VERIFIED in Karawang; returns the people involved. */
export async function toVerifiedInspection(api: Api, at = AT_KRW) {
  const device = await api.device();
  const made = await api.report(device, at);
  const coord = await api.login(`${KRW}-om1`);
  const approver = await api.login(`${KRW}-om2`);
  const inspector = await api.login(`${KRW}-fe1`);
  const supervisor = await api.login(`${KRW}-fe2`);
  await api.ok(made.caseId, coord, 'ACCEPT', { reason: 'Foto menunjukkan kerusakan jalan.', damageClass: 'POTHOLE' });
  await api.ok(made.caseId, coord, 'ASSIGN_INSPECTION', { inspectorAccountId: inspector.id, dueAt: new Date(Date.now() + 7 * 86_400_000).toISOString() });
  const photos = [await api.shot(inspector, 'OVERVIEW'), await api.shot(inspector, 'MARKER_NADIR'), await api.shot(inspector, 'DEPTH_RULER')];
  await api.ok(made.caseId, inspector, 'SUBMIT_INSPECTION', { verdict: 'CONFIRMED', classConfirmed: 'POTHOLE', lengthMm: 800, widthMm: 600, depthMmTyped: 70, evidenceIds: photos.map((p) => p.id) });
  await api.ok(made.caseId, coord, 'VERIFY_INSPECTION', { reason: 'Ukuran dan foto lengkap.', acknowledgeRulerMismatch: true });
  return { ...made, device, coord, approver, inspector, supervisor };
}

/** Plan → approval → work order → stages → supervisor → acceptance (PERMANENT, with a cost run). */
export async function toAcceptedRepair(api: Api, k: Awaited<ReturnType<typeof toVerifiedInspection>>) {
  const cost = await api.post(`/api/v5/cases/${k.caseId}/cost`, { mix: 'AC_WC' }, k.inspector);
  expect(cost.status, JSON.stringify(cost.body)).toBe(200);
  await api.ok(k.caseId, k.inspector, 'PROPOSE_PLAN', { repairType: 'HOT_MIX_FULL_DEPTH_PATCH', category: 'PERMANENT', urgency: 'PRIORITY', rationale: 'Lubang dalam di jalur roda.' });
  await api.ok(k.caseId, k.approver, 'APPROVE_PLAN', { reason: 'Ukuran dan biaya wajar sesuai.', budgetSource: 'APBD' });
  const order = await api.ok(k.caseId, k.coord, 'ISSUE_WORK_ORDER', { type: 'SWAKELOLA', executorName: 'Regu Uji', supervisorAccountId: k.supervisor.id, targetDate: new Date(Date.now() + 14 * 86_400_000).toISOString() });
  const crew = await api.guest(order.guestBadge.code);
  const stage = async (s: string, values?: Record<string, unknown>) => {
    const photo = await api.shot(crew, 'WORK_STAGE', s);
    const r = await api.post(`/api/v5/cases/${k.caseId}/stage-evidence`, { evidenceId: photo.id, values }, crew);
    expect(r.status, `stage ${s}: ${JSON.stringify(r.body)}`).toBe(200);
  };
  await stage('BEFORE');
  await stage('CUT_EDGES');
  await api.ok(k.caseId, crew, 'START_WORK', { useSavedStages: true });
  for (const s of ['CLEAN_DRY', 'TACK_COAT', 'DELIVERY_TICKET', 'MIX_TEMP_TRUCK', 'COMPACTION', 'AFTER']) await stage(s);
  await stage('MIX_TEMP_MAT', { temperatureC: 140 });
  await api.ok(k.caseId, crew, 'SUBMIT_WORK_EVIDENCE', { useSavedStages: true });
  return { crew, stage };
}
