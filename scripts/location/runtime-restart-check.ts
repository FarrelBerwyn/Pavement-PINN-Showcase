/**
 * Runtime check for location integrity on the production build:
 *   start → /api/health, /api/runtime, /api/health/reference-data → device session → P1 preflight →
 *   evidence (real JPEG, face blur by the inference service) + report bound to the preflight → STOP →
 *   START again on the same data → case, P1 binding, fusion and audit chain survive; reusing the same
 *   confirmation after the restart is recorded as ALREADY_USED and the report is still accepted.
 *
 *   npx tsx scripts/location/runtime-restart-check.ts [out.json]                       (node dist/server.cjs)
 *   RESTART_CHECK_MODE=docker npx tsx scripts/location/runtime-restart-check.ts [out.json]   (Docker images)
 *
 * Isolation: node mode uses a temp DATA_DIR; docker mode uses its own network, named volumes and
 * container names (pp-li-*), all removed at the end. No user data directory, no .env and no
 * ports 80/443 are touched. Docker images: pavement-pinn-app:li-check, pavement-pinn-inference:li-check.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MODE = process.env.RESTART_CHECK_MODE === 'docker' ? 'docker' : 'node';
const PORT = Number(process.env.RESTART_CHECK_PORT ?? (MODE === 'docker' ? 5398 : 5397));
const PY_PORT = Number(process.env.RESTART_CHECK_PY_PORT ?? 8197);
const PYTHON = process.platform === 'win32' ? 'inference/.venv/Scripts/python.exe' : 'inference/.venv/bin/python';
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = randomBytes(32).toString('hex');
const steps: { step: string; ok: boolean; detail: string }[] = [];
const record = (step: string, ok: boolean, detail: string) => { steps.push({ step, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${step}  ${detail}`); };

interface Runtime {
  label: string;
  startInference(): Promise<void>;
  startApp(): Promise<void>;
  stopApp(): Promise<void>;
  readCases(): Record<string, any>;
  /** Keep app and inference logs before cleanup removes them (written only when a step failed). */
  saveLogs(dir: string): void;
  cleanup(): Promise<void>;
}

function docker(args: string[], allowFail = false): string {
  const out = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (out.status !== 0 && !allowFail) throw new Error(`docker ${args.slice(0, 3).join(' ')} failed: ${out.stderr.trim().slice(0, 400)}`);
  return out.stdout;
}

async function waitFor(url: string, timeoutMs: number, what: string) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try { const r = await fetch(url); if (r.ok) return await r.json().catch(() => ({})); } catch { /* starting */ }
    if (Date.now() > until) throw new Error(`${what} did not become healthy`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

function nodeRuntime(): Runtime {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-restart-check-'));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-restart-logs-'));
  const logTo = (name: string) => fs.openSync(path.join(logDir, name), 'a');
  let inference: ChildProcess | null = null;
  let app: ChildProcess | null = null;
  // A child that already exited (e.g. fail-closed startup) emits no further 'exit': resolve at once.
  const kill = (child: ChildProcess | null) => !child || child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => { child.once('exit', () => resolve()); child.kill(); });
  return {
    label: 'node dist/server.cjs',
    async startInference() {
      inference = spawn(PYTHON, ['-m', 'uvicorn', 'app.main:app', '--app-dir', 'inference', '--port', String(PY_PORT)], { stdio: ['ignore', logTo('inference.log'), logTo('inference.log')] });
      await waitFor(`http://127.0.0.1:${PY_PORT}/v1/geometry/health`, 180_000, 'inference');
    },
    async startApp() {
      if (!fs.existsSync('dist/server.cjs')) throw new Error('dist/server.cjs missing: run the build first');
      app = spawn(process.execPath, ['dist/server.cjs'], { env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), NODE_ENV: 'production', DEMO_AUTH: 'false', SESSION_SECRET: SECRET, VITE_BASE_PATH: '/', INFERENCE_URL: `http://127.0.0.1:${PY_PORT}`, NODE_TEST_CONTEXT: 'restart-check' }, stdio: ['ignore', logTo('app.log'), logTo('app.log')] });
      await waitFor(`${BASE}/api/health`, 60_000, 'app');
    },
    async stopApp() { await kill(app); app = null; },
    readCases() { const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'v5', 'cases.json'), 'utf8')); return raw.cases ?? raw; },
    saveLogs(dir) { fs.mkdirSync(dir, { recursive: true }); for (const f of fs.readdirSync(logDir)) fs.copyFileSync(path.join(logDir, f), path.join(dir, f)); },
    async cleanup() { await kill(app); await kill(inference); fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(logDir, { recursive: true, force: true }); }
  };
}

function dockerRuntime(): Runtime {
  const net = 'pp-li-net', data = 'pp-li-data', ledger = 'pp-li-ledger', appName = 'pp-li-app', infName = 'pp-li-inference';
  const removeContainers = () => { docker(['rm', '-f', appName, infName], true); };
  removeContainers();
  docker(['network', 'rm', net], true);
  docker(['volume', 'rm', data, ledger], true);
  docker(['network', 'create', net]);
  // docs/DEPLOY_ID.md step 6: the deletion ledger is created once on its own volume before the first start;
  // with V5_DELETION_LEDGER_REQUIRED=true the app refuses to start without it (CASE_DELETION_LEDGER_MISSING).
  docker(['run', '--rm', '-v', `${ledger}:/deletion-ledger`, 'pavement-pinn-app:li-check', 'sh', '-c', 'test -f /deletion-ledger/case-deletions.jsonl || : > /deletion-ledger/case-deletions.jsonl']);
  return {
    label: 'docker pavement-pinn-app:li-check',
    async startInference() {
      // Models are mounted read-only, as in docker-compose.yml (./models:/app/models).
      docker(['run', '-d', '--name', infName, '--network', net, '-v', `${path.resolve('models')}:/app/models:ro`, '-p', `127.0.0.1:${PY_PORT}:8100`, 'pavement-pinn-inference:li-check']);
      await waitFor(`http://127.0.0.1:${PY_PORT}/v1/geometry/health`, 300_000, 'inference container');
    },
    async startApp() {
      // Same production settings as docker-compose.yml, including the separate deletion-ledger volume.
      docker(['run', '-d', '--name', appName, '--network', net, '-p', `127.0.0.1:${PORT}:3100`,
        '-v', `${data}:/data`, '-v', `${ledger}:/deletion-ledger`,
        '-e', `SESSION_SECRET=${SECRET}`, '-e', `INFERENCE_URL=http://${infName}:8100`,
        '-e', 'V5_DELETION_LEDGER_PATH=/deletion-ledger/case-deletions.jsonl', '-e', 'V5_DELETION_LEDGER_REQUIRED=true',
        'pavement-pinn-app:li-check']);
      try { await waitFor(`${BASE}/api/health`, 120_000, 'app container'); }
      catch (error) { console.error(docker(['logs', '--tail', '40', appName], true)); throw error; }
    },
    async stopApp() { docker(['stop', '-t', '15', appName]); docker(['rm', appName]); },
    readCases() { const raw = JSON.parse(docker(['exec', appName, 'cat', '/data/v5/cases.json'])); return raw.cases ?? raw; },
    saveLogs(dir) {
      fs.mkdirSync(dir, { recursive: true });
      for (const name of [appName, infName]) {
        const out = spawnSync('docker', ['logs', name], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        fs.writeFileSync(path.join(dir, `${name}.log`), `${out.stdout ?? ''}${out.stderr ?? ''}`);
      }
    },
    async cleanup() { removeContainers(); docker(['volume', 'rm', data, ledger], true); docker(['network', 'rm', net], true); }
  };
}

async function call(url: string, opts: { token?: string; body?: unknown; key?: string } = {}) {
  const r = await fetch(`${BASE}${url}`, { method: opts.body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', ...(opts.token ? { 'x-v5-session': opts.token } : {}), ...(opts.key ? { 'Idempotency-Key': opts.key } : {}) }, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) });
  return { status: r.status, body: await r.json().catch(() => null) as any };
}

/** A real, decodable JPEG with random texture (unique per call), encoded by OpenCV from the inference venv. */
function realJpeg(): Buffer {
  const code = 'import cv2,numpy as np,sys,base64;img=np.random.randint(0,255,(480,640,3),dtype=np.uint8);img=cv2.GaussianBlur(img,(9,9),0);ok,buf=cv2.imencode(".jpg",img,[cv2.IMWRITE_JPEG_QUALITY,70]);sys.stdout.write(base64.b64encode(buf.tobytes()).decode())';
  const out = spawnSync(PYTHON, ['-c', code], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (out.status !== 0) throw new Error(`jpeg generation failed: ${out.stderr}`);
  return Buffer.from(out.stdout, 'base64');
}

async function main(rt: Runtime) {
  await rt.startInference();
  record('inference service up', true, rt.label.startsWith('docker') ? 'container pp-li-inference' : `port ${PY_PORT}`);
  await rt.startApp();
  record('startup + /api/health', true, rt.label);
  const runtime = await call('/api/runtime');
  record('/api/runtime', runtime.status === 200, `status ${runtime.status}`);
  const ref = await call('/api/health/reference-data');
  record('/api/health/reference-data', ref.status === 200, `pack ${ref.body?.data?.pack ?? 'n/a'}, missing ${ref.body?.data?.missing?.length ?? 'n/a'}`);
  const coord = await call('/api/v5/location-integrity/providers');
  record('provider readiness needs a staff session', coord.status === 401, `status ${coord.status}`);

  const token = (await call('/api/v5/session/device', { body: {} })).body.data.token as string;
  const session = randomUUID();
  const point = { lat: -6.2006, lon: 106.8574 };
  const samples = [0, 1, 2, 3].map((i) => ({ sequence: i + 1, lat: point.lat + i * 0.0000031 + 0.00000017, lon: point.lon - i * 0.0000027, accuracyM: 8 + i * 0.7, t: Date.now() - (4 - i) * 1500, speedMps: null, altitudeM: null, headingDeg: null }));
  const loc = { ...point, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: new Date().toISOString(), captureSessionId: session, gpsSamples: samples };
  const pre = await call('/api/v5/location-integrity/preflight', { token, body: loc });
  const seen = pre.body?.data?.assessment;
  record('P1 preflight', pre.status === 200 && !!seen?.assessmentId, `${pre.status} ${seen?.status} ${seen?.assessmentId}`);

  const upload = async () => {
    const bytes = realJpeg();
    const nonce = (await call('/api/v5/capture/nonce', { token, body: { action: 'OVERVIEW', evidenceDigest: createHash('sha256').update(bytes).digest('hex') } })).body?.data?.nonce;
    return call('/api/v5/evidence', { token, body: { nonce, image: `data:image/jpeg;base64,${bytes.toString('base64')}`, kind: 'OVERVIEW', gps: { lat: point.lat, lon: point.lon, accuracyM: 8 }, gpsSamples: samples, clientTime: new Date().toISOString() } });
  };
  const ev = await upload();
  record('evidence upload (production capture checks + face blur)', ev.status === 200, `${ev.status} ${ev.body?.error?.code ?? ev.body?.data?.id ?? ''} ${ev.body?.error?.message ?? ''}`);
  const confirmation = { confirmed: true, at: new Date().toISOString(), assessmentId: seen?.assessmentId, assessmentVersion: seen?.assessmentVersion, acknowledgedStatus: seen?.status };
  let caseId: string | null = null;
  if (ev.status === 200) {
    const sent = await call('/api/v5/cases', { token, key: randomUUID().replaceAll('-', ''), body: { mode: 'SINGLE', evidenceIds: [ev.body.data.id], ...loc, locationConfirmation: confirmation } });
    caseId = sent.body?.data?.caseId ?? null;
    record('report submitted and bound', sent.status === 200 && sent.body.data.locationIntegrityP1?.confirmedAssessmentId === seen?.assessmentId, `${sent.status} ${sent.body?.data?.publicCode ?? sent.body?.error?.code} p1=${sent.body?.data?.locationIntegrityP1?.status}`);
  }

  await rt.stopApp();
  record('app stopped', true, rt.label.startsWith('docker') ? 'docker stop (SIGTERM)' : 'SIGTERM');
  await rt.startApp();
  record('restart on the same data + /api/health', true, 'healthy');
  if (caseId) {
    const c = rt.readCases()[caseId];
    record('case, P1 binding and fusion persisted across restart', c?.locationIntegrityP1?.binding?.outcome === 'BOUND' && !!c?.locationIntegrityP1?.fusion?.fusionId, `binding ${c?.locationIntegrityP1?.binding?.outcome}, fusion ${c?.locationIntegrityP1?.fusion?.fusionId}`);
    const verify = await call('/api/v5/public/chain/prod/verify');
    record('audit chain verifies after restart', verify.body?.data?.ok === true, JSON.stringify(verify.body?.data ?? verify.body).slice(0, 120));
    const ev2 = await upload();
    const replay = await call('/api/v5/cases', { token, key: randomUUID().replaceAll('-', ''), body: { mode: 'SINGLE', evidenceIds: [ev2.body?.data?.id], ...loc, locationConfirmation: { ...confirmation, at: new Date().toISOString() } } });
    const rc = rt.readCases()[replay.body?.data?.caseId];
    record('confirmation replay after restart is ALREADY_USED, report still accepted', replay.status === 200 && rc?.locationIntegrityP1?.binding?.outcome === 'ALREADY_USED', `${replay.status} ${rc?.locationIntegrityP1?.binding?.outcome}`);
  }
}

const rt = MODE === 'docker' ? dockerRuntime() : nodeRuntime();
main(rt)
  .catch((error) => record('run', false, `${String(error?.message ?? error)}${error?.cause ? ` (cause: ${error.cause.code ?? ''} ${error.cause.message ?? error.cause})` : ''}`))
  .finally(async () => {
    if (!steps.every((s) => s.ok)) {
      const dir = path.join('verification', `location-runtime-${MODE}-failure-logs`);
      try { rt.saveLogs(dir); console.error(`logs kept in ${dir}`); } catch (error) { console.error('could not keep logs:', error); }
    }
    await rt.cleanup();
    const out = process.argv[2];
    if (out) fs.writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), mode: MODE, port: PORT, steps }, null, 2));
    process.exit(steps.length > 0 && steps.every((s) => s.ok) ? 0 : 1);
  });
