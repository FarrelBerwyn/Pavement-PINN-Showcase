/**
 * npm run verify:all — proves every flow of the application end to end (MISI_PUTARAN_2 §E1).
 *
 * Stages, in order: lint → typecheck (e2e suites too) → npm test → pytest (inference/) → build for
 * base "/" → Playwright: default, v5, flow-proof suite (each starts its own inference service and
 * production server on a throw-away DATA_DIR) → resilience (kill/restart, AI down, missing table,
 * rate limit) → smoke test against a fresh production server. Every stage runs even if an earlier
 * one failed, so the summary is complete. Output: verification/RINGKASAN.md and
 * verification/logs/<stage>.log. Exit code 0 only when every stage passed.
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const OUT = path.resolve(process.env.VERIFY_OUT ?? 'verification');
const LOGS = path.join(OUT, 'logs');
const TSX = path.join(ROOT, 'node_modules/tsx/dist/cli.mjs');
const RUN = process.env.VERIFY_RUN ?? new Date().toISOString();

interface Stage { key: string; title: string; command: string; status: 'LULUS' | 'GAGAL'; seconds: number; log: string; note: string }
const stages: Stage[] = [];

function run(key: string, title: string, command: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<Stage> {
  const log = path.join(LOGS, `${key}.log`);
  const started = Date.now();
  return new Promise((resolve) => {
    const out = fs.createWriteStream(log);
    out.write(`$ ${[command, ...args].join(' ')}\n# cwd ${opts.cwd ?? '.'} · ${new Date().toISOString()}\n\n`);
    const child = spawn(command, args, { cwd: opts.cwd ?? ROOT, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...opts.env } });
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on('close', (code) => {
      out.end(`\n# exit ${code}\n`);
      const stage: Stage = { key, title, command: [command, ...args].join(' ').replace(ROOT, '.'), status: code === 0 ? 'LULUS' : 'GAGAL', seconds: Math.round((Date.now() - started) / 1000), log: path.relative(ROOT, log), note: '' };
      stages.push(stage);
      console.log(`${stage.status === 'LULUS' ? '✔' : '✘'} ${title} (${stage.seconds} s) → ${stage.log}`);
      resolve(stage);
    });
  });
}

async function portFree(port: number) {
  try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(800) }); return false; } catch { return true; }
}

/** A fresh production server for the smoke test, then the smoke script against it. */
async function smokeStage() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-smoke-'));
  const port = 5397;
  const server = spawn(process.execPath, ['dist/server.cjs'], { cwd: ROOT, stdio: 'ignore', env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), VITE_BASE_PATH: '/', NODE_ENV: 'production', DEMO_AUTH: 'false', NODE_TEST_CONTEXT: 'smoke', SESSION_SECRET: randomBytes(32).toString('hex') } });
  for (let i = 0; i < 60; i++) { if (!(await portFree(port))) break; await new Promise((r) => setTimeout(r, 1000)); }
  const stage = await run('10-smoke', 'Smoke test pasca-deploy (npm run smoke) ke server produksi lokal', process.execPath, [TSX, 'scripts/smoke/smoke.ts', `http://127.0.0.1:${port}`]);
  server.kill('SIGTERM');
  return stage;
}

// ---- Flow matrix (E2): each flow lists the tests that prove it --------------------------------
type Proof = { suite: 'node' | 'py' | 'pw-default' | 'pw-v5' | 'pw-verify' | 'stage'; match: RegExp; label: string };
interface Flow { id: string; title: string; proofs: Proof[]; evidence: string; manual?: string }
const node = (match: RegExp, label = match.source) => ({ suite: 'node' as const, match, label });
const pw = (suite: 'pw-default' | 'pw-v5' | 'pw-verify', match: RegExp, label = match.source) => ({ suite, match, label });
const FLOWS: Flow[] = [
  { id: 'E2.1', title: 'Warga — lapor (kamera, GPS, konfirmasi lokasi, kode lacak, ringkasan integritas)', proofs: [pw('pw-verify', /\[E2\.1\]/, 'e2e-verify [E2.1]'), pw('pw-v5', /active PINN citizen report/, 'e2e-v5 location-integrity-active'), node(/citizen submit presents an explicit location warning/)], evidence: 'verification/screens/alur-warga-*.png, logs/flows/E2.1-citizen-report.json', manual: 'Kamera dan GPS HP sungguhan' },
  { id: 'E2.2', title: 'Warga — lacak, bukti tambahan, konfirmasi pemantauan, draf pengaduan 30 hari', proofs: [pw('pw-verify', /\[E2\.2\]/, 'e2e-verify [E2.2]'), node(/additional citizen evidence appends/), node(/complaint draft opens after 30 real days/), node(/a connected agency has no complaint draft before 30 days/), pw('pw-verify', /\[E2\.5\]/, 'e2e-verify [E2.5] (konfirmasi warga)')], evidence: 'verification/screens/alur-warga-6-pantau.png' },
  { id: 'E2.3', title: 'Fake GPS / integritas lokasi (10 skenario, panel reviewer, tanpa tuduhan, tidak ditolak)', proofs: [node(/\[E2\.3\] normal/), node(/\[E2\.3\] EXIF elsewhere/), node(/\[E2\.3\] reused coordinate/), node(/active PINN location workflow binds citizen challenges/), pw('pw-verify', /\[E2\.3\]/, 'e2e-verify [E2.3] panel reviewer')], evidence: 'tests/unit/location-integrity-scenarios.test.ts, verification/screens/alur-reviewer-fake-gps.png', manual: 'Mock-location Android native (belum tersambung)' },
  { id: 'E2.4', title: 'Login staf v6 (kode+PIN, terkunci, Kunci, kelola kode, isolasi instansi)', proofs: [node(/\[E2\.4\] repeated wrong PINs/), node(/sign-in: first time makes a PIN/), pw('pw-default', /locking requires the remembered-device PIN/), pw('pw-v5', /Team & Codes/), node(/another agency's case answers 404/)], evidence: 'logs/03-test.log, logs/06-e2e-default.log' },
  { id: 'E2.5', title: 'Alur kasus lengkap (jalur bahagia) sampai ditutup, PINN lewat inference asli', proofs: [pw('pw-verify', /\[E2\.5\]/, 'e2e-verify [E2.5]'), pw('pw-v5', /golden path/), node(/API walkthrough: report to accepted repair/)], evidence: 'logs/flows/E2.5-happy-path.json' },
  { id: 'E2.6', title: 'Jalur alternatif/negatif (tolak & ulang, inspeksi ulang, rencana kembali, alih SK, gabung, rujuk SP4N-LAPOR!, tunda, bahaya, buka kembali bergaransi, TEMPORARY tanpa biaya)', proofs: [pw('pw-verify', /\[E2\.6\] alternative paths/), pw('pw-verify', /\[E2\.6\] rework resubmitted/), pw('pw-verify', /\[E2\.6\] triage paths/), node(/a PERMANENT plan needs a cost estimate/)], evidence: 'logs/flows/E2.6-*.json' },
  { id: 'E2.7', title: 'Penentuan kewenangan (5 kota Jakarta, tol, Karawang, luar pilot, ambigu)', proofs: [pw('pw-verify', /\[E2\.7\]/, 'e2e-verify [E2.7]'), node(/toll over an arterial: the citizen is asked/), node(/outside the pilot goes to SP4N-LAPOR/)], evidence: 'logs/flows/E2.7-routing.json' },
  { id: 'E2.8', title: 'AI/CV (RDD2022 lewat Express, overlay, live, layanan mati)', proofs: [pw('pw-verify', /\[E2\.8\]/, 'e2e-verify [E2.8]'), node(/a failed or refused AI analysis is recorded as unavailable/), node(/without the AI service nothing is made up/), { suite: 'py', match: /test_cv_robustness/, label: 'pytest test_cv_robustness' }, { suite: 'stage', match: /09-ketahanan/, label: 'tahap ketahanan (AI dimatikan)' }], evidence: 'verification/ai/overlay-*.jpg, logs/flows/E2.8-ai-cv.json, logs/ketahanan.md' },
  { id: 'E2.9', title: 'PINN/MLET (skenario kendaraan, regangan, P10 ≤ P50 ≤ P90)', proofs: [pw('pw-verify', /\[E2\.9\]/, 'e2e-verify [E2.9]'), node(/vehicle scenario: each preset reaches MLET per axle/), { suite: 'py', match: /test_api\.py::test_assess_default_standard_axle_dual_tyres|test_monte_carlo/, label: 'pytest test_api (Monte Carlo)' }], evidence: 'logs/flows/E2.9-pinn.json' },
  { id: 'E2.10', title: 'Harga & biaya (impor CSV, TODO_VERIFY, opsi, aturan 20 %, desimal)', proofs: [pw('pw-verify', /\[E2\.10\]/, 'e2e-verify [E2.10]'), node(/the price book takes decimal prices/), node(/a price import is validated, OM only/)], evidence: 'logs/flows/E2.10-prices.json' },
  { id: 'E2.11', title: 'Laporan audit & anti-manipulasi (PDF, /v/, transparansi, ekspor, 4 manipulasi, OTS)', proofs: [pw('pw-verify', /\[E2\.11\] audit report/), pw('pw-verify', /\[E2\.11\] verification page/), node(/offline verifier: an untouched export passes/), node(/OpenTimestamps: detached \.ots file/)], evidence: 'verification/pdf/, logs/tamper/*.txt, screens/alur-verifikasi-*.png' },
  { id: 'E2.12', title: 'Privasi (tanpa data pribadi, 4 desimal, foto tanpa EXIF, hapus → tombstone)', proofs: [pw('pw-verify', /\[E2\.12\]/, 'e2e-verify [E2.12]'), node(/public coordinates are rounded to 4 decimals/), node(/DELETE case HTTP authorization/)], evidence: 'logs/flows/E2.12-privacy.json' },
  { id: 'E2.13', title: 'Hak akses (7 peran × endpoint penting)', proofs: [pw('pw-verify', /\[E2\.13\]/, 'e2e-verify [E2.13]'), node(/another agency's case answers 404/)], evidence: 'logs/matriks-akses.md' },
  { id: 'E2.14', title: 'Ketahanan (restart, idempoten, rate limit, AI mati, tabel hilang)', proofs: [{ suite: 'stage', match: /09-ketahanan/, label: 'tahap ketahanan' }, pw('pw-verify', /\[E2\.14\]/, 'e2e-verify [E2.14]'), node(/a 5xx answer is not kept/)], evidence: 'logs/ketahanan.md' },
  { id: 'E2.15', title: 'Tampilan: semua route, desktop & HP, tanpa error console/aset 404', proofs: [pw('pw-verify', /\[E2\.15\]/, 'e2e-verify [E2.15]')], evidence: 'verification/screens/desktop-*.png, hp-*.png, logs/sapuan-route.md', manual: 'Cek visual di HP sungguhan' },
  { id: 'E2.16', title: 'Build produksi (health, referensi, transparansi, SPA, demo mati)', proofs: [pw('pw-verify', /\[E2\.16\]/, 'e2e-verify [E2.16]'), { suite: 'stage', match: /10-smoke/, label: 'npm run smoke' }], evidence: 'logs/flows/E2.16-production.json, logs/10-smoke.log' }
];

type Result = { name: string; ok: boolean };
function nodeResults(): Result[] {
  const text = fs.existsSync(path.join(LOGS, '03-test.log')) ? fs.readFileSync(path.join(LOGS, '03-test.log'), 'utf8') : '';
  return [...text.matchAll(/^\s*([✔✖]) (.+?) \(\d/gm)].map((m) => ({ name: m[2], ok: m[1] === "✔" }));
}
function pyResults(): Result[] {
  const text = fs.existsSync(path.join(LOGS, '04-pytest.log')) ? fs.readFileSync(path.join(LOGS, '04-pytest.log'), 'utf8') : '';
  return [...text.matchAll(/^(PASSED|FAILED|ERROR) (\S+)/gm)].map((m) => ({ name: m[2], ok: m[1] === 'PASSED' }));
}
function pwResults(file: string): Result[] {
  if (!fs.existsSync(file)) return [];
  const report = JSON.parse(fs.readFileSync(file, 'utf8')) as { suites: unknown[] };
  const out: Result[] = [];
  const walk = (suite: any) => {
    for (const spec of suite.specs ?? []) out.push({ name: spec.title, ok: spec.ok === true });
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const s of report.suites) walk(s);
  return out;
}

function summary() {
  const results: Record<Proof['suite'], Result[]> = {
    node: nodeResults(),
    py: pyResults(),
    'pw-default': pwResults(path.join(LOGS, 'playwright-default.json')),
    'pw-v5': pwResults(path.join(LOGS, 'playwright-v5.json')),
    'pw-verify': pwResults(path.join(LOGS, 'playwright-verify.json')),
    stage: stages.map((s) => ({ name: s.key, ok: s.status === 'LULUS' }))
  };
  const flowRows = FLOWS.map((f) => {
    const proofs = f.proofs.map((p) => {
      const hits = results[p.suite].filter((r) => p.match.test(r.name));
      const ok = hits.length > 0 && hits.every((r) => r.ok);
      return { ...p, ok, count: hits.length };
    });
    return { ...f, status: proofs.every((p) => p.ok) ? 'LULUS' : 'GAGAL', proofs };
  });
  const count = (r: Result[]) => `${r.filter((x) => x.ok).length}/${r.length}`;
  const lines = [
    '# Ringkasan verifikasi menyeluruh (`npm run verify:all`)',
    '',
    `Dijalankan: ${RUN} · selesai ${new Date().toISOString()} · commit \`${spawnSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim()}\` · Node ${process.version}`,
    '',
    `**Hasil: ${stages.every((s) => s.status === 'LULUS') && flowRows.every((f) => f.status === 'LULUS') ? 'SEMUA LULUS' : 'ADA YANG GAGAL'}** — ${stages.filter((s) => s.status === 'LULUS').length}/${stages.length} tahap, ${flowRows.filter((f) => f.status === 'LULUS').length}/${flowRows.length} alur.`,
    '',
    `Jumlah tes: Node ${count(results.node)} lulus · Python ${count(results.py)} · Playwright default ${count(results['pw-default'])} · v5 ${count(results['pw-v5'])} · pembuktian alur ${count(results['pw-verify'])}.`,
    '',
    '## Tahap',
    '',
    '| # | Tahap | Hasil | Durasi | Perintah | Log |',
    '| --- | --- | --- | --- | --- | --- |',
    ...stages.map((s, i) => `| ${i + 1} | ${s.title} | ${s.status} | ${s.seconds} s | \`${s.command.replace(/\|/g, '\\|')}\` | ${s.log} |`),
    '',
    '## Matriks alur (E2)',
    '',
    '| Alur | Hasil | Dibuktikan oleh (jumlah tes) | Bukti | Perlu cek manual |',
    '| --- | --- | --- | --- | --- |',
    ...flowRows.map((f) => `| ${f.id} ${f.title} | ${f.status} | ${f.proofs.map((p) => `${p.ok ? '✔' : '✘'} ${p.label} (${p.count})`).join('<br>')} | ${f.evidence} | ${f.manual ?? '–'} |`),
    '',
    'Semua server dijalankan dari `dist/server.cjs` dengan `NODE_ENV=production`, `DEMO_AUTH=false`, `SESSION_SECRET` acak dan `DATA_DIR` sementara; layanan AI asli (FastAPI + OpenVINO) di port 8100. Isi `.data/` tidak disimpan.',
    ''
  ];
  fs.writeFileSync(path.join(OUT, 'RINGKASAN.md'), lines.join('\n'));
  return flowRows.every((f) => f.status === 'LULUS');
}

async function main() {
  // Playwright's own Chromium download may be unavailable; an installed Chrome works the same way.
  const chrome = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => fs.existsSync(p));
  if (!process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE && chrome) process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE = chrome;
  // Each run starts from an empty evidence folder, so nothing stale is left behind.
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(LOGS, { recursive: true });
  for (const port of [8100, 5277, 5310, 5390, 5396, 5397]) if (!(await portFree(port))) console.warn(`! port ${port} is in use; the stage that needs it will fail. Stop that process first.`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  await run('01-lint', 'Lint (tsc --noEmit)', npm, ['run', 'lint']);
  await run('02-typecheck', 'Typecheck termasuk suite e2e', npx, ['tsc', '-p', 'tsconfig.e2e.json']);
  await run('03-test', 'npm test (unit + integrasi)', process.execPath, [TSX, '--test', '--test-reporter=spec', 'tests/**/*.test.ts']);
  await run('04-pytest', 'pytest inference/', path.join(ROOT, 'inference/.venv/bin/python'), ['-m', 'pytest', '-q', '-rA', '-p', 'no:cacheprovider'], { cwd: path.join(ROOT, 'inference') });
  await run('05-build', 'Build produksi (base "/")', npm, ['run', 'build'], { env: { VITE_BASE_PATH: '/' } });
  await run('06-e2e-default', 'Playwright default (staf v6)', npx, ['playwright', 'test', '--reporter=list,json'], { env: { PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(LOGS, 'playwright-default.json') } });
  await run('07-e2e-v5', 'Playwright v5 (golden path + integritas lokasi)', npx, ['playwright', 'test', '-c', 'playwright.v5.config.ts', '--reporter=list,json'], { env: { PLAYWRIGHT_JSON_OUTPUT_NAME: path.join(LOGS, 'playwright-v5.json') } });
  await run('08-e2e-verify', 'Playwright pembuktian alur (e2e-verify, API + browser)', npx, ['playwright', 'test', '-c', 'playwright.verify.config.ts']);
  await run('09-ketahanan', 'Ketahanan (restart, AI mati, tabel hilang, rate limit)', process.execPath, [TSX, 'scripts/verify/resilience.ts']);
  await smokeStage();
  const flowsOk = summary();
  const ok = stages.every((s) => s.status === 'LULUS') && flowsOk;
  console.log(`\n${ok ? 'SEMUA LULUS' : 'ADA YANG GAGAL'} → ${path.relative(ROOT, path.join(OUT, 'RINGKASAN.md'))}`);
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
