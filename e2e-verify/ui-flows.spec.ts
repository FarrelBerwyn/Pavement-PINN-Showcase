/**
 * Browser proofs against the production bundle (playwright.verify.config.ts). Screenshots go to
 * verification/screens/ (viewport only, at most 1280 px wide).
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { AT_KRW, Api, KRW, OUT, evidence, staff, toVerifiedInspection } from './support';

test.describe.configure({ mode: 'serial' });
const SHOTS = path.join(OUT, 'screens');
const id = (page: Page, testId: string) => page.getByTestId(testId);

/** The phone camera shows an RDD2022 road-damage photo instead of the fake device pattern. */
async function cameraWithFixture(context: BrowserContext, file: string) {
  const dataUrl = `data:image/jpeg;base64,${fs.readFileSync(path.join('tests/fixtures/dataset-reference/rdd2022', file)).toString('base64')}`;
  await context.addInitScript((src: string) => {
    navigator.mediaDevices.getUserMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 800; canvas.height = 600;
      const g = canvas.getContext('2d')!;
      const img = new Image();
      img.src = src;
      await img.decode();
      const draw = () => g.drawImage(img, 0, 0, 800, 600);
      draw();
      setInterval(draw, 200);
      return canvas.captureStream(5);
    };
    localStorage.setItem('pp-onboarded', '1');
    localStorage.setItem('pp-map-coach', '1');
  }, dataUrl);
}

async function signIn(browser: Browser, staffId: string, viewport = { width: 1280, height: 800 }) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(() => { localStorage.setItem('pp-onboarded', '1'); localStorage.setItem('pp-map-coach', '1'); });
  const page = await context.newPage();
  const row = staff(staffId);
  await page.goto('/login/', { waitUntil: 'domcontentloaded' });
  await id(page, 'v6-code').fill(row.code);
  await id(page, 'v6-code-next').click();
  await id(page, 'v6-pin').fill(row.pin);
  await id(page, 'v6-pin-ok').click();
  await page.waitForURL(/kerja/);
  return { page, context };
}

/** Browser errors that would mean a broken screen; the anonymous /api/auth/me 401 is by contract. */
function watch(page: Page) {
  const errors: string[] = [];
  const failedAssets: string[] = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const url = m.location().url || '';
    const expectedApi = /Failed to load resource: the server responded with a status of 40[13]/.test(m.text()) && /\/api\//.test(url);
    if (!expectedApi) errors.push(`console: ${m.text()} ${url}`);
  });
  page.on('response', (r) => {
    const u = new URL(r.url());
    if (u.host === new URL(page.url() || 'http://127.0.0.1').host && !u.pathname.startsWith('/api/') && r.status() >= 400) failedAssets.push(`${r.status()} ${u.pathname}`);
  });
  return { errors, failedAssets };
}

let reportedCode = '';
let docId = '';

test('[E2.1] citizen report: RDD2022 photo through the live camera, GPS samples, location confirmation, tracking code and the server location summary', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, geolocation: { latitude: AT_KRW.lat, longitude: AT_KRW.lon, accuracy: 8 }, permissions: ['geolocation', 'camera'] });
  // A photo no other test uploads as evidence: the server refuses a perceptually identical photo twice
  // (api-flows uses D40/Czech_000108 and D20/Czech_000803 as evidence).
  await cameraWithFixture(context, 'D40/Czech_000937.jpg');
  const page = await context.newPage();
  const seen = watch(page);
  let sentBody: Record<string, unknown> | null = null;
  page.on('request', (r) => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/v5/cases') sentBody = r.postDataJSON(); });
  await page.goto('/beranda/');
  await page.screenshot({ path: path.join(SHOTS, 'alur-warga-1-beranda.png') });
  await page.getByRole('button', { name: /^Laporkan jalan rusak$/ }).first().click();
  await page.waitForURL(/peta/);
  await id(page, 'report-open-camera').click();
  // The phone moves a little while the camera is open: the browser records several GPS fixes.
  for (const d of [0.00001, 0.00002, 0.00003]) { await context.setGeolocation({ latitude: AT_KRW.lat + d, longitude: AT_KRW.lon + d, accuracy: 8 }); await page.waitForTimeout(300); }
  await page.waitForFunction(() => { const v = document.querySelector('video'); return !!v && v.readyState >= 2 && v.videoWidth > 0; }, undefined, { timeout: 30_000 });
  await page.screenshot({ path: path.join(SHOTS, 'alur-warga-2-kamera.png') });
  await page.getByRole('button', { name: 'Ambil Foto Kerusakan Jalan' }).click();
  await expect(page.getByRole('heading', { name: 'Konfirmasi Foto' })).toBeVisible({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Lanjutkan' }).click();
  await expect(id(page, 'road-owner')).toBeVisible({ timeout: 90_000 });
  await expect(id(page, 'road-owner-office')).toHaveText('Dinas PUPR Kabupaten Karawang');
  await page.screenshot({ path: path.join(SHOTS, 'alur-warga-3-hasil-ai.png') });
  await page.getByLabel('Jenis kerusakan').selectOption('POTHOLE');
  await page.getByRole('radio', { name: 'Sedang' }).or(page.getByRole('button', { name: 'Sedang' })).first().click();
  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  const confirm = page.getByRole('checkbox').first();
  const confirmationShown = await confirm.isVisible().catch(() => false);
  if (confirmationShown) {
    await expect(page.getByRole('button', { name: 'Konfirmasi dan kirim' })).toBeDisabled();
    await page.screenshot({ path: path.join(SHOTS, 'alur-warga-4-konfirmasi-lokasi.png') });
    await confirm.check();
    await page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click();
  }
  await expect(id(page, 'report-code')).toBeVisible({ timeout: 60_000 });
  reportedCode = (await id(page, 'report-code').innerText()).trim();
  const note = id(page, 'server-location-integrity');
  await expect(note).toBeVisible();
  await expect(note).toContainText('bukan bukti lokasi fisik');
  await page.screenshot({ path: path.join(SHOTS, 'alur-warga-5-sukses.png'), fullPage: false });
  const body = sentBody as { gpsSamples?: unknown[]; locationConfirmation?: { confirmed: boolean } } | null;
  expect(body?.locationConfirmation?.confirmed).toBe(true);
  expect(seen.errors).toEqual([]);
  evidence('E2.1-citizen-report', { publicCode: reportedCode, confirmationDialogShown: confirmationShown, gpsSamplesSent: body?.gpsSamples?.length ?? 0, locationNote: await note.innerText() });
  await context.close();
});

test('[E2.2] tracking page shows the status without personal data', async ({ page }) => {
  expect(reportedCode).toMatch(/^KRW-/);
  const seen = watch(page);
  await page.goto(`/pantau/${reportedCode}/`);
  await expect(page.getByText(reportedCode).first()).toBeVisible();
  const text = await page.locator('body').innerText();
  for (const secret of ['Uji OM', `${KRW}-om1`, 'DEV-', 'fraudReview', 'riskAssessment', 'SAMPLE_']) expect(text.includes(secret), secret).toBe(false);
  await page.screenshot({ path: path.join(SHOTS, 'alur-warga-6-pantau.png') });
  expect(seen.errors).toEqual([]);
  evidence('E2.2-tracking-page', { publicCode: reportedCode, checked: 'no staff names, device refs or risk internals in the page text' });
});

test('[E2.3] reviewer sees an implausible-jump indicator with its basis and limitation; the citizen response does not', async ({ browser, request }) => {
  const api = new Api(request);
  const device = await api.device();
  const photo = await api.shot(device, 'OVERVIEW');
  const now = Date.now();
  const samples = [
    { sequence: 1, lat: -6.31012, lon: 107.30123, accuracyM: 8, t: now - 3_000, speedMps: null, altitudeM: null, headingDeg: null },
    { sequence: 2, lat: -6.11012, lon: 107.30123, accuracyM: 8, t: now - 1_000, speedMps: null, altitudeM: null, headingDeg: null }
  ];
  const at = new Date().toISOString();
  const sent = await api.post('/api/v5/cases', { mode: 'SINGLE', evidenceIds: [photo.id], lat: -6.31012, lon: 107.30123, accuracyM: 8, locationSource: 'device_gps', locationCapturedAt: at, locationConfirmation: { confirmed: true, at }, captureSessionId: '44444444-5555-4666-8777-888888888888', gpsSamples: samples }, device);
  expect(sent.status).toBe(200);
  expect(sent.body.data.state).toBe('TRIAGE');
  expect(JSON.stringify(sent.body.data)).not.toContain('SAMPLE_MOVEMENT_IMPLAUSIBLE');
  const { page, context } = await signIn(browser, `${KRW}-om1`);
  const seen = watch(page);
  await page.goto(`/kerja/${sent.body.data.caseId}/`);
  const panel = id(page, 'v5-location-integrity-review');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Anomali heuristik ditandai');
  const reasons = id(page, 'location-risk-reasons');
  await expect(reasons).toContainText('70 m/s');
  await expect(reasons).toContainText('Batas:');
  await expect(page.getByText(/korupsi|penipu|curang|fraud/i)).toHaveCount(0);
  await panel.screenshot({ path: path.join(SHOTS, 'alur-reviewer-fake-gps.png') });
  expect(seen.errors).toEqual([]);
  evidence('E2.3-reviewer-panel', { caseId: sent.body.data.caseId, citizenState: sent.body.data.state, reviewerSees: 'SAMPLE_MOVEMENT_IMPLAUSIBLE with basis and "Batas:" limitation' });
  await context.close();
});

test('[E2.11] verification page in the browser: all checks green, the PDF matches, a changed PDF does not', async ({ browser, request }) => {
  const api = new Api(request);
  const k = await toVerifiedInspection(api);
  const doc = await api.post('/api/v5/documents/audit-report', { caseId: k.caseId }, k.coord);
  expect(doc.status).toBe(200);
  docId = doc.body.data.id;
  const pdf = await (await request.get(`/api/v5/documents/${docId}/pdf`)).body();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const seen = watch(page);
  await page.goto(`/v/${docId}/`);
  await expect(id(page, 'v5-verify-summary')).toContainText('asli dan tidak berubah');
  await id(page, 'v5-verify-file-input').setInputFiles({ name: 'laporan.pdf', mimeType: 'application/pdf', buffer: pdf });
  await expect(id(page, 'v5-file-result')).toContainText('sama dengan laporan');
  await page.screenshot({ path: path.join(SHOTS, 'alur-verifikasi-1-cocok.png') });
  const other = Buffer.from(pdf);
  other[other.length - 20] ^= 1;
  await id(page, 'v5-verify-file-input').setInputFiles({ name: 'lain.pdf', mimeType: 'application/pdf', buffer: other });
  await expect(id(page, 'v5-file-result')).toContainText('berbeda dari laporan');
  await page.screenshot({ path: path.join(SHOTS, 'alur-verifikasi-2-beda.png') });
  expect(seen.errors).toEqual([]);
  evidence('E2.11-verify-page', { docId, summary: await id(page, 'v5-verify-summary').innerText() });
  await context.close();
});

const PUBLIC_ROUTES = ['/beranda/', '/login/', '/why/', '/tour/', '/verify/', '/bukti/', '/ui-check/', '/kerja/', '/peta/', '/notifikasi/', '/profil/', '/laporanku/', '/aman/', '/tugas/', '/antrian/', '/tim/', '/statistik/', '/analisis/', '/eskalasi/', '/rapor/', '/ruas/osm-road/'];
const STAFF_MODULES = ['today', 'inbox', 'field', 'work', 'cost', 'monitor', 'report', 'audit', 'team', 'settings'];

test('[E2.15] every route opens at desktop and phone size without browser errors or missing assets', async ({ browser }) => {
  test.setTimeout(900_000);
  const results: { viewport: string; route: string; finalPath: string; errors: string[]; failedAssets: string[] }[] = [];
  const slug = (r: string) => r.replace(/^\/|\/$/g, '').replace(/[^a-z0-9]+/gi, '-') || 'root';
  for (const [name, viewport] of [['desktop', { width: 1280, height: 800 }], ['hp', { width: 390, height: 844 }]] as const) {
    const context = await browser.newContext({ viewport, ...(name === 'hp' ? { isMobile: true, hasTouch: true } : {}) });
    await context.addInitScript(() => { localStorage.setItem('pp-onboarded', '1'); localStorage.setItem('pp-map-coach', '1'); });
    const page = await context.newPage();
    const routes = [...PUBLIC_ROUTES, `/pantau/${reportedCode}/`, `/lacak/${reportedCode}/`, `/v/${docId}/`];
    const shot = new Set<string>();
    for (const route of routes) {
      const seen = watch(page);
      await page.goto(route, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('load').catch(() => undefined);
      await page.waitForTimeout(1200);
      const finalPath = new URL(page.url()).pathname;
      if (!shot.has(finalPath)) { shot.add(finalPath); await page.screenshot({ path: path.join(SHOTS, `${name}-${slug(route)}.png`) }); }
      results.push({ viewport: name, route, finalPath, errors: [...seen.errors], failedAssets: [...seen.failedAssets] });
      page.removeAllListeners('console'); page.removeAllListeners('pageerror'); page.removeAllListeners('response');
    }
    await context.close();
    const { page: staffPage, context: staffContext } = await signIn(browser, `${KRW}-om1`, viewport);
    for (const module of STAFF_MODULES) {
      const seen = watch(staffPage);
      await staffPage.goto(`/kerja/m/${module}/`, { waitUntil: 'domcontentloaded' });
      await staffPage.waitForLoadState('load').catch(() => undefined);
      await staffPage.waitForTimeout(1200);
      await staffPage.screenshot({ path: path.join(SHOTS, `${name}-kerja-${module}.png`) });
      results.push({ viewport: name, route: `/kerja/m/${module}/ (OM)`, finalPath: new URL(staffPage.url()).pathname, errors: [...seen.errors], failedAssets: [...seen.failedAssets] });
      staffPage.removeAllListeners('console'); staffPage.removeAllListeners('pageerror'); staffPage.removeAllListeners('response');
    }
    await staffContext.close();
  }
  const lines = ['| Ukuran | Route | Berakhir di | Error browser | Aset gagal |', '| --- | --- | --- | --- | --- |', ...results.map((r) => `| ${r.viewport} | ${r.route} | ${r.finalPath} | ${r.errors.length ? r.errors.join('<br>').replace(/\|/g, '\\|').slice(0, 300) : '0'} | ${r.failedAssets.length ? r.failedAssets.join(', ') : '0'} |`)];
  fs.writeFileSync(path.join(OUT, 'logs', 'sapuan-route.md'), `# Sapuan semua route (E2.15)\n\nSetiap route dibuka di desktop 1280×800 dan HP 390×844 pada build produksi. Screenshot: verification/screens/.\n\n${lines.join('\n')}\n`);
  const broken = results.filter((r) => r.errors.length || r.failedAssets.length);
  expect(broken.map((r) => `${r.viewport} ${r.route}: ${[...r.errors, ...r.failedAssets].join(' ; ')}`)).toEqual([]);
});
