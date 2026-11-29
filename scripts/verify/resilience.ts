/**
 * Flow E2.14 (ketahanan) against the production bundle with default limits:
 *   1. the server is killed (SIGKILL) in the middle of a case and started again: data and the
 *      signed chain are intact and the case continues;
 *   2. the same Idempotency-Key twice gives the same case;
 *   3. the device-session rate limit answers 429 after 10 per minute;
 *   4. the AI service is stopped: a photo is refused with an explicit code, the live check answers
 *      INFERENCE_UNAVAILABLE, PINN answers PINN_UNAVAILABLE; nothing is invented;
 *   5. a reference table is missing: the server still starts and /api/health/reference-data names it.
 * Writes verification/logs/ketahanan.md; exit code 1 on any failure.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(process.env.VERIFY_OUT ?? 'verification');
const APP = Number(process.env.RESILIENCE_PORT ?? 5396);
const PY = Number(process.env.RESILIENCE_PY_PORT ?? 8100);
const BASE = `http://127.0.0.1:${APP}`;
const PYTHON = path.join(ROOT, 'inference/.venv/bin/python');
const TSX = path.join(ROOT, 'node_modules/tsx/dist/cli.mjs');
const steps: { step: string; ok: boolean; detail: string }[] = [];
const children: ChildProcess[] = [];
const secret = randomBytes(32).toString('hex');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function up(url: string) { try { return (await fetch(url, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; } }
async function waitUp(url: string, label: string) { for (let i = 0; i < 180; i++) { if (await up(url)) return; await sleep(1000); } throw new Error(`${label} did not start`); }
async function waitDown(url: string) { for (let i = 0; i < 30; i++) { if (!(await up(url))) return; await sleep(300); } }

function startInference(): ChildProcess {
  const p = spawn(PYTHON, ['-m', 'uvicorn', 'app.main:app', '--app-dir', 'inference', '--port', String(PY)], { cwd: ROOT, stdio: 'ignore' });
  children.push(p);
  return p;
}
function appEnv(dataDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return { ...process.env, DATA_DIR: dataDir, PORT: String(APP), VITE_BASE_PATH: '/', NODE_ENV: 'production', NODE_TEST_CONTEXT: 'resilience', DEMO_AUTH: 'false', SESSION_SECRET: secret, INFERENCE_URL: `http://127.0.0.1:${PY}`, ...extra };
}
/** `output`, when given, collects the server's stdout + stderr (e.g. to read the lock-recovery log line). */
function startApp(dataDir: string, extra: Record<string, string> = {}, output?: { text: string }): ChildProcess {
  const p = spawn(process.execPath, ['dist/server.cjs'], { cwd: ROOT, stdio: output ? ['ignore', 'pipe', 'pipe'] : 'ignore', env: appEnv(dataDir, extra) });
  if (output) for (const s of [p.stdout, p.stderr]) s?.on('data', (c: Buffer) => { output.text += c.toString(); });
  children.push(p);
  return p;
}
const kill = async (p: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') => { if (p.exitCode === null) p.kill(signal); await new Promise((r) => (p.exitCode !== null ? r(null) : p.once('exit', () => r(null)))); };

type Res = { status: number; body: any };
async function call(url: string, body?: unknown, token?: string, pin?: string, extra: Record<string, string> = {}): Promise<Res> {
  const r = await fetch(`${BASE}${url}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(token ? { 'x-v5-session': token } : {}), ...(pin ? { 'x-v6-pin': pin } : {}), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json().catch(() => null) };
}
function jpeg(seed: number): Buffer {
  const code = 'import io,random,sys\nfrom PIL import Image\nr=random.Random(int(sys.argv[1]))\nim=Image.new("L",(800,600))\nfor y in range(12):\n  for x in range(16):\n    im.paste(r.randrange(256),(x*50,y*50,x*50+50,y*50+50))\nb=io.BytesIO();im.convert("RGB").save(b,"JPEG",quality=85);sys.stdout.buffer.write(b.getvalue())';
  return spawnSync(PYTHON, ['-I', '-c', code, String(seed)], { maxBuffer: 8 << 20 }).stdout;
}
let seed = Date.now() % 1e6;
async function shot(token: string, pin?: string, kind = 'OVERVIEW') {
  const bytes = jpeg(seed++);
  const n = await call('/api/v5/capture/nonce', { action: kind, evidenceDigest: createHash('sha256').update(bytes).digest('hex') }, token, pin);
  return call('/api/v5/evidence', { nonce: n.body?.data?.nonce, image: `data:image/jpeg;base64,${bytes.toString('base64')}`, kind, gps: { lat: -6.3056, lon: 107.3006, accuracyM: 8, speedMps: 0 }, motionSamples: 1, clientTime: new Date().toISOString() }, token, pin);
}
async function record(step: string, fn: () => Promise<string>) {
  try { steps.push({ step, ok: true, detail: await fn() }); } catch (e) { steps.push({ step, ok: false, detail: (e as Error).message }); }
}
const must = (cond: unknown, message: string) => { if (!cond) throw new Error(message); };

async function main() {
  if (await up(`http://127.0.0.1:${PY}/v1/geometry/health`) || await up(`${BASE}/api/health`)) throw new Error(`port ${PY} or ${APP} is already in use; stop that process first`);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-resilience-'));
  execFileSync(process.execPath, [TSX, 'scripts/v6-create-workspaces.ts', dataDir], { cwd: ROOT, stdio: 'ignore' });
  const access = JSON.parse(fs.readFileSync(path.join(dataDir, 'test-access.local.json'), 'utf8')) as { id: string; code: string; pin: string }[];
  const om = access.find((a) => a.id === 'dpupr-karawang-om1')!;
  let py = startInference();
  await waitUp(`http://127.0.0.1:${PY}/v1/geometry/health`, 'inference');
  let app = startApp(dataDir);
  await waitUp(`${BASE}/api/health`, 'app');

  let caseId = '';
  let device = '';
  let token = '';
  await record('1. Server dimatikan paksa di tengah alur, lalu dinyalakan lagi', async () => {
    device = (await call('/api/v5/session/device', {})).body.data.token;
    const photo = await shot(device);
    must(photo.status === 200, `photo ${photo.status}`);
    const now = new Date().toISOString();
    const sent = await call('/api/v5/cases', { mode: 'SINGLE', evidenceIds: [photo.body.data.id], lat: -6.3056, lon: 107.3006, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: now, locationConfirmation: { confirmed: true, at: now } }, device);
    must(sent.status === 200, `report ${sent.status}`);
    caseId = sent.body.data.caseId;
    token = (await call('/api/v6/session', { code: om.code, pin: om.pin })).body.data.token;
    const c = (await call(`/api/v5/cases/${caseId}`, undefined, token, om.pin)).body.data;
    must((await call(`/api/v5/cases/${caseId}/transitions`, { action: 'ACCEPT', expectedVersion: c.version, reason: 'Foto menunjukkan kerusakan jalan.', damageClass: 'POTHOLE' }, token, om.pin)).status === 200, 'accept');
    const before = (await call(`/api/v5/cases/${caseId}`, undefined, token, om.pin)).body.data;
    const chainBefore = (await call('/api/v5/public/chain/prod/verify')).body.data;
    await kill(app, 'SIGKILL');
    await waitDown(`${BASE}/api/health`);
    // The killed server left its lock behind. Same host, recorded PID no longer running: the next
    // start proves the lock stale, removes it and logs that (server/runtime/fileStoreGuard.ts).
    const lockPath = path.join(fs.realpathSync(dataDir), '.pavement-pinn-single-instance.lock');
    must(fs.existsSync(lockPath), 'SIGKILL leaves the lock behind');
    const crashedPid = JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid;
    const restartLog = { text: '' };
    app = startApp(dataDir, {}, restartLog);
    await waitUp(`${BASE}/api/health`, 'app after restart');
    const recoveryLine = restartLog.text.split('\n').find((l) => l.includes('RECOVERED a stale single-instance lock')) ?? '';
    must(recoveryLine.includes(`pid=${crashedPid}`) && /is not running/.test(recoveryLine), `restart should log the lock recovery: ${restartLog.text.slice(0, 600)}`);
    must(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid === app.pid, 'the lock now belongs to the restarted server');
    // A second server on the same data while the first runs is still refused, and nothing is removed.
    const second = spawnSync(process.execPath, ['dist/server.cjs'], { cwd: ROOT, encoding: 'utf8', timeout: 30_000, env: appEnv(dataDir, { PORT: String(APP + 7) }) });
    must(second.status !== 0 && /still running/.test(`${second.stdout}${second.stderr}`), `a second live server must be refused (exit ${second.status})`);
    must(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid === app.pid, 'the refused start left the lock alone');
    const after = (await call(`/api/v5/cases/${caseId}`, undefined, token, om.pin));
    must(after.status === 200, `the session and the case survive the restart (HTTP ${after.status})`);
    must(after.body.data.state === before.state && after.body.data.version === before.version, `state/version changed: ${before.state}/${before.version} -> ${after.body.data.state}/${after.body.data.version}`);
    const chainAfter = (await call('/api/v5/public/chain/prod/verify')).body.data;
    must(chainAfter.ok && chainAfter.checked === chainBefore.checked, `chain ${JSON.stringify(chainAfter)}`);
    const next = await call(`/api/v5/cases/${caseId}/transitions`, { action: 'SET_PENDING', expectedVersion: after.body.data.version, reason: 'Menunggu anggaran setelah restart.', code: 'AWAITING_BUDGET', until: new Date(Date.now() + 86_400_000).toISOString() }, token, om.pin);
    must(next.status === 200, `the case continues after the restart (HTTP ${next.status})`);
    const chainNext = (await call('/api/v5/public/chain/prod/verify')).body.data;
    must(chainNext.ok, 'chain after continuing');
    return `kasus ${caseId}: setelah SIGKILL start berikutnya membuktikan kunci basi (PID ${crashedPid} tidak berjalan), menghapusnya dan mencatat di log; server kedua yang hidup bersamaan tetap ditolak; state ${before.state} v${before.version} utuh; rantai ${chainAfter.checked} event valid; transisi berikutnya HTTP 200; rantai ${chainNext.checked} event valid`;
  });

  await record('2. Kirim ulang dengan Idempotency-Key yang sama', async () => {
    const photo = await shot(device);
    const now = new Date().toISOString();
    const body = { mode: 'SINGLE', evidenceIds: [photo.body.data.id], lat: -6.3061, lon: 107.3011, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: now, locationConfirmation: { confirmed: true, at: now } };
    const key = `resilienceKey_${Date.now()}_01`;
    const a = await call('/api/v5/cases', body, device, undefined, { 'Idempotency-Key': key });
    const b = await call('/api/v5/cases', body, device, undefined, { 'Idempotency-Key': key });
    must(a.status === 200 && b.status === 200 && a.body.data.caseId === b.body.data.caseId, `${a.status}/${b.status} ${a.body?.data?.caseId} vs ${b.body?.data?.caseId}`);
    return `dua kiriman → satu kasus ${a.body.data.caseId}`;
  });

  await record('3. Batas permintaan (rate limit) sesi perangkat', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await call('/api/v5/session/device', {})).status);
    must(statuses.includes(429), `no 429 in ${statuses.join(',')}`);
    return `kode: ${statuses.join(', ')} (batas produksi 10/menit per IP; percobaan sebelumnya ikut dihitung)`;
  });

  await record('4. Layanan AI dimatikan', async () => {
    await kill(py);
    await waitDown(`http://127.0.0.1:${PY}/v1/geometry/health`);
    const staffPhoto = await shot(token, om.pin);
    must(staffPhoto.status !== 200 && /PRIVACY|UNAVAILABLE/.test(JSON.stringify(staffPhoto.body)), `photo without AI: ${staffPhoto.status} ${JSON.stringify(staffPhoto.body).slice(0, 200)}`);
    const anon = (await (await fetch(`${BASE}/api/auth/anonymous`, { method: 'POST' })).json()) as { token: string };
    const live = await fetch(`${BASE}/api/cv/live`, { method: 'POST', headers: { 'content-type': 'image/jpeg', authorization: `Bearer ${anon.token}` }, body: new Uint8Array(jpeg(seed++)) });
    const liveBody = await live.json() as { error?: { code: string } };
    must(live.status === 503 && liveBody.error?.code === 'INFERENCE_UNAVAILABLE', `live ${live.status} ${JSON.stringify(liveBody)}`);
    const pinn = await call(`/api/v5/cases/${caseId}/pinn`, { esalYear: 250000 }, token, om.pin);
    const pinnText = JSON.stringify(pinn.body);
    must(/UNAVAILABLE/.test(pinnText) || pinn.status >= 400, `pinn ${pinn.status} ${pinnText.slice(0, 200)}`);
    py = startInference();
    await waitUp(`http://127.0.0.1:${PY}/v1/geometry/health`, 'inference again');
    return `foto ditolak HTTP ${staffPhoto.status} (${staffPhoto.body?.error?.code}); live HTTP 503 INFERENCE_UNAVAILABLE; PINN HTTP ${pinn.status} ${pinn.body?.data?.run?.status ?? pinn.body?.error?.code ?? ''}; tidak ada hasil palsu`;
  });

  await record('5. Tabel referensi hilang', async () => {
    await kill(app);
    await waitDown(`${BASE}/api/health`);
    const ref = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-refdata-'));
    fs.cpSync(path.join(ROOT, 'docs/v5'), path.join(ref, 'v5'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'docs/v6'), path.join(ref, 'v6'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'docs/REFERENCE_DATA_MANIFEST.json'), path.join(ref, 'REFERENCE_DATA_MANIFEST.json'));
    fs.rmSync(path.join(ref, 'v5/data/authorities_jakarta.csv'));
    app = startApp(fs.mkdtempSync(path.join(os.tmpdir(), 'pp-resilience-ref-')), { REFERENCE_DATA_DIR: ref });
    await waitUp(`${BASE}/api/health`, 'app without a reference table');
    const report = (await call('/api/health/reference-data')).body.data;
    must(report.missing.some((f: string) => f.includes('authorities_jakarta.csv')), `missing list: ${JSON.stringify(report.missing)}`);
    return `server tetap jalan (/api/health 200); /api/health/reference-data melaporkan hilang: ${report.missing.join(', ')}`;
  });
  await kill(app);
}

main()
  .catch((e) => steps.push({ step: 'persiapan', ok: false, detail: (e as Error).message }))
  .finally(async () => {
    for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
    fs.mkdirSync(path.join(OUT, 'logs'), { recursive: true });
    const table = ['| Langkah | Hasil | Rincian |', '| --- | --- | --- |', ...steps.map((s) => `| ${s.step} | ${s.ok ? 'LULUS' : 'GAGAL'} | ${s.detail.replace(/\|/g, '\\|')} |`)];
    fs.writeFileSync(path.join(OUT, 'logs', 'ketahanan.md'), `# Ketahanan (E2.14)\n\nBuild produksi (dist/server.cjs, NODE_ENV=production, DEMO_AUTH=false, batas bawaan) + layanan inference asli.\n\n${table.join('\n')}\n`);
    for (const s of steps) console.log(`${s.ok ? '✔' : '✘'} ${s.step}: ${s.detail}`);
    process.exitCode = steps.length >= 5 && steps.every((s) => s.ok) ? 0 : 1;
  });
