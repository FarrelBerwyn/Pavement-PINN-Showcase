/**
 * Repeatable tamper-evidence demo (docs/DEMO_AUDIT_ID.md):
 *
 *   npm run demo:audit                      # self-contained: fresh demo store, starts and stops its servers
 *   npm run demo:audit -- --keep            # same, but leave the servers running for the browser demo
 *   npm run demo:audit -- --base http://127.0.0.1:3300 --data-dir .data/demo-audit/run-x
 *                                           # against a server that is already running on that store
 *
 * One road-damage case goes through the real API (citizen report, triage, inspection, plan, approval,
 * work order, repair stages, supervision, acceptance), then a coordinator issues the audit report PDF.
 * The script checks the public verification page, downloads the auditor export, verifies it offline
 * with the expected key fingerprint (must pass), changes ONE byte inside one event of a copy (must fail
 * at that event's seq), and writes the results to samples/.
 *
 * Every photo is a fresh synthetic picture (random grey blocks) made by the inference venv's Pillow:
 * the server refuses reused photos, and nothing here pretends to be a real road. All figures the crew
 * "declares" are demo inputs, not prices or measurements.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const KEEP = args.includes('--keep');
const PORT = Number(opt('--port') ?? 3300);
const INFERENCE_PORT = Number(opt('--inference-port') ?? 8100);
const OUT = path.resolve(ROOT, opt('--out') ?? 'samples');
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
const DATA_DIR = path.resolve(ROOT, opt('--data-dir') ?? path.join('.data', 'demo-audit', `run-${stamp}`));
const EXTERNAL_BASE = opt('--base');
const BASE = (EXTERNAL_BASE ?? `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const INFERENCE_URL = process.env.INFERENCE_URL ?? `http://127.0.0.1:${INFERENCE_PORT}`;
const WS = 'dpupr-karawang';
/** Karawang: the road owner resolves to Dinas PUPR Kabupaten Karawang (as in the e2e golden path). */
const AT = { lat: -6.3056, lon: 107.3006, accuracyM: 8, speedMps: 0 };
const PYTHON = path.join(ROOT, 'inference', '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const TSX = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

const started: ChildProcess[] = [];
const step = (text: string) => console.log(`\n▶ ${text}`);
const fail = (text: string): never => { throw new Error(text); };

async function up(url: string): Promise<boolean> {
  try { return (await fetch(url, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
}
async function waitFor(url: string, label: string, ms = 180_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await up(url)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  fail(`${label} did not become ready at ${url}`);
}

function chromeExecutable(): string | undefined {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  return [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe')
  ].find((p): p is string => !!p && fs.existsSync(p));
}

async function startServices() {
  if (!fs.existsSync(PYTHON)) fail('inference/.venv is missing. Create it first (README: "Layanan AI Python").');
  if (!(await up(`${INFERENCE_URL}/v1/geometry/health`))) {
    step(`Starting the AI service on ${INFERENCE_URL}`);
    const py = spawn(PYTHON, ['-m', 'uvicorn', 'app.main:app', '--app-dir', 'inference', '--port', String(INFERENCE_PORT)], { cwd: ROOT, stdio: 'ignore' });
    started.push(py);
    await waitFor(`${INFERENCE_URL}/v1/geometry/health`, 'AI service');
  } else {
    console.log(`  AI service already running at ${INFERENCE_URL}`);
  }
  if (await up(`${BASE}/api/health`)) fail(`Port ${PORT} is already serving something. Use --port <n>, or --base with --data-dir.`);
  step(`Seeding test staff into a fresh demo store: ${path.relative(ROOT, DATA_DIR)}`);
  execFileSync(process.execPath, [TSX, 'scripts/v6-create-workspaces.ts', DATA_DIR], { cwd: ROOT, stdio: 'inherit' });
  step(`Starting an isolated dev server on ${BASE}`);
  const chrome = chromeExecutable();
  const env = {
    ...process.env,
    DEMO_AUTH: 'false',
    INFERENCE_URL,
    AUTHORITY_LOOKUP: 'off',
    // Keeps the daily recurrence job from rewriting measurements/recurrence.json during a demo.
    NODE_TEST_CONTEXT: 'demo-audit',
    ...(chrome ? { PLAYWRIGHT_CHROMIUM_EXECUTABLE: chrome } : {})
  };
  const app = spawn(process.execPath, [TSX, 'scripts/dev/launch.ts', '--independent', '--data-dir', DATA_DIR, '--port', String(PORT)], { cwd: ROOT, env, stdio: 'ignore' });
  started.push(app);
  await waitFor(`${BASE}/api/health`, 'App server');
}

function stopServices() {
  for (const child of started.reverse()) if (child.exitCode === null) child.kill('SIGTERM');
}

// ---- HTTP helpers ----------------------------------------------------------------------------
type Res = { status: number; body: any };
async function call(url: string, opts: { token?: string; pin?: string; body?: unknown } = {}): Promise<Res> {
  const res = await fetch(`${BASE}${url}`, {
    method: opts.body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token } : {}), ...(opts.pin ? { 'x-v6-pin': opts.pin } : {}) },
    ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) })
  });
  const type = res.headers.get('content-type') ?? '';
  return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
}
const ok = (r: Res, what: string) => { if (r.status !== 200) fail(`${what}: HTTP ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`); return r.body.data; };

interface Staff { token: string; pin: string; id: string }
function credentials(): Record<string, { id: string; code: string; pin: string }> {
  const file = path.join(DATA_DIR, 'test-access.local.json');
  if (!fs.existsSync(file)) fail(`${file} not found. Seed the store with: npx tsx scripts/v6-create-workspaces.ts ${DATA_DIR} (before starting the server).`);
  const rows = JSON.parse(fs.readFileSync(file, 'utf8')) as { id: string; code: string; pin: string }[];
  return Object.fromEntries(rows.map((r) => [r.id, r]));
}
async function login(id: string): Promise<Staff> {
  const row = credentials()[id] ?? fail(`No test staff ${id}`);
  const data = ok(await call('/api/v6/session', { body: { code: row.code, pin: row.pin } }), `login ${id}`);
  return { token: data.token, pin: row.pin, id };
}

let photoSeed = Math.floor(Math.random() * 1e9);
function syntheticJpeg(): Buffer {
  photoSeed += 7919;
  const code = 'import io,random,sys\nfrom PIL import Image\nr=random.Random(int(sys.argv[1]))\nim=Image.new("L",(800,600))\nfor y in range(12):\n  for x in range(16):\n    im.paste(r.randrange(256),(x*50,y*50,x*50+50,y*50+50))\nb=io.BytesIO();im.convert("RGB").save(b,"JPEG",quality=85);sys.stdout.buffer.write(b.getvalue())';
  const out = spawnSync(PYTHON, ['-I', '-c', code, String(photoSeed)], { maxBuffer: 8 * 1024 * 1024 });
  if (out.status !== 0) fail(`could not make a synthetic photo: ${out.stderr.toString()}`);
  return out.stdout;
}
async function shot(token: string, kind: string, stage?: string): Promise<string> {
  const jpeg = syntheticJpeg();
  const evidenceDigest = createHash('sha256').update(jpeg).digest('hex');
  const { nonce } = ok(await call('/api/v5/capture/nonce', { token, body: { action: kind, evidenceDigest } }), 'nonce');
  const data = ok(await call('/api/v5/evidence', { token, body: { nonce, image: `data:image/jpeg;base64,${jpeg.toString('base64')}`, kind, stage, gps: AT, motionSamples: 1, clientTime: new Date().toISOString() } }), `photo ${kind}${stage ? ` ${stage}` : ''}`);
  return data.id as string;
}

function runVerifier(file: string, key: string): { code: number; output: string } {
  const r = spawnSync(process.execPath, [TSX, 'scripts/audit/verify-audit-export.ts', file, '--expect-key', key], { cwd: ROOT, encoding: 'utf8' });
  return { code: r.status ?? 1, output: `${r.stdout}${r.stderr}`.trim() };
}

// ---- The demo --------------------------------------------------------------------------------
async function demo() {
  if (!EXTERNAL_BASE) await startServices();
  else if (!(await up(`${BASE}/api/health`))) fail(`Nothing answers at ${BASE}/api/health`);

  step('Citizen reports a pothole with the live-capture API');
  const device = ok(await call('/api/v5/session/device', { body: {} }), 'device session').token as string;
  const overview = await shot(device, 'OVERVIEW');
  const now = () => new Date().toISOString();
  const sent = ok(await call('/api/v5/cases', { token: device, body: { mode: 'SINGLE', evidenceIds: [overview], lat: AT.lat, lon: AT.lon, accuracyM: AT.accuracyM, locationSource: 'device_gps', locationCapturedAt: now(), locationConfirmation: { confirmed: true, at: now() }, sizeBand: 'M', classGuess: null } }), 'report');
  const { caseId, publicCode } = sent;
  console.log(`  case ${caseId} · public code ${publicCode} · state ${sent.state}`);

  const coord = await login(`${WS}-om1`);
  const approver = await login(`${WS}-om2`);
  const inspector = await login(`${WS}-fe1`);
  const supervisor = await login(`${WS}-fe2`);
  const act = async (who: Staff, action: string, body: Record<string, unknown> = {}) => {
    const c = ok(await call(`/api/v5/cases/${caseId}`, { token: who.token, pin: who.pin }), 'read case');
    return ok(await call(`/api/v5/cases/${caseId}/transitions`, { token: who.token, pin: who.pin, body: { action, expectedVersion: c.version, ...body } }), action);
  };

  step('Coordinator accepts and assigns an inspection');
  await act(coord, 'ACCEPT', { reason: 'Foto menunjukkan kerusakan jalan di titik ini.', damageClass: 'POTHOLE' });
  await act(coord, 'ASSIGN_INSPECTION', { inspectorAccountId: inspector.id, dueAt: new Date(Date.now() + 7 * 86_400_000).toISOString() });

  step('Field engineer inspects on site');
  const inspectionPhotos = [await shot(inspector.token, 'OVERVIEW'), await shot(inspector.token, 'MARKER_NADIR'), await shot(inspector.token, 'DEPTH_RULER')];
  await act(inspector, 'SUBMIT_INSPECTION', { verdict: 'CONFIRMED', classConfirmed: 'POTHOLE', lengthMm: 800, widthMm: 600, depthMmTyped: 70, evidenceIds: inspectionPhotos });
  await act(coord, 'VERIFY_INSPECTION', { reason: 'Ukuran dan foto lengkap.', acknowledgeRulerMismatch: true });
  const cost = await call(`/api/v5/cases/${caseId}/cost`, { token: inspector.token, pin: inspector.pin, body: { mix: 'AC_WC' } });
  console.log(`  cost check: HTTP ${cost.status}`);

  step('Plan, approval by a different person (separation of duties), work order');
  await act(inspector, 'PROPOSE_PLAN', { repairType: 'HOT_MIX_FULL_DEPTH_PATCH', category: 'PERMANENT', urgency: 'PRIORITY', rationale: 'Lubang dalam di jalur kendaraan.' });
  await act(approver, 'APPROVE_PLAN', { reason: 'Ukuran dan rencana sesuai.', budgetSource: 'APBD' });
  const order = await act(coord, 'ISSUE_WORK_ORDER', { type: 'SWAKELOLA', executorName: 'Regu Demo', supervisorAccountId: supervisor.id, targetDate: new Date(Date.now() + 14 * 86_400_000).toISOString() });
  const crewToken = ok(await call('/api/v6/session', { body: { code: order.guestBadge.code } }), 'crew guest login').token as string;

  step('Crew documents every repair stage with live photos');
  const stage = async (s: string, values?: Record<string, unknown>) => ok(await call(`/api/v5/cases/${caseId}/stage-evidence`, { token: crewToken, body: { evidenceId: await shot(crewToken, 'WORK_STAGE', s), values } }), `stage ${s}`);
  await stage('BEFORE');
  await stage('CUT_EDGES');
  const crew: Staff = { token: crewToken, pin: '', id: 'crew' };
  await act(crew, 'START_WORK', { useSavedStages: true });
  for (const s of ['CLEAN_DRY', 'TACK_COAT', 'DELIVERY_TICKET', 'MIX_TEMP_TRUCK', 'COMPACTION', 'AFTER']) await stage(s);
  await stage('MIX_TEMP_MAT', { temperatureC: 140 });
  await act(crew, 'SUBMIT_WORK_EVIDENCE', { useSavedStages: true });

  step('Supervisor checks with an own photo; the approver accepts the work');
  await act(supervisor, 'VERIFY_WORK', { evidenceIds: [await shot(supervisor.token, 'WORK_STAGE', 'SUPERVISOR_AFTER')] });
  await act(approver, 'ACCEPT_WORK', { reason: 'Pengawas memeriksa setiap tahap.', maintenanceMonths: 6, phoDate: now() });

  step('Coordinator issues the audit report (PDF)');
  const doc = ok(await call('/api/v5/documents/audit-report', { token: coord.token, pin: coord.pin, body: { caseId } }), 'audit report');
  const pdfRes = await fetch(`${BASE}${doc.pdfUrl}`);
  if (!pdfRes.ok) fail(`PDF download: HTTP ${pdfRes.status}`);
  const pdf = Buffer.from(await pdfRes.arrayBuffer());
  if (createHash('sha256').update(pdf).digest('hex') !== doc.sha256) fail('downloaded PDF does not match the issued sha256');
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'laporan-audit-contoh.pdf'), pdf);
  console.log(`  ${doc.id} · sha256 ${doc.sha256} · ${pdf.length} bytes`);

  step('Public verification page data');
  const verify = ok(await call(`/api/v5/public/verify/${doc.id}`), 'public verify');
  const checks = verify.checks as Record<string, unknown>;
  const allTrue = checks.eventLogIntact === true && checks.checkpointRootMatches === true && checks.issuedEventFound === true && checks.storedFileMatchesLog === true && checks.firstFailure === null && checks.truncated === false && verify.checkpoint?.signatureAndLinksOk === true && verify.checkpoint?.historyOk === true;
  console.log(`  checks ${JSON.stringify(checks)} · checkpoint signature ${verify.checkpoint?.signatureAndLinksOk} · history ${verify.checkpoint?.historyOk}`);
  if (!allTrue) fail('a public verification check is not true');
  const fingerprint = verify.signingKey.fingerprintSha256 as string;
  fs.writeFileSync(path.join(OUT, 'verifikasi-dokumen.json'), `${JSON.stringify({ docId: verify.docId, version: verify.version, sha256: verify.sha256, snapshot: verify.snapshot, checks, checkpoint: { signatureAndLinksOk: verify.checkpoint?.signatureAndLinksOk, historyOk: verify.checkpoint?.historyOk }, signingKey: { keyId: verify.signingKey.keyId, fingerprintSha256: fingerprint }, ots: verify.ots, proves: verify.proves, doesNotProve: verify.doesNotProve }, null, 2)}\n`);

  step('Auditor downloads the export and verifies it offline');
  const auditor = await login(`${WS}-auditor`);
  const exp = await fetch(`${BASE}/api/v5/audit/export/prod`, { headers: { 'x-v5-session': auditor.token, 'x-v6-pin': auditor.pin } });
  if (!exp.ok) fail(`audit export: HTTP ${exp.status}`);
  const exportText = await exp.text();
  const exportDir = path.join(DATA_DIR, 'demo-exports');
  fs.mkdirSync(exportDir, { recursive: true });
  const exportFile = path.join(exportDir, 'audit-export-prod.json');
  fs.writeFileSync(exportFile, exportText);
  const good = runVerifier(exportFile, fingerprint);
  console.log(good.output.split('\n').map((l) => `  ${l}`).join('\n'));
  if (good.code !== 0) fail('the untouched export did not verify');

  step('Change ONE byte inside one event of a COPY and verify again');
  const parsed = JSON.parse(exportText) as { eventsJsonl: string };
  const lines = parsed.eventsJsonl.split('\n').filter((l) => l.trim());
  const targetSeq = Math.ceil(lines.length / 2);
  const targetLine = lines.find((l) => (JSON.parse(l) as { seq: number }).seq === targetSeq) ?? fail('target event not found');
  const escaped = JSON.stringify(targetLine).slice(1, -1);
  const lineAt = exportText.indexOf(escaped);
  if (lineAt < 0 || exportText.indexOf(escaped, lineAt + 1) >= 0) fail('target event is not unique in the export file');
  const tsAt = escaped.indexOf('server_received_at\\":\\"');
  const zAt = escaped.indexOf('Z', tsAt);
  const byteAt = lineAt + zAt - 1; // last millisecond digit of the event's server time
  const before = exportText[byteAt];
  if (!/[0-9]/.test(before)) fail('unexpected export layout');
  const after = String((Number(before) + 1) % 10);
  const tampered = `${exportText.slice(0, byteAt)}${after}${exportText.slice(byteAt + 1)}`;
  const tamperedFile = path.join(exportDir, 'audit-export-prod.TAMPERED-COPY.json');
  fs.writeFileSync(tamperedFile, tampered);
  const differing = [...Buffer.from(exportText)].filter((b, i) => b !== Buffer.from(tampered)[i]).length;
  const bad = runVerifier(tamperedFile, fingerprint);
  console.log(bad.output.split('\n').map((l) => `  ${l}`).join('\n'));
  const reportedSeq = Number(/fails at seq (\d+)/.exec(bad.output)?.[1] ?? NaN);
  if (bad.code === 0) fail('the tampered copy passed verification');
  if (reportedSeq !== targetSeq) fail(`the tampered copy failed at seq ${reportedSeq}, expected ${targetSeq}`);

  const targetType = (JSON.parse(targetLine) as { type: string }).type;
  const summary = [
    '# Hasil demo audit anti-manipulasi',
    '',
    `Dibuat oleh \`npm run demo:audit\` pada ${new Date().toISOString()}. Data demo (staf uji, foto sintetis), bukan data lapangan.`,
    '',
    `- Kasus: \`${caseId}\` · kode publik \`${publicCode}\``,
    `- Dokumen: \`${doc.id}\` · sha256 \`${doc.sha256}\` → \`samples/laporan-audit-contoh.pdf\``,
    `- Sidik jari kunci penanda tangan (sha256): \`${fingerprint}\``,
    `- Pemeriksaan publik /api/v5/public/verify/${doc.id}: semua bernilai benar → \`samples/verifikasi-dokumen.json\``,
    '',
    '## 1. Export asli → BERHASIL (exit 0)',
    '',
    '```text',
    `$ npm run audit:verify -- audit-export-prod.json --expect-key ${fingerprint}`,
    good.output,
    '```',
    '',
    `## 2. Salinan dengan 1 byte diubah → GAGAL (exit ${bad.code})`,
    '',
    `Byte yang diubah: digit milidetik terakhir \`server_received_at\` pada event seq ${targetSeq} (\`${targetType}\`), \`${before}\` → \`${after}\`. Jumlah byte berbeda: ${differing}.`,
    '',
    '```text',
    `$ npm run audit:verify -- audit-export-prod.TAMPERED-COPY.json --expect-key ${fingerprint}`,
    bad.output,
    '```',
    '',
    `Pemeriksa menunjuk tepat seq ${reportedSeq}, yaitu event yang diubah.`,
    ''
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'hasil-verifikasi-audit.md'), summary);

  console.log(`\n✔ Demo selesai. Hasil di ${path.relative(ROOT, OUT)}/ · export di ${path.relative(ROOT, exportDir)}/`);
  if (KEEP && !EXTERNAL_BASE) {
    console.log(`\nServer tetap menyala (--keep): ${BASE}/PavementPinn/  ·  halaman verifikasi: ${BASE}/PavementPinn/v/${doc.id}`);
    console.log('Tekan Ctrl+C untuk mematikan.');
    await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
  }
}

demo()
  .then(() => { stopServices(); })
  .catch((error: Error) => { console.error(`\n✘ ${error.message}`); stopServices(); process.exitCode = 1; });
