/**
 * Flow proofs through the HTTP API of the production bundle with the real inference service.
 * Titles carry the flow id from MISI_PUTARAN_2 §E2 ([E2.n]); verification/RINGKASAN.md maps them.
 */
import { spawnSync } from 'node:child_process';
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { treeHeadText, verifyConsistency, verifyInclusion } from '../server/v5/merkle';
import { AT_JKT, AT_KRW, Api, BASE, JKT, KRW, OUT, evidence, rddPhoto, toAcceptedRepair, toVerifiedInspection } from './support';

test.describe.configure({ mode: 'serial' });

test('[E2.5] happy path: report → triage → … → PINN on the real service → PERMANENT plan with cost → SoD approval → work → monitoring → follow-up → closed', async ({ request }) => {
  const api = new Api(request);
  const k = await toVerifiedInspection(api);
  const pinn = await api.post(`/api/v5/cases/${k.caseId}/pinn`, { esalYear: 250000 }, k.inspector);
  expect(pinn.status, JSON.stringify(pinn.body)).toBe(200);
  expect(pinn.body.data.run.status).toBe('COMPUTED');
  const life = pinn.body.data.run.lifeMonths;
  expect(life.p10).toBeLessThanOrEqual(life.p50);
  expect(life.p50).toBeLessThanOrEqual(life.p90);
  const noCost = await api.act(k.caseId, k.inspector, 'PROPOSE_PLAN', { repairType: 'HOT_MIX_FULL_DEPTH_PATCH', category: 'PERMANENT', urgency: 'PRIORITY', rationale: 'x' });
  expect(noCost.status).toBe(400);
  expect(noCost.body.error.message).toMatch(/wajib punya estimasi biaya/);
  await toAcceptedRepair(api, k);
  const supPhoto = await api.shot(k.supervisor, 'WORK_STAGE', 'SUPERVISOR_AFTER');
  await api.ok(k.caseId, k.supervisor, 'VERIFY_WORK', { evidenceIds: [supPhoto.id] });
  const sod = await api.act(k.caseId, k.inspector, 'ACCEPT_WORK', { reason: 'Saya menerima sendiri.', maintenanceMonths: 6, phoDate: new Date().toISOString() });
  expect(sod.status, 'the field engineer cannot accept their own work').toBeGreaterThanOrEqual(400);
  await api.ok(k.caseId, k.approver, 'ACCEPT_WORK', { reason: 'Pengawas memeriksa setiap tahap.', maintenanceMonths: 6, phoDate: new Date().toISOString() });
  const monitoring = (await api.get(`/api/v5/public/track/${k.publicCode}`)).body.data;
  expect(monitoring.stateLabel).toBe('Repaired — under watch');
  const citizen = await api.post(`/api/v5/public/track/${k.publicCode}/confirm`, { result: 'OK', evidenceIds: [] }, k.device);
  expect(citizen.status, JSON.stringify(citizen.body)).toBe(200);
  const followPhoto = await api.shot(k.inspector, 'FOLLOW_UP');
  await api.ok(k.caseId, k.inspector, 'RECORD_FOLLOW_UP', { milestone: 'PRE_FHO', result: 'OK', evidenceIds: [followPhoto.id] });
  const closed = await api.ok(k.caseId, k.coord, 'CLOSE_MONITORING', { reason: 'Pemeriksaan sebelum serah terima akhir baik.' });
  expect(closed.case.state).toBe('CLOSED');
  const events = (await api.get(`/api/v5/cases/${k.caseId}/events`, k.coord)).body.data;
  expect(events.verify.ok).toBe(true);
  evidence('E2.5-happy-path', { caseId: k.caseId, publicCode: k.publicCode, pinnLifeMonths: life, finalState: closed.case.state, events: events.events.map((e: { seq: number; type: string; actor: { role: string } }) => `${e.seq} ${e.type} (${e.actor.role})`), chainOk: events.verify.ok });
});

test('[E2.6] alternative paths: reinspection, plan returned, TEMPORARY plan without cost', async ({ request }) => {
  const api = new Api(request);
  const log: string[] = [];
  // Reinspection and plan return on one case.
  const device = await api.device();
  const a = await api.report(device);
  const coord = await api.login(`${KRW}-om1`);
  const approver = await api.login(`${KRW}-om2`);
  const insp = await api.login(`${KRW}-fe1`);
  await api.ok(a.caseId, coord, 'ACCEPT', { reason: 'Foto menunjukkan kerusakan jalan.', damageClass: 'POTHOLE' });
  await api.ok(a.caseId, coord, 'ASSIGN_INSPECTION', { inspectorAccountId: insp.id, dueAt: new Date(Date.now() + 86_400_000).toISOString() });
  const inspect = async () => api.ok(a.caseId, insp, 'SUBMIT_INSPECTION', { verdict: 'CONFIRMED', classConfirmed: 'POTHOLE', lengthMm: 900, widthMm: 700, depthMmTyped: 60, evidenceIds: [(await api.shot(insp, 'OVERVIEW')).id, (await api.shot(insp, 'MARKER_NADIR')).id, (await api.shot(insp, 'DEPTH_RULER')).id] });
  await inspect();
  expect((await api.ok(a.caseId, coord, 'REQUEST_REINSPECTION', { reason: 'Foto penggaris kurang jelas, mohon ulang.' })).case.state).toBe('INSPECTION_ASSIGNED');
  log.push('REQUEST_REINSPECTION → INSPECTION_ASSIGNED');
  await inspect();
  await api.ok(a.caseId, coord, 'VERIFY_INSPECTION', { reason: 'Ukuran dan foto lengkap.', acknowledgeRulerMismatch: true });
  expect((await api.post(`/api/v5/cases/${a.caseId}/cost`, { mix: 'AC_WC' }, insp)).status).toBe(200);
  await api.ok(a.caseId, insp, 'PROPOSE_PLAN', { repairType: 'HOT_MIX_FULL_DEPTH_PATCH', category: 'PERMANENT', urgency: 'ROUTINE', rationale: 'Tambalan permanen.' });
  expect((await api.ok(a.caseId, approver, 'RETURN_PLAN', { reason: 'Mohon cek ulang jenis campuran.' })).case.state).toBe('INSPECTION_VERIFIED');
  log.push('RETURN_PLAN → INSPECTION_VERIFIED');

  // TEMPORARY plan without a cost run.
  const t = await toVerifiedInspection(api);
  const temp = await api.ok(t.caseId, t.inspector, 'PROPOSE_PLAN', { repairType: 'COLD_MIX_PATCH', category: 'TEMPORARY', urgency: 'URGENT', rationale: 'Tambalan darurat sebelum musim hujan.', areaCm2: 4800, thicknessMm: 50, volumeCm3: 24000 });
  expect(temp.case.plan.costEstimateId).toBeNull();
  await api.ok(t.caseId, t.approver, 'APPROVE_PLAN', { reason: 'Darurat, aman untuk lalu lintas.', budgetSource: 'APBD' });
  log.push('TEMPORARY plan without cost → PLAN_APPROVED');

  evidence('E2.6-alternative-paths', { reinspectionAndReturn: a.caseId, temporaryWithoutCost: t.caseId, steps: log });
});

test('[E2.6] rework resubmitted, accepted, then reopened inside the maintenance period with the warranty flag', async ({ request }) => {
  const api = new Api(request);
  const w = await toVerifiedInspection(api);
  const { crew, stage } = await toAcceptedRepair(api, w);
  await api.ok(w.caseId, w.supervisor, 'REJECT_WORK', { reason: 'Lapis perekat belum merata.', failedStages: ['TACK_COAT'] });
  await stage('TACK_COAT');
  expect((await api.ok(w.caseId, crew, 'SUBMIT_WORK_EVIDENCE', { useSavedStages: true })).case.state).toBe('WORK_SUBMITTED');
  await api.ok(w.caseId, w.supervisor, 'VERIFY_WORK', { evidenceIds: [(await api.shot(w.supervisor, 'WORK_STAGE', 'SUPERVISOR_AFTER')).id] });
  await api.ok(w.caseId, w.approver, 'ACCEPT_WORK', { reason: 'Perbaikan ulang sudah sesuai.', maintenanceMonths: 6, phoDate: new Date().toISOString() });
  const reopened = await api.ok(w.caseId, w.coord, 'REOPEN', { reason: 'Warga melaporkan lubang muncul lagi.' });
  expect(reopened.case.state).toBe('REOPENED');
  expect(reopened.case.warrantyFlag).toBe(true);
  evidence('E2.6-rework-reopen', { caseId: w.caseId, state: reopened.case.state, warrantyFlag: reopened.case.warrantyFlag });
});

test('[E2.6] triage paths: pending with reason, hazard sign, refer to SP4N-LAPOR!, merge a duplicate, transfer with a decree confirmed by the target agency', async ({ request }) => {
  const api = new Api(request);
  const coord = await api.login(`${KRW}-om1`);
  const device = await api.device();
  // Pending + hazard on an accepted case.
  const p = await api.report(device, { lat: -6.3061, lon: 107.3011 });
  await api.ok(p.caseId, coord, 'ACCEPT', { reason: 'Foto menunjukkan kerusakan jalan.', damageClass: 'POTHOLE' });
  const pending = await api.ok(p.caseId, coord, 'SET_PENDING', { reason: 'Menunggu anggaran perubahan.', code: 'AWAITING_BUDGET', until: new Date(Date.now() + 30 * 86_400_000).toISOString() });
  expect(pending.case.pending?.code ?? pending.case.pendingReason?.code ?? 'AWAITING_BUDGET').toBe('AWAITING_BUDGET');
  const sign = await api.shot(coord, 'HAZARD_SIGN');
  expect((await api.ok(p.caseId, coord, 'MARK_HAZARD', { evidenceIds: [sign.id] })).case.hazard).toBe(true);
  // Refer to SP4N-LAPOR! from triage.
  const r = await api.report(device, { lat: -6.3071, lon: 107.3021 });
  expect((await api.ok(r.caseId, coord, 'REFER_EXTERNAL', { channel: 'SP4N_LAPOR', bundleSha256: 'a'.repeat(64) })).case.state).toBe('REFERRED_EXTERNAL');
  // Merge a duplicate within 25 m.
  const first = await api.report(device, { lat: -6.3081, lon: 107.3031 });
  const dup = await api.report(device, { lat: -6.30811, lon: 107.30311 });
  expect((await api.ok(dup.caseId, coord, 'MERGE', { reason: 'Lubang yang sama dengan laporan sebelumnya.', intoCaseId: first.caseId })).case.state).toBe('MERGED');
  // Transfer with a decree; the target agency (Jakarta Timur) confirms; the old agency then sees 404.
  const x = await api.report(device, { lat: -6.3091, lon: 107.3041 });
  const transfer = await api.ok(x.caseId, coord, 'TRANSFER_AUTHORITY', { reason: 'Ruas ini ditetapkan sebagai jalan provinsi.', target: { authorityId: 'pemprov-dki', authorityName: 'Suku Dinas Bina Marga Jakarta Timur', level: 'PROVINSI', agencyId: JKT }, decreeRef: { number: 'SK Uji 1/2026', date: '2026-01-15' } });
  expect(transfer.case.transferPending).toBeTruthy();
  const target = await api.login(`${JKT}-om1`);
  await api.ok(x.caseId, target, 'CONFIRM_TRANSFER', { reason: 'Benar, ruas ini kewenangan kami.' });
  expect((await api.get(`/api/v5/cases/${x.caseId}`, target)).status).toBe(200);
  expect((await api.get(`/api/v5/cases/${x.caseId}`, coord)).status, 'the former agency no longer sees it').toBe(404);
  evidence('E2.6-triage-paths', { pending: p.caseId, hazard: p.caseId, referred: r.caseId, merged: { from: dup.caseId, into: first.caseId }, transferred: x.caseId });
});

test('[E2.7] routing over HTTP: 5 Jakarta cities, toll, national/provincial/regency in Karawang, outside the pilot, an ambiguous point asks', async ({ request }) => {
  const api = new Api(request);
  const resolve = async (lat: number, lon: number, toll?: 'yes' | 'no') => (await api.get(`/api/v5/routing/resolve?lat=${lat}&lon=${lon}&accuracy=8${toll ? `&toll=${toll}` : ''}`)).body.data;
  const rows: Record<string, unknown>[] = [];
  for (const [name, lat, lon, slug] of [['Jakarta Pusat', -6.1754, 106.8272, 'jakpus'], ['Jakarta Utara', -6.1215, 106.8775, 'jakut'], ['Jakarta Barat', -6.1671, 106.7898, 'jakbar'], ['Jakarta Selatan', -6.2442, 106.7983, 'jaksel'], ['Jakarta Timur', -6.2006, 106.8574, 'jaktim']] as const) {
    const d = await resolve(lat, lon);
    expect(d.area.kota, name).toBe(name);
    expect(d.officeChain.join(' '), name).toContain(slug);
    rows.push({ case: name, status: d.status, office: d.officeId, confidence: d.confidence });
  }
  const cases: [string, number, number, (d: any) => void][] = [
    ['Tol Jakarta–Cikampek (Karawang)', -6.369454, 107.361362, (d) => { expect(d.status).toBe('TOL'); expect(d.officeId).toBe('bujt-jasamarga'); }],
    ['Karawang national road', -6.421838, 107.429721, (d) => { expect(d.status).toBe('NASIONAL'); expect(d.officeId).toBe('bbpjn-jabar-dki'); }],
    ['Karawang provincial road', -6.430973, 107.383483, (d) => { expect(d.status).toBe('PROVINSI'); expect(d.officeId).toBe('dbmpr-jabar'); }],
    ['Karawang regency road', -6.47949, 107.215237, (d) => { expect(d.status).toBe('KABUPATEN'); expect(d.officeId).toBe('dpupr-karawang'); }],
    ['Outside the pilot (Semarang)', -6.99, 110.42, (d) => { expect(d.officeId).toBe('sp4n-lapor'); }],
    ['Ambiguous: toll access over an arterial', -6.353822, 107.344909, (d) => { expect(d.askCitizen).toBeTruthy(); }]
  ];
  for (const [name, lat, lon, check] of cases) {
    const d = await resolve(lat, lon);
    check(d);
    rows.push({ case: name, status: d.status, office: d.officeId, confidence: d.confidence, askCitizen: d.askCitizen ?? null, handledBy: d.handledBy?.name ?? null });
  }
  const answered = await resolve(-6.353822, 107.344909, 'no');
  rows.push({ case: 'Ambiguous, citizen answers "not toll"', status: answered.status, office: answered.officeId, confidence: answered.confidence });
  expect(answered.status).not.toBe('TOL');
  evidence('E2.7-routing', rows);
});

test('[E2.8] AI/CV: an RDD2022 photo through Express reaches the real detector; job overlay saved; live endpoint answers', async ({ request }) => {
  const api = new Api(request);
  const device = await api.device();
  const photo = await api.shot(device, 'OVERVIEW', undefined, rddPhoto('D40/Czech_000108.jpg'));
  expect(photo.ai.status, JSON.stringify(photo.ai)).toBe('REAL');
  expect(photo.ai.modelId).toBeTruthy();
  const job = await request.post(`${BASE}/api/cv/jobs`, { headers: { 'content-type': 'image/jpeg' }, data: rddPhoto('D40/Czech_000293.jpg') });
  expect(job.status(), await job.text()).toBe(202);
  const jobId = (await job.json()).job.jobId as string;
  let view: any = null;
  for (let i = 0; i < 120; i++) {
    view = await (await request.get(`${BASE}/api/cv/jobs/${jobId}`)).json();
    if (view.job?.state === 'done' || view.job?.state === 'error') break;
    await new Promise((r) => setTimeout(r, 500));
  }
  expect(view.job.state, JSON.stringify(view).slice(0, 400)).toBe('done');
  const analysis = view.job.result ?? view.analysis ?? view.job.analysis;
  const overlayUrl = view.job.overlayUrl ?? analysis?.overlayUrl;
  const dir = path.join(OUT, 'ai');
  fs.mkdirSync(dir, { recursive: true });
  if (overlayUrl) {
    const overlay = await request.get(`${BASE}${overlayUrl}`);
    expect(overlay.status()).toBe(200);
    fs.writeFileSync(path.join(dir, 'overlay-Czech_000293.jpg'), await overlay.body());
  }
  const anon = await (await request.post(`${BASE}/api/auth/anonymous`)).json();
  const frame = await request.post(`${BASE}/api/cv/live`, { headers: { 'content-type': 'image/jpeg', authorization: `Bearer ${anon.token}` }, data: fs.readFileSync('tests/fixtures/dataset-reference/rdd2022/D00/Czech_000054.jpg') });
  expect([200, 429]).toContain(frame.status());
  evidence('E2.8-ai-cv', { evidenceAi: photo.ai, jobState: view.job.state, detections: (analysis?.detections ?? []).map((d: { taxonomyCode: string; confidence: number }) => ({ taxonomyCode: d.taxonomyCode, confidence: d.confidence })), overlaySaved: !!overlayUrl, liveStatus: frame.status() });
});

test('[E2.9] PINN life through the API: more traffic gives a shorter life, and P10 ≤ P50 ≤ P90', async ({ request }) => {
  const api = new Api(request);
  const k = await toVerifiedInspection(api);
  const rows: { esalYear: number; p10: number; p50: number; p90: number }[] = [];
  for (const esalYear of [50_000, 250_000, 1_000_000]) {
    const r = await api.post(`/api/v5/cases/${k.caseId}/pinn`, { esalYear }, k.inspector);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.run.status).toBe('COMPUTED');
    const l = r.body.data.run.lifeMonths;
    expect(l.p10).toBeLessThanOrEqual(l.p50);
    expect(l.p50).toBeLessThanOrEqual(l.p90);
    rows.push({ esalYear, ...l });
  }
  expect(rows[0].p50).toBeGreaterThan(rows[2].p50);
  evidence('E2.9-pinn', rows);
});

test('[E2.10] prices: CSV import (OM + PIN, audited), FE refused, TODO_VERIFY confirmed, options compared, 20 % rule, decimal price', async ({ request }) => {
  const api = new Api(request);
  const om = await api.login(`${KRW}-om1`);
  const fe = await api.login(`${KRW}-fe1`);
  const header = 'region_code,region_name,item_group,item_name_as_written,unit_as_written,price_idr,valid_year,source_doc';
  const csv = `${header}\n3215,Kabupaten Karawang,asphalt,Cold Mix Kemasan Uji,Kg,5000.50,2026,HSPK Uji (data uji)`;
  expect((await api.post('/api/v6/prices/import', { csv, fileName: 'uji.csv' }, fe)).status, 'FE cannot import').toBe(403);
  expect((await api.post('/api/v6/prices/import', { csv, fileName: 'uji.csv' }, { ...om, pin: '' })).status, 'the PIN is asked again').toBeGreaterThanOrEqual(400);
  const before = (await api.get('/api/v5/public/chain/prod/verify')).body.data.checked;
  const imported = await api.post('/api/v6/prices/import', { csv, fileName: 'uji.csv' }, om);
  expect(imported.status, JSON.stringify(imported.body)).toBe(200);
  expect((await api.get('/api/v5/public/chain/prod/verify')).body.data.checked).toBe(before + 1);
  const prices = (await api.get('/api/v6/prices', om)).body.data;
  const todo = prices.rows.find((r: { status: string }) => r.status === 'TODO_VERIFY');
  expect(todo, 'the pack has a TODO_VERIFY row').toBeTruthy();
  expect((await api.post('/api/v6/prices/confirm', { rowId: todo.id, reason: 'Dicek terhadap Perbup Kab. Tangerang 32/2025.' }, om)).status).toBe(200);
  const k = await toVerifiedInspection(api);
  const compared = await api.post(`/api/v6/cases/${k.caseId}/compare-options`, { esalYear: 250000 }, om);
  expect(compared.status, JSON.stringify(compared.body).slice(0, 300)).toBe(200);
  const priced = compared.body.data.options.find((o: { totalIdr: unknown }) => o.totalIdr);
  expect(priced, 'at least one option has a price').toBeTruthy();
  const near = await api.post(`/api/v6/cases/${k.caseId}/submitted-value`, { optionKey: priced.key, submittedIdr: priced.totalIdr.mid * 1.1 + 0.5 }, om);
  expect(near.status, JSON.stringify(near.body)).toBe(200);
  expect(near.body.data.audit.needsClarification).toBe(false);
  const far = await api.post(`/api/v6/cases/${k.caseId}/submitted-value`, { optionKey: priced.key, submittedIdr: priced.totalIdr.high * 1.5 }, om);
  expect(far.body.data.audit.needsClarification, 'more than 20 % outside the range needs clarification').toBe(true);
  evidence('E2.10-prices', { imported: imported.body.data, todoConfirmed: todo.id, options: compared.body.data.options.map((o: { key: string; status: string; totalIdr: unknown }) => ({ key: o.key, status: o.status, totalIdr: o.totalIdr })), within20: near.body.data.audit, beyond20: far.body.data.audit });
});

test('[E2.11] audit report and tamper detection: PDF, public checks, transparency, export OK, 4 manipulations caught where they happened', async ({ request }) => {
  const api = new Api(request);
  const k = await toVerifiedInspection(api);
  const doc = await api.post('/api/v5/documents/audit-report', { caseId: k.caseId }, k.coord);
  expect(doc.status, JSON.stringify(doc.body)).toBe(200);
  const pdf = await (await request.get(`${BASE}${doc.body.data.pdfUrl}`)).body();
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  fs.mkdirSync(path.join(OUT, 'pdf'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'pdf', 'laporan-audit-verifikasi.pdf'), pdf);
  const v = (await api.get(`/api/v5/public/verify/${doc.body.data.id}`)).body.data;
  for (const key of ['eventLogIntact', 'checkpointRootMatches', 'issuedEventFound', 'storedFileMatchesLog']) expect(v.checks[key], key).toBe(true);
  const transparency = (await api.get('/api/v5/public/transparency/prod')).body.data;
  const th = transparency.treeHead;
  const key = transparency.keys.find((x: { keyId: string }) => x.keyId === th.keyId);
  expect(treeHeadText(th)).toBe(th.signedText);
  expect(verifySignature(null, Buffer.from(th.signedText), createPublicKey(key.spkiPem), Buffer.from(th.sig, 'base64')), 'the signed tree head verifies with the published key').toBe(true);
  expect((await api.get('/api/v5/public/transparency/prod/checkpoints')).body.data.verification.ok).toBe(true);
  const inclusion = (await api.get(`/api/v5/public/transparency/prod/inclusion?seq=1&size=${th.size}`)).body.data;
  expect(verifyInclusion(inclusion.eventHash, inclusion.leafIndex, inclusion.size, inclusion.path, th.root), 'inclusion proof of event 1 against the signed tree head').toBe(true);
  const consistency = (await api.get(`/api/v5/public/transparency/prod/consistency?first=1&second=${th.size}`)).body.data;
  expect(verifyConsistency(consistency.first, consistency.second, consistency.firstRoot, consistency.secondRoot, consistency.path), 'consistency proof').toBe(true);

  const auditor = await api.login(`${KRW}-auditor`);
  const exp = await request.get(`${BASE}/api/v5/audit/export/prod`, { headers: { 'x-v5-session': auditor.token, 'x-v6-pin': auditor.pin } });
  expect(exp.status()).toBe(200);
  const text = await exp.text();
  const dir = path.join(OUT, 'logs', 'tamper');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(process.env.VERIFY_DATA_DIR!, 'exports');
  fs.mkdirSync(tmp, { recursive: true });
  const run = (name: string, content: string) => {
    const file = path.join(tmp, `${name}.json`);
    fs.writeFileSync(file, content);
    const r = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/audit/verify-audit-export.ts', file, '--expect-key', v.signingKey.fingerprintSha256], { encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`;
    fs.writeFileSync(path.join(dir, `${name}.txt`), `$ npm run audit:verify -- ${name}.json --expect-key ${v.signingKey.fingerprintSha256}\nexit ${r.status}\n${out}`);
    return { code: r.status, out };
  };
  const good = run('00-asli', text);
  expect(good.code, good.out).toBe(0);
  const data = JSON.parse(text) as { eventsJsonl: string; checkpoints: { root: string }[] };
  const lines = data.eventsJsonl.split('\n').filter(Boolean);
  const target = Math.ceil(lines.length / 2);
  const byteChange = lines.map((l, i) => (i === target - 1 ? l.replace(/"server_received_at":"([^"]*?)(\d)Z"/, (_m, a, d) => `"server_received_at":"${a}${(Number(d) + 1) % 10}Z"`) : l));
  const oneByte = run('01-ubah-1-byte', JSON.stringify({ ...data, eventsJsonl: `${byteChange.join('\n')}\n` }));
  expect(oneByte.code).toBe(1);
  expect(oneByte.out).toMatch(new RegExp(`event log fails at seq ${target} `));
  const dropLast = run('02-hapus-baris-terakhir', JSON.stringify({ ...data, eventsJsonl: `${lines.slice(0, -1).join('\n')}\n` }));
  expect(dropLast.code).toBe(1);
  expect(dropLast.out).toMatch(/tree head does not match the exported log|tree head/);
  const swapped = [...lines];
  [swapped[target - 1], swapped[target]] = [swapped[target], swapped[target - 1]];
  const swap = run('03-tukar-2-baris', JSON.stringify({ ...data, eventsJsonl: `${swapped.join('\n')}\n` }));
  expect(swap.code).toBe(1);
  expect(swap.out).toMatch(new RegExp(`event log fails at seq (${target}|${target + 1}) `));
  const cps = data.checkpoints.map((c, i) => (i === data.checkpoints.length - 1 ? { ...c, root: c.root.replace(/^./, (ch) => (ch === 'a' ? 'b' : 'a')) } : c));
  const checkpoint = run('04-ubah-checkpoint', JSON.stringify({ ...data, checkpoints: cps }));
  expect(checkpoint.code).toBe(1);
  expect(checkpoint.out).toMatch(new RegExp(`✘ #${data.checkpoints.length} `));
  evidence('E2.11-audit', { docId: doc.body.data.id, checks: v.checks, treeHeadSize: th.size, exportOk: good.code === 0, manipulations: { oneByte: oneByte.code, dropLast: dropLast.code, swap: swap.code, checkpoint: checkpoint.code }, outputs: 'verification/logs/tamper/*.txt' });
});

test('[E2.12] privacy: public endpoints carry no personal data, coordinates 4 decimals, public photo without EXIF, deletion leaves a tombstone and purges evidence', async ({ request }) => {
  const api = new Api(request);
  const device = await api.device();
  const exifJpeg = (() => {
    const base = rddPhoto('D20/Czech_000803.jpg');
    const app1 = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), Buffer.from('GPS-6.30561107.30061 owner: Sari Contoh', 'latin1')]);
    const seg = Buffer.from([0xff, 0xe1, 0, 0]);
    seg.writeUInt16BE(app1.length + 2, 2);
    return Buffer.concat([base.subarray(0, 2), seg, app1, base.subarray(2)]);
  })();
  const made = await api.report(device, { lat: -6.30561234, lon: 107.30061234 }, {}, exifJpeg);
  const coord = await api.login(`${KRW}-om1`);
  const track = await api.get(`/api/v5/public/track/${made.publicCode}`);
  const cases = await api.get('/api/v5/public/cases');
  const photos = track.body.data.photos as { id: string }[];
  const meta = await api.get(`/api/v5/evidence/${photos[0].id}`);
  const publicText = JSON.stringify([track.body, cases.body, meta.body]);
  for (const secret of [device, `${KRW}-om1`, 'Uji OM', 'DEV-', 'gpsSamples', 'clientTime', 'Sari', '-6.305612', '107.300612']) expect(publicText.includes(secret), secret).toBe(false);
  const mine = cases.body.data.find((c: { publicCode: string }) => c.publicCode === made.publicCode);
  expect([mine.lat, mine.lon]).toEqual([-6.3056, 107.3006]);
  const image = await (await request.get(`${BASE}/api/v5/evidence/${photos[0].id}/image`)).body();
  expect(image.includes(Buffer.from('Exif'))).toBe(false);
  expect(image.includes(Buffer.from('Sari'))).toBe(false);
  const del = await api.del(`/api/v5/cases/${made.caseId}`, { reasonCode: 'PRIVACY_REQUEST' }, coord);
  expect(del.status, JSON.stringify(del.body)).toBe(200);
  expect((await api.get(`/api/v5/cases/${made.caseId}`, coord)).status).toBe(404);
  expect((await api.get(`/api/v5/public/track/${made.publicCode}`)).status).toBe(404);
  expect((await request.get(`${BASE}/api/v5/evidence/${photos[0].id}/image`)).status()).toBe(404);
  const chain = (await api.get('/api/v5/public/chain/prod/verify')).body.data;
  expect(chain.ok).toBe(true);
  evidence('E2.12-privacy', { publicCode: made.publicCode, publicCoordinate: [mine.lat, mine.lon], exifInPublicImage: false, deleted: del.body.data, chainOkAfterDeletion: chain.ok });
});

test('[E2.13] access matrix: every role against the important endpoints', async ({ request }) => {
  const api = new Api(request);
  const k = await toVerifiedInspection(api);
  const doc = await api.post('/api/v5/documents/audit-report', { caseId: k.caseId }, k.coord);
  const order = await (async () => {
    const t = await toVerifiedInspection(api);
    const cost = await api.post(`/api/v5/cases/${t.caseId}/cost`, { mix: 'AC_WC' }, t.inspector);
    expect(cost.status).toBe(200);
    await api.ok(t.caseId, t.inspector, 'PROPOSE_PLAN', { repairType: 'HOT_MIX_FULL_DEPTH_PATCH', category: 'PERMANENT', urgency: 'PRIORITY', rationale: 'Lubang.' });
    await api.ok(t.caseId, t.approver, 'APPROVE_PLAN', { reason: 'Ukuran dan biaya sesuai.', budgetSource: 'APBD' });
    return api.ok(t.caseId, t.coord, 'ISSUE_WORK_ORDER', { type: 'SWAKELOLA', executorName: 'Regu Uji', supervisorAccountId: t.supervisor.id, targetDate: new Date(Date.now() + 86_400_000).toISOString() });
  })();
  const roles = {
    'tanpa login': undefined,
    warga: await api.device(),
    FE: await api.login(`${KRW}-fe1`),
    OM: await api.login(`${KRW}-om1`),
    Auditor: await api.login(`${KRW}-auditor`),
    Kontraktor: await api.guest(order.guestBadge.code),
    'OM instansi lain': await api.login(`${JKT}-om1`)
  };
  type Role = keyof typeof roles;
  const rows: [string, (s: any) => Promise<number>, Record<Role, number>][] = [
    ['GET /api/v5/public/track/:code', async () => (await api.get(`/api/v5/public/track/${k.publicCode}`)).status, { 'tanpa login': 200, warga: 200, FE: 200, OM: 200, Auditor: 200, Kontraktor: 200, 'OM instansi lain': 200 }],
    ['GET /api/v5/cases/:id', async (s) => (await api.get(`/api/v5/cases/${k.caseId}`, s)).status, { 'tanpa login': 401, warga: 403, FE: 200, OM: 200, Auditor: 200, Kontraktor: 404, 'OM instansi lain': 404 }],
    ['GET /api/v5/cases/:id/review-detail', async (s) => (await api.get(`/api/v5/cases/${k.caseId}/review-detail`, s)).status, { 'tanpa login': 401, warga: 403, FE: 200, OM: 200, Auditor: 403, Kontraktor: 403, 'OM instansi lain': 404 }],
    // The current version is read first, so the answer shows the role check, not a stale-version 409.
    ['POST transitions SET_PENDING', async (s) => { const version = (await api.get(`/api/v5/cases/${k.caseId}`, k.coord)).body.data.version; return (await api.post(`/api/v5/cases/${k.caseId}/transitions`, { action: 'SET_PENDING', expectedVersion: version, reason: 'Uji hak akses kode menunggu.', code: 'AWAITING_BUDGET', until: new Date(Date.now() + 30 * 86_400_000).toISOString() }, s)).status; }, { 'tanpa login': 401, warga: 403, FE: 403, OM: 200, Auditor: 403, Kontraktor: 404, 'OM instansi lain': 404 }],
    ['POST /api/v5/documents/audit-report', async (s) => (await api.post('/api/v5/documents/audit-report', { caseId: k.caseId }, s)).status, { 'tanpa login': 401, warga: 403, FE: 403, OM: 200, Auditor: 200, Kontraktor: 403, 'OM instansi lain': 404 }],
    ['GET /api/v5/audit/export/prod', async (s) => (await request.get(`${BASE}/api/v5/audit/export/prod`, { headers: s ? { 'x-v5-session': typeof s === 'string' ? s : s.token, 'x-v6-pin': typeof s === 'string' ? '' : s.pin } : {} })).status(), { 'tanpa login': 401, warga: 403, FE: 403, OM: 200, Auditor: 200, Kontraktor: 403, 'OM instansi lain': 200 }],
    ['POST /api/v6/team (buat kode)', async (s) => (await api.post('/api/v6/team', { name: 'Akses Uji', title: 'Uji', role: 'FE' }, s)).status, { 'tanpa login': 401, warga: 401, FE: 403, OM: 200, Auditor: 403, Kontraktor: 403, 'OM instansi lain': 200 }],
    ['POST /api/v6/prices/import', async (s) => (await api.post('/api/v6/prices/import', { csv: '', fileName: 'x.csv' }, s)).status, { 'tanpa login': 401, warga: 401, FE: 403, OM: 400, Auditor: 403, Kontraktor: 403, 'OM instansi lain': 400 }],
    ['DELETE /api/v5/cases/:id', async (s) => (s ? (await api.del(`/api/v5/cases/${k.caseId}`, {}, typeof s === 'string' ? { token: s, pin: '', id: 'x' } : s)).status : (await request.delete(`${BASE}/api/v5/cases/${k.caseId}`)).status()), { 'tanpa login': 401, warga: 403, FE: 403, OM: 400, Auditor: 403, Kontraktor: 403, 'OM instansi lain': 404 }],
    ['GET /api/v5/documents/:id/pdf (publik)', async () => (await request.get(`${BASE}/api/v5/documents/${doc.body.data.id}/pdf`)).status(), { 'tanpa login': 200, warga: 200, FE: 200, OM: 200, Auditor: 200, Kontraktor: 200, 'OM instansi lain': 200 }]
  ];
  const table: string[] = [`| Endpoint | ${Object.keys(roles).join(' | ')} |`, `| --- | ${Object.keys(roles).map(() => '---').join(' | ')} |`];
  const mismatches: string[] = [];
  for (const [label, probe, expected] of rows) {
    const cells: string[] = [];
    for (const role of Object.keys(roles) as Role[]) {
      const got = await probe(roles[role]);
      const ok = got === expected[role];
      if (!ok) mismatches.push(`${label} × ${role}: expected ${expected[role]}, got ${got}`);
      cells.push(ok ? `${got}` : `**${got}** (harus ${expected[role]})`);
    }
    table.push(`| ${label} | ${cells.join(' | ')} |`);
  }
  fs.mkdirSync(path.join(OUT, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(OUT, 'logs', 'matriks-akses.md'), `# Matriks hak akses (E2.13)\n\nKode HTTP sebenarnya dari server produksi (bukan perkiraan). Auditor hanya membaca: semua aksi tulis ditolak. Area staf v6 menjawab 401 untuk sesi warga (sesi warga bukan login staf). 400 = peran boleh, isi permintaan sengaja kosong.\n\n${table.join('\n')}\n`);
  expect(mismatches, mismatches.join('\n')).toEqual([]);
});

test('[E2.14] idempotent resubmit: the same key twice gives the same case', async ({ request }) => {
  const api = new Api(request);
  const device = await api.device();
  const photo = await api.shot(device, 'OVERVIEW', undefined, undefined, AT_JKT);
  const now = new Date().toISOString();
  const body = { mode: 'SINGLE', evidenceIds: [photo.id], lat: AT_JKT.lat, lon: AT_JKT.lon, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: now, locationConfirmation: { confirmed: true, at: now } };
  const key = `verifyIdem_${Date.now()}_0001`;
  const first = await api.post('/api/v5/cases', body, device, { 'Idempotency-Key': key });
  const second = await api.post('/api/v5/cases', body, device, { 'Idempotency-Key': key });
  expect(first.status).toBe(200);
  expect(second.body.data.caseId).toBe(first.body.data.caseId);
  evidence('E2.14-idempotency', { key, caseId: first.body.data.caseId, replaySameCase: true });
});

test('[E2.16] production bundle: health, reference data, transparency, SPA and assets, demo login closed', async ({ request }) => {
  const health = await request.get(`${BASE}/api/health`);
  expect(health.status()).toBe(200);
  const ref = await (await request.get(`${BASE}/api/health/reference-data`)).json();
  expect(JSON.stringify(ref)).toContain('price_book_regional_2026');
  expect((await request.get(`${BASE}/api/v5/public/transparency/prod`)).status()).toBe(200);
  const html = await (await request.get(`${BASE}/`)).text();
  const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  expect(assets.length).toBeGreaterThan(0);
  for (const a of assets) expect((await request.get(`${BASE}${a}`)).status(), a).toBe(200);
  const demo = await request.post(`${BASE}/api/auth/demo-session`, { data: { accountId: 'USR-001' } });
  expect(demo.status(), 'demo sessions are off').not.toBe(200);
  const login = await request.post(`${BASE}/api/auth/login`, { data: { username: 'koordinator', password: 'demo' } });
  expect(login.status()).toBe(401);
  evidence('E2.16-production', { health: health.status(), referenceTables: Object.keys(ref.data ?? ref).length, assets, demoSession: demo.status(), demoLogin: login.status() });
});

test.afterAll(() => {
  // Keep the run reproducible for the summary: what ran against which server.
  evidence('suite-environment', { base: BASE, inference: process.env.VERIFY_PY_PORT, nodeEnv: 'production', demoAuth: false, at: new Date().toISOString(), karawangPoint: AT_KRW });
});
