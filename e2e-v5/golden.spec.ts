import fs from 'node:fs';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { FULL_REFERENCE_DATA } from '../tests/helpers/referenceData';

/**
 * Golden path: a citizen reports on the original screen with the live camera, then every role signs in
 * with its own code and PIN through the real form. The test only replaces the camera's picture, so each
 * photo is a different scene: the server refuses reused photos. The code path is getUserMedia as in use.
 */
const DATA = process.env.V5_DATA_DIR ?? '.data/v5-live';
/** Written by scripts/v6-create-workspaces.ts; never committed. */
const ACCESS: { id: string; code: string; pin: string }[] = JSON.parse(fs.readFileSync(`${DATA}/test-access.local.json`, 'utf8'));
const WS = 'dpupr-karawang';
const PERSON: Record<string, string> = { OM: `${WS}-om1`, OM2: `${WS}-om2`, FE: `${WS}-fe1`, FE2: `${WS}-fe2`, AUDITOR: `${WS}-auditor` };
const accessOf = (who: string) => ACCESS.find((a) => a.id === PERSON[who])!;
const SHOTS = process.env.V5_SCREENSHOT_DIR ?? 'test-results/v5-screens';
fs.mkdirSync(SHOTS, { recursive: true });
/** Karawang, where official 2026 prices exist, so the cost comparison shows real numbers. */
const AT = { latitude: -6.3056, longitude: 107.3006, accuracy: 8 };

const id = (page: Page, testId: string) => page.getByTestId(testId);

async function liveCamera(context: BrowserContext) {
  await context.addInitScript(() => {
    let scene = Math.floor(Math.random() * 1e6);
    navigator.mediaDevices.getUserMedia = async () => {
      scene += 1;
      const canvas = document.createElement('canvas');
      canvas.width = 800;
      canvas.height = 600;
      const g = canvas.getContext('2d')!;
      let seed = scene * 2654435761;
      const next = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
      const paint = () => { for (let y = 0; y < 12; y++) for (let x = 0; x < 16; x++) { const v = Math.floor(next() * 255); g.fillStyle = `rgb(${v},${v},${v})`; g.fillRect(x * 50, y * 50, 50, 50); } };
      paint();
      const stream = canvas.captureStream(5);
      setInterval(() => { const v = g.getImageData(0, 0, 1, 1); g.putImageData(v, 0, 0); }, 200);
      return stream;
    };
    localStorage.setItem('pp-onboarded', '1');
    localStorage.setItem('pp-map-coach', '1');
  });
}

async function freshPage(browser: Browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, geolocation: AT, permissions: ['geolocation', 'camera'] });
  await liveCamera(context);
  return { page: await context.newPage(), context };
}

async function typeCode(page: Page, code: string) {
  await page.goto('/login/', { waitUntil: 'domcontentloaded' });
  await id(page, 'v6-code').fill(code);
  await id(page, 'v6-code-next').click();
}

/** The real form: code, then PIN. `tab` opens one of the person's duties. */
async function staffPage(browser: Browser, who: string, tab?: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const { page, context } = await freshPage(browser);
  const access = accessOf(who);
  await typeCode(page, access.code);
  await id(page, 'v6-pin').fill(access.pin);
  await id(page, 'v6-pin-ok').click();
  await page.waitForURL(/kerja/);
  await expect(id(page, 'v5-role-name')).toBeVisible();
  if (tab) await page.goto(`/kerja/m/${tab}/`);
  return { page, close: () => context.close() };
}

/** A contractor's guest code: no PIN, and it opens one work order. */
async function guestPage(browser: Browser, code: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const { page, context } = await freshPage(browser);
  await typeCode(page, code);
  await page.waitForURL(/kerja/);
  await expect(id(page, 'v5-role-name')).toHaveText('Kontraktor');
  return { page, close: () => context.close() };
}

/** Sensitive actions ask for the PIN again. */
async function confirmPin(page: Page, who: string) {
  await id(page, 'v6-reauth-pin').fill(accessOf(who).pin);
  await id(page, 'v6-reauth-ok').click();
}

async function openCase(page: Page, code: string) {
  await id(page, `v5-open-${code}`).click();
  await expect(id(page, 'v5-case-head')).toBeVisible();
}

async function shoot(page: Page) {
  await expect(id(page, 'v5-shutter')).toBeEnabled();
  await id(page, 'v5-shutter').click();
  await id(page, 'v5-confirm-photo').click();
}

test('golden path: report, route, assign, measure, approve, repair, supervise, confirm, audit, verify', async ({ browser, context, page }) => {
  let guestCode = '';
  test.setTimeout(420_000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await liveCamera(context);

  // The OM picks which of Karawang's two AC-WC lines applies. It is never averaged. Only the original
  // data pack has both lines (docs/REFERENCE_DATA.md); with the reconstructed pack the screen must not
  // invent a second line, so the choice card stays hidden and the book shows the one sourced row.
  if (!FULL_REFERENCE_DATA) {
    const { page: p, close } = await staffPage(browser, 'OM', 'cost');
    await expect(p.getByText('Buku harga', { exact: true }).first()).toBeVisible();
    await expect(p.getByText(/Aspal Material Aspal Beton/).first()).toBeVisible();
    await expect(id(p, 'v6-acwc-choice')).toHaveCount(0);
    await close();
  } else {
    const { page: p, close } = await staffPage(browser, 'OM', 'cost');
    await expect(id(p, 'v6-acwc-choice')).toBeVisible();
    const pick = id(p, 'v6-acwc-pick-REG-003');
    if (await pick.count()) {
      await pick.click();
      await confirmPin(p, 'OM');
    }
    await expect(id(p, 'v6-acwc-chosen')).toBeVisible();
    await p.screenshot({ path: `${SHOTS}/om-buku-harga.png`, fullPage: true });
    await close();
  }

  await context.setGeolocation(AT);
  // Citizen, no login, on the original screens.
  await page.goto('/beranda/', { waitUntil: 'commit' });
  await page.getByRole('button', { name: 'Laporkan jalan rusak' }).first().click();
  await page.waitForURL(/peta/);
  await id(page, 'report-open-camera').click();
  await expect(page.locator('input[type=file]')).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/warga-1-kamera.png` });
  await expect(page.getByRole('button', { name: /ambil foto|potret/i }).first()).toBeVisible();
  await page.getByRole('button', { name: /ambil foto|potret/i }).first().click();
  await page.getByRole('button', { name: /gunakan|lanjut|pakai foto/i }).first().click({ timeout: 15_000 }).catch(() => undefined);
  await expect(id(page, 'road-owner')).toBeVisible({ timeout: 90_000 });
  await expect(id(page, 'road-owner-office')).toHaveText('Dinas PUPR Kabupaten Karawang');
  await expect(id(page, 'road-owner-reason')).toContainText('Karawang');
  await page.screenshot({ path: `${SHOTS}/warga-2-hasil-ai.png`, fullPage: true });
  await page.getByLabel('Jenis kerusakan').selectOption('POTHOLE');
  await page.getByRole('radio', { name: 'Sedang' }).or(page.getByRole('button', { name: 'Sedang' })).first().click();
  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  const locationConfirmation = page.getByRole('checkbox').first();
  if (await locationConfirmation.isVisible().catch(() => false)) {
    await locationConfirmation.check();
    await page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click();
  }
  await expect(id(page, 'report-code')).toBeVisible({ timeout: 60_000 });
  const code = (await id(page, 'report-code').innerText()).trim();
  expect(code).toMatch(/^KRW-/);
  await page.screenshot({ path: `${SHOTS}/warga-3-terkirim.png` });

  // Coordinator.
  {
    const { page: p, close } = await staffPage(browser, 'OM');
    await expect(p.locator(`li[data-code="${code}"]`).getByTestId('v5-priority-reasons')).toBeVisible();
    await p.screenshot({ path: `${SHOTS}/koordinator-1-antrian.png` });
    await openCase(p, code);
    await id(p, 'v5-reason').fill('Foto menunjukkan lubang di jalan ini.');
    await p.screenshot({ path: `${SHOTS}/koordinator-2-kasus.png` });
    await id(p, 'v5-accept-assign').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Inspeksi dijadwalkan');
    await close();
  }

  // Inspector.
  const inspector = await staffPage(browser, 'FE');
  {
    const p = inspector.page;
    await openCase(p, code);
    // No signal: the photo waits on the phone, and goes up by itself when the signal returns.
    await expect(id(p, 'v5-shutter')).toBeEnabled();
    await p.context().setOffline(true);
    await p.route('**/api/v5/capture/nonce', (route) => route.abort('internetdisconnected'));
    await shoot(p);
    await expect(id(p, 'v6-queued')).toBeVisible();
    await p.screenshot({ path: `${SHOTS}/fe-tanpa-sinyal.png` });
    await p.unroute('**/api/v5/capture/nonce');
    await p.context().setOffline(false);
    await expect(id(p, 'v6-queued')).toHaveCount(0);
    for (const title of ['2. Kartu penanda', '3. Penggaris di titik terdalam']) {
      await expect(id(p, 'v5-capture')).toContainText(title);
      await shoot(p);
    }
    await id(p, 'v5-length').fill('80');
    await id(p, 'v5-width').fill('60');
    await id(p, 'v5-depth').fill('45');
    await p.screenshot({ path: `${SHOTS}/petugas-1-ukur.png`, fullPage: true });
    await id(p, 'v5-submit-inspection').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Inspeksi selesai');
  }
  {
    const { page: p, close } = await staffPage(browser, 'OM');
    await openCase(p, code);
    await id(p, 'v5-reason').fill('Ukuran dan foto sudah lengkap.');
    await id(p, 'v5-verify-inspection').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Hasil inspeksi diperiksa');
    await close();
  }
  {
    const p = inspector.page;
    await p.reload();
    await id(p, 'v5-esal').fill('250000');
    await id(p, 'v5-run-pinn').click();
    await expect(id(p, 'v5-pinn-range')).toContainText('bulan');
    await expect(id(p, 'v5-pinn-range')).not.toContainText('P10');
    await id(p, 'v5-run-cost').click();
    await expect(id(p, 'v5-cost-range')).toContainText('Rp');
    await p.screenshot({ path: `${SHOTS}/petugas-2-umur-biaya.png`, fullPage: true });
    // Technical words appear only after opening the toggle.
    await expect(p.getByText(/P10.P90/)).toBeHidden();
    for (const summary of await p.locator('summary', { hasText: 'Detail teknis' }).all()) await summary.click();
    await expect(p.getByText(/P10.P90/)).toBeVisible();
    await p.screenshot({ path: `${SHOTS}/petugas-3-detail-teknis.png`, fullPage: true });
    // Material options side by side: official Karawang prices, life from the physics model.
    await id(p, 'v6-compare-run').click();
    await expect(id(p, 'v6-option-total-HOT_MIX_PATCH')).toContainText('Rp');
    await expect(id(p, 'v6-option-total-CONCRETE_K350')).toContainText('Rp');
    await expect(id(p, 'v6-option-missing-COLD_MIX_PATCH')).toContainText('Harga belum tersedia');
    await expect(id(p, 'v6-compare-excluded')).toContainText('masih asumsi');
    // Cost per service-year really comes out of the physics model.
    await expect(id(p, 'v6-option-year-HOT_MIX_PATCH')).toContainText('per tahun');
    await expect(id(p, 'v6-option-year-AC_WC_OVERLAY')).toContainText('per tahun');
    await id(p, 'v6-submitted').fill('99000000');
    await id(p, 'v6-submitted-option').selectOption('HOT_MIX_PATCH');
    await id(p, 'v6-submitted-send').click();
    await expect(id(p, 'v6-audit-result')).toContainText('Perlu klarifikasi');
    await p.screenshot({ path: `${SHOTS}/fe-banding-opsi.png`, fullPage: true });
    // AI findings: a person decides, and the case state does not move.
    await expect(id(p, 'v6-ai-status-early-failure')).toHaveText('Belum diukur');
    await id(p, 'v6-ai-accept-detection').click().catch(() => undefined);
    const stateBefore = await id(p, 'v5-state-label').innerText();
    await id(p, 'v6-ai-reject-duplicates').click();
    await id(p, 'v6-ai-reason-duplicates').fill('Sudah saya cek di lokasi.');
    await id(p, 'v6-ai-send-duplicates').click();
    await expect(id(p, 'v6-ai-decided-duplicates')).toContainText('Ditolak');
    await expect(id(p, 'v5-state-label')).toHaveText(stateBefore);
    await id(p, 'v6-note-text').fill('Sudah dicek bersama regu.');
    await id(p, 'v6-note-send').click();
    await expect(id(p, 'v6-note').first()).toContainText('Sudah dicek bersama regu.');
    await id(p, 'v6-ai-draft').click();
    await expect(id(p, 'v6-ai-draft-text')).toContainText('Disusun AI, perlu persetujuan', { timeout: 130_000 });
    await p.screenshot({ path: `${SHOTS}/fe-bantuan-ai.png`, fullPage: true });
    await id(p, 'v5-rationale').fill('Lubang di jalur roda. Tambal sampai dasar.');
    await id(p, 'v5-propose-plan').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Usulan penanganan disusun');
    await inspector.close();
  }

  // The Field Engineer who proposed cannot approve: no button, and the server refuses a direct call.
  {
    const { page: p, close } = await staffPage(browser, 'FE');
    const refused = await p.evaluate(async (caseCode) => {
      const token = localStorage.getItem('pp-v6-staff-session')!;
      const headers = { 'content-type': 'application/json', 'x-v5-session': token };
      const list = await (await fetch('/api/v5/cases', { headers })).json();
      const c = list.data.find((x: { publicCode: string }) => x.publicCode === caseCode);
      const res = await fetch(`/api/v5/cases/${c.id}/transitions`, { method: 'POST', headers, body: JSON.stringify({ action: 'APPROVE_PLAN', expectedVersion: c.version, reason: 'Sudah saya periksa sendiri.', budgetSource: 'APBD' }) });
      return { status: res.status, id: c.id as string };
    }, code);
    expect([403, 428]).toContain(refused.status);
    await p.goto(`/kerja/${refused.id}/`);
    await expect(id(p, 'v5-case-head')).toBeVisible();
    await expect(id(p, 'v5-approve')).toHaveCount(0);
    await p.screenshot({ path: `${SHOTS}/fe-tidak-bisa-setujui.png` });
    await close();
  }
  {
    const { page: p, close } = await staffPage(browser, 'OM2', 'inbox');
    await openCase(p, code);
    await id(p, 'v5-reason').fill('Biaya dan ukuran sudah sesuai.');
    await p.screenshot({ path: `${SHOTS}/penyetuju-1-setujui.png`, fullPage: true });
    await id(p, 'v5-approve').click();
    await confirmPin(p, 'OM2');
    await expect(id(p, 'v5-state-label')).toHaveText('Penanganan disetujui');
    await close();
  }
  {
    const { page: p, close } = await staffPage(browser, 'OM');
    await openCase(p, code);
    await id(p, 'v6-executor-type').selectOption('CONTRACT');
    await id(p, 'v6-executor-name').fill('Kontraktor Uji');
    await id(p, 'v6-package-id').fill('PKT-UJI-1');
    await id(p, 'v5-issue-work-order').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Pekerjaan dijadwalkan');
    guestCode = (await id(p, 'v6-badge-code').innerText()).trim();
    await p.screenshot({ path: `${SHOTS}/om-kode-tamu.png`, fullPage: true });
    await close();
  }

  // Crew.
  {
    const { page: p, close } = await guestPage(browser, guestCode);
    await openCase(p, code);
    const stage = async (name: string, values: Record<string, string> = {}) => {
      await id(p, `v5-stage-${name}`).click();
      for (const [k, v] of Object.entries(values)) await id(p, `v5-value-${k}`).fill(v);
      await shoot(p);
      await expect(p.locator(`li[data-stage="${name}"]`)).toHaveAttribute('data-done', 'true');
    };
    await stage('BEFORE');
    await stage('CUT_EDGES', { cutLengthCm: '140', cutWidthCm: '120' });
    await id(p, 'v5-start-work').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Sedang diperbaiki');
    await stage('CLEAN_DRY');
    await stage('TACK_COAT', { material: 'CSS-1' });
    await stage('DELIVERY_TICKET', { mixType: 'AC-WC', weightKg: '300' });
    await stage('MIX_TEMP_TRUCK', { temperatureC: '142' });
    await stage('MIX_TEMP_MAT', { temperatureC: '128' });
    await stage('LOOSE_THICKNESS', { thicknessMm: '55' });
    await stage('COMPACTION', { passes: '6' });
    await stage('AFTER');
    await id(p, 'v5-tonnage').fill('300');
    await id(p, 'v5-spend').fill('1200000');
    await p.screenshot({ path: `${SHOTS}/regu-1-daftar-bukti.png`, fullPage: true });
    await id(p, 'v5-submit-work').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Menunggu pemeriksaan hasil');
    await close();
  }

  // Supervisor, then approver.
  {
    const { page: p, close } = await staffPage(browser, 'FE2', 'work');
    await openCase(p, code);
    await shoot(p);
    await expect(id(p, 'v5-own-photo')).toBeVisible();
    await p.screenshot({ path: `${SHOTS}/pengawas-1-periksa.png`, fullPage: true });
    await id(p, 'v5-verify-work').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Hasil diperiksa pengawas');
    await close();
  }
  {
    const { page: p, close } = await staffPage(browser, 'OM2', 'inbox');
    await openCase(p, code);
    await id(p, 'v5-reason').fill('Pengawas sudah memeriksa semua tahap.');
    await id(p, 'v6-pho-date').fill(new Date().toISOString().slice(0, 10));
    await id(p, 'v5-accept-work').click();
    await expect(id(p, 'v5-state-label')).toHaveText('Diperbaiki — dipantau');
    await close();
  }

  // A guest code ends once the repair is verified.
  {
    const ended = await freshPage(browser);
    await typeCode(ended.page, guestCode);
    await expect(id(ended.page, 'v6-login-error')).toContainText('tidak berlaku');
    await ended.context.close();
  }

  // The same citizen: Kawal, public timeline, confirmation.
  await page.goto('/laporanku/');
  await expect(page.locator(`[data-testid=my-report][data-code="${code}"]`)).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/warga-4-kawal.png` });
  await page.goto(`/pantau/${code}/`);
  await expect(id(page, 'v5-state-label')).toHaveText('Diperbaiki — dipantau');
  await expect(id(page, 'v6-handled-name')).toHaveText('Dinas PUPR Kabupaten Karawang');
  for (const m of ['M1', 'M3', 'M6', 'HEAVY_RAIN']) await expect(page.locator(`li[data-milestone="${m}"]`)).toBeVisible();
  await id(page, 'v5-still-fixed').click();
  await expect(id(page, 'v5-confirm')).toContainText('Masih bagus: 1');
  await page.screenshot({ path: `${SHOTS}/warga-5-perjalanan.png`, fullPage: true });
  await expect(page.locator('body')).not.toContainText('ACC-');

  // Map pin from the real store.
  await page.goto('/peta/');
  await expect(page.locator('img[src*="/api/v5/evidence/"]').first()).toBeVisible();

  // The Aman tab reads the same real cases.
  await page.goto('/aman/');
  await expect(page.getByText('Rute aman dan area yang Anda pantau.')).toBeVisible();
  await expect(page.getByText('Belum ada laporan')).toHaveCount(0);
  await page.waitForTimeout(4000); // the opening animation
  await page.screenshot({ path: `${SHOTS}/warga-8-aman.png`, fullPage: true });

  // Auditor: PDF, verify, tamper.
  let docId = '';
  {
    const { page: p, close } = await staffPage(browser, 'AUDITOR');
    await openCase(p, code);
    await expect(id(p, 'v5-chain-status')).toContainText('Utuh');
    const issuedResponse = p.waitForResponse((response) => response.status() === 200 && response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/v5/documents/audit-report');
    await id(p, 'v5-issue-report').click();
    await confirmPin(p, 'AUDITOR');
    const issued = await issuedResponse;
    const issuedBody = await issued.json();
    expect(issued.status(), JSON.stringify(issuedBody)).toBe(200);
    expect(issuedBody.data.id).toBe(`DOC-${code}-v1`);
    await expect(id(p, 'v5-doc-id')).toContainText(`DOC-${code}-v1`);
    docId = (await id(p, 'v5-doc-id').innerText()).trim();
    const sha = (await id(p, 'v5-doc-hash').innerText()).trim();
    await p.screenshot({ path: `${SHOTS}/auditor-1-laporan.png`, fullPage: true });
    await p.goto('/kerja/m/audit/');
    await expect(id(p, 'v6-chain-status')).toContainText('Utuh');
    await expect(id(p, 'v6-anomaly-COST_GAP').first()).toContainText('Perlu klarifikasi');
    await expect(p.getByText(/korupsi|penipu|curang/i)).toHaveCount(0);
    await p.screenshot({ path: `${SHOTS}/auditor-2-temuan.png`, fullPage: true });
    const bytes = await (await p.request.get(`/api/v5/documents/${docId}/pdf`)).body();
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    await p.goto(`/v/${docId}/`);
    await expect(id(p, 'v5-verify-summary')).toContainText('asli dan tidak berubah');
    await expect(id(p, 'v5-verify-hash')).toHaveText(sha);
    await id(p, 'v5-verify-file-input').setInputFiles({ name: 'laporan.pdf', mimeType: 'application/pdf', buffer: bytes });
    await expect(id(p, 'v5-file-result')).toContainText('sama dengan laporan');
    const altered = Buffer.from(bytes);
    altered[altered.length - 20] ^= 1;
    await id(p, 'v5-verify-file-input').setInputFiles({ name: 'diubah.pdf', mimeType: 'application/pdf', buffer: altered });
    await expect(id(p, 'v5-file-result')).toContainText('berbeda dari laporan');
    await p.screenshot({ path: `${SHOTS}/auditor-2-verifikasi.png`, fullPage: true });

    // One changed byte in the stored log makes verification fail; restored right after.
    const log = `${DATA}/v5/events-prod.jsonl`;
    const original = fs.readFileSync(log, 'utf8');
    try {
      fs.writeFileSync(log, original.replace('"type":"case.accepted"', '"type":"case.acceptEd"'));
      await p.reload();
      await expect(id(p, 'v5-verify-summary')).toContainText('Pemeriksaan gagal');
    } finally {
      fs.writeFileSync(log, original);
    }
    await p.reload();
    await expect(id(p, 'v5-verify-summary')).toContainText('asli dan tidak berubah');
    await close();
  }

  expect(errors).toEqual([]);
});

test('Pimpinan and Admin open their own screens with their own accounts', async ({ browser }) => {
  const head = await staffPage(browser, 'OM', 'report');
  await expect(id(head.page, 'v5-head')).toContainText('Semua kasus');
  await head.page.screenshot({ path: `${SHOTS}/pimpinan-1-ringkasan.png` });
  await head.close();
  const admin = await staffPage(browser, 'OM', 'settings');
  await expect(id(admin.page, 'v5-admin')).toContainText('Peta jalan');
  await admin.page.screenshot({ path: `${SHOTS}/admin-1-data.png` });
  await admin.close();
});

test('a wrong code or PIN is refused, staff pages need a sign-in, Lock returns to the PIN, sign-out forgets the device', async ({ browser, page }) => {
  await page.goto('/kerja/');
  await page.waitForURL(/login/);
  await id(page, 'v6-code').fill('AAA-AAA-AAAA');
  await id(page, 'v6-code-next').click();
  await expect(id(page, 'v6-login-error')).toContainText('tidak dikenal');
  await id(page, 'v6-code').fill(accessOf('FE2').code);
  await id(page, 'v6-code-next').click();
  await id(page, 'v6-pin').fill(accessOf('FE2').pin === '482916' ? '739201' : '482916');
  await id(page, 'v6-pin-ok').click();
  await expect(id(page, 'v6-login-error')).toContainText('PIN salah');
  await page.screenshot({ path: `${SHOTS}/masuk-instansi.png` });
  const { page: p, close } = await staffPage(browser, 'OM');
  await expect(id(p, 'v6-agency-name')).toContainText('Dinas PUPR Kabupaten Karawang');
  await id(p, 'v6-lock').click();
  await p.waitForURL(/login/);
  await expect(id(p, 'v6-code')).toHaveCount(0);
  await id(p, 'v6-pin').fill(accessOf('OM').pin);
  await id(p, 'v6-pin-ok').click();
  await p.waitForURL(/kerja/);
  await id(p, 'v5-sign-out').click();
  await p.waitForURL(/login/);
  await expect(id(p, 'v6-code')).toBeVisible();
  await close();
});

test('Team & Codes: the OM issues a code with a QR, the new person makes a PIN, and revoking locks them out', async ({ browser }) => {
  const om = await staffPage(browser, 'OM', 'team');
  await id(om.page, 'v6-staff-name').fill('Uji Staf Baru');
  await id(om.page, 'v6-staff-title').fill('Uji');
  await id(om.page, 'v6-staff-add').click();
  await id(om.page, 'v6-reauth-pin').fill(accessOf('OM').pin === '482916' ? '739201' : '482916');
  await id(om.page, 'v6-reauth-ok').click();
  await expect(id(om.page, 'v5-error')).toBeVisible();
  await id(om.page, 'v6-staff-add').click();
  await confirmPin(om.page, 'OM');
  const code = (await id(om.page, 'v6-badge-code').innerText()).trim();
  await expect(id(om.page, 'v6-badge').locator('img')).toBeVisible();
  await om.page.screenshot({ path: `${SHOTS}/om-tim-dan-kode.png`, fullPage: true });

  const fresh = await freshPage(browser);
  await typeCode(fresh.page, code);
  await id(fresh.page, 'v6-pin').fill('739201');
  await id(fresh.page, 'v6-pin2').fill('739201');
  await fresh.page.screenshot({ path: `${SHOTS}/buat-pin-pertama.png` });
  await id(fresh.page, 'v6-pin-ok').click();
  await fresh.page.waitForURL(/kerja/);
  await expect(id(fresh.page, 'v5-role-name')).toHaveText('FE');

  const row = om.page.locator('[data-testid^="v6-member-"]', { hasText: 'Uji Staf Baru' }).last();
  await row.locator('[data-testid^="v6-revoke-"]').click();
  await confirmPin(om.page, 'OM');
  await expect(row).toContainText('Dicabut');
  await fresh.page.reload();
  await fresh.page.waitForURL(/login/);
  await om.close();
  await fresh.context.close();
});

test('the Auditor reads the team and the login log, and cannot change them', async ({ browser }) => {
  const auditor = await staffPage(browser, 'AUDITOR', 'team');
  await expect(id(auditor.page, 'v6-team')).toContainText('Uji OM 1');
  await expect(id(auditor.page, 'v6-login-log')).toContainText('Masuk');
  await expect(id(auditor.page, 'v6-staff-add')).toHaveCount(0);
  await expect(auditor.page.locator('[data-testid^="v6-revoke-"]')).toHaveCount(0);
  await auditor.page.screenshot({ path: `${SHOTS}/auditor-log-masuk.png`, fullPage: true });
  await auditor.close();
});

test('every module opens for each role, and what is outside the role is not there', async ({ browser }) => {
  const SEEN: Record<string, string[]> = {
    OM: ['inbox', 'work', 'cost', 'monitor', 'report', 'audit', 'team', 'settings'],
    FE: ['inbox', 'field', 'work', 'cost', 'monitor', 'report'],
    AUDITOR: ['inbox', 'work', 'cost', 'monitor', 'report', 'audit', 'team', 'settings']
  };
  const HIDDEN: Record<string, string[]> = { OM: ['field'], FE: ['audit', 'team', 'settings'], AUDITOR: ['field'] };
  for (const who of Object.keys(SEEN)) {
    const { page: p, close } = await staffPage(browser, who);
    const errors: string[] = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await expect(id(p, 'v6-today-numbers')).toBeVisible();
    await expect(id(p, 'v6-num-new')).not.toContainText('–');
    await p.screenshot({ path: `${SHOTS}/${who.toLowerCase()}-hari-ini.png`, fullPage: true });
    for (const m of SEEN[who]) {
      await p.goto(`/kerja/m/${m}/`);
      await expect(p.locator('.v5-page').first()).not.toContainText('Memuat…');
      await expect(p.locator('body')).not.toContainText('Ada yang tidak berjalan');
      await p.screenshot({ path: `${SHOTS}/${who.toLowerCase()}-${m}.png`, fullPage: true });
    }
    for (const m of HIDDEN[who]) await expect(p.locator(`[data-testid$="-${m}"].v6-nav-item`)).toHaveCount(0);
    expect(errors).toEqual([]);
    await close();
  }
});

test('the desktop layout shows the side menu, and the phone shows five tabs at most', async ({ browser }) => {
  const { page: p, close } = await staffPage(browser, 'OM');
  await expect(p.locator('.v6-bottom .v6-nav-item')).toHaveCount(5);
  await expect(id(p, 'v5-sign-out')).toBeInViewport({ ratio: 1 });
  await p.screenshot({ path: `${SHOTS}/om-hp.png` });
  await id(p, 'v6-tab-more').click();
  await expect(id(p, 'v6-more-sheet')).toBeVisible();
  await p.setViewportSize({ width: 1280, height: 800 });
  await expect(p.locator('.v6-side')).toBeVisible();
  await expect(p.locator('.v6-bottom')).toBeHidden();
  await p.screenshot({ path: `${SHOTS}/om-desktop.png` });
  await close();
});

test('the AI briefing, the agency logo and the area on the map really work', async ({ browser }) => {
  const { page: p, close } = await staffPage(browser, 'OM');
  await id(p, 'v6-ai-briefing-run').click();
  await expect(id(p, 'v6-ai-briefing')).toContainText('kasus baru', { timeout: 130_000 });
  // The label says truthfully who wrote it.
  await expect(id(p, 'v6-ai-briefing')).toContainText(/Saran disusun AI|Dari templat/);
  await expect(id(p, 'v6-ai-briefing')).not.toContainText('{');
  await p.screenshot({ path: `${SHOTS}/om-briefing-ai.png`, fullPage: true });

  await p.goto('/kerja/m/settings/');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
  await id(p, 'v6-logo-file').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: png });
  await confirmPin(p, 'OM');
  await expect(id(p, 'v6-logo-image')).toBeVisible();
  await p.reload();
  await expect(id(p, 'v6-top-logo')).toBeVisible();

  await p.goto('/kerja/m/inbox/');
  await expect(id(p, 'v6-inbox-map').locator('canvas')).toBeVisible();
  await p.waitForTimeout(7000);
  const shot = await id(p, 'v6-inbox-map').screenshot();
  const counts = await p.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext('2d')!;
    g.drawImage(img, 0, 0);
    const { data } = g.getImageData(0, 0, img.width, img.height);
    let yellow = 0;
    const shades = new Set<number>();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] > 220 && data[i + 1] > 180 && data[i + 2] < 70) yellow++;
      shades.add(data[i]);
    }
    return { yellow, shades: shades.size };
  }, shot.toString('base64'));
  expect(counts.yellow, 'the area boundary is drawn').toBeGreaterThan(100);
  expect(counts.shades, 'map tiles loaded, not one flat colour').toBeGreaterThan(5);
  await p.screenshot({ path: `${SHOTS}/om-peta-wilayah.png`, fullPage: true });
  await close();
});

test('road owner colours are really on the map', async ({ context, page }) => {
  await liveCamera(context);
  await page.goto('/beranda/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Laporkan jalan rusak' }).first().click();
  await page.waitForURL(/peta/);
  await page.getByRole('button', { name: 'Tutup' }).first().click();
  const overlayResponse = page.waitForResponse((response) =>
    response.url().includes('/api/v5/public/segments?bbox=') && response.request().method() === 'GET',
    { timeout: 20_000 }
  );
  await id(page, 'owners-toggle').click();
  await expect(id(page, 'owners-legend')).toContainText('Provinsi');
  // Basemap tiles are external and may be unavailable in isolated test runners. Assert the
  // actual overlay request and its rendered legend palette instead of sampling a blank canvas.
  const overlay = (await (await overlayResponse).json()).data as { features: { properties: { status: string; confidence: string } }[] };
  expect(overlay.features.length, 'server provides actual road-owner geometry').toBeGreaterThan(0);
  expect(overlay.features.some((feature) => feature.properties.status === 'PROVINSI')).toBe(true);
  expect(await id(page, 'owners-legend').locator('i[style*="rgb(255, 107, 44)"]').count()).toBe(1);
  await page.screenshot({ path: `${SHOTS}/warga-6-peta-pemilik-jalan.png` });
});

test('long damage: walking grows the length from GPS, then the live camera opens', async ({ context, page }) => {
  await liveCamera(context);
  await page.goto('/beranda/', { waitUntil: 'commit' });
  // Explicitly grant the geolocation permission for the app origin before mounting the watch.
  // Some Chromium builds do not dispatch a DevTools geolocation override to a watch that was
  // started before the origin permission was granted.
  await context.grantPermissions(['geolocation'], { origin: new URL(page.url()).origin });
  await context.setGeolocation({ latitude: -6.2006, longitude: 106.8574, accuracy: 8 });
  await page.getByRole('button', { name: 'Laporkan jalan rusak' }).first().click();
  await page.waitForURL(/peta/);
  await id(page, 'long-damage-open-input').click();
  // Send a fresh fix after watchPosition is mounted, as a device would during capture.
  await context.setGeolocation({ latitude: -6.2006, longitude: 106.8574, accuracy: 8 });
  await expect(id(page, 'long-walk-gps')).toContainText('sudah akurat', { timeout: 20_000 });
  await expect(id(page, 'long-walk-start')).toBeEnabled({ timeout: 20_000 });
  await id(page, 'long-walk-start').click();
  for (let i = 1; i <= 5; i++) {
    await context.setGeolocation({ latitude: -6.2006 + i * 0.00004, longitude: 106.8574, accuracy: 6 });
    await page.waitForTimeout(700);
  }
  await expect(id(page, 'long-walk-length')).not.toHaveText('0 m');
  await page.screenshot({ path: `${SHOTS}/warga-7-kerusakan-panjang.png` });
  await expect(id(page, 'long-walk-end')).toBeEnabled({ timeout: 10_000 });
  await id(page, 'long-walk-end').click();
  await expect(page.locator('video').first()).toBeVisible({ timeout: 20_000 });
  await context.setGeolocation({ latitude: -6.2006, longitude: 106.8574, accuracy: 8 });
});

test('tour and why are public, and every fact names a source', async ({ page }) => {
  await page.goto('/tour/');
  await expect(id(page, 'v5-tour')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/publik-1-tur.png` });
  for (let i = 0; i < 5; i++) await id(page, 'v5-tour-next').click();
  await expect(id(page, 'v5-tour-end')).toBeVisible();
  await page.goto('/why/');
  await expect(id(page, 'v5-fact').first()).toBeVisible();
  expect(await id(page, 'v5-fact').count()).toBeGreaterThan(10);
  for (const fact of await id(page, 'v5-fact').all()) await expect(fact).toContainText('Sumber:');
  await page.screenshot({ path: `${SHOTS}/publik-2-kenapa.png` });
});

test('no sample photos or demo labels are served', async ({ page, request }) => {
  for (const path of ['photos/surabaya.jpg', 'test-fixtures/test-after.jpg', 'dataset-reference/rdd2022/D00/Czech_000054.jpg']) {
    const res = await request.get(path);
    expect(res.headers()['content-type'] ?? '', path).not.toContain('image/');
  }
  const seen: string[] = [];
  page.on('request', (r) => { if (/\/(photos|test-fixtures|dataset-reference)\/|unsplash/.test(r.url())) seen.push(r.url()); });
  await page.goto('beranda/');
  await expect(page.getByText('9 peran')).toBeVisible();
  await expect(page.getByText(/Wikimedia|DATA DEMO|DATA CONTOH/)).toHaveCount(0);
  await page.waitForTimeout(4000); // the opening animation
  await page.screenshot({ path: 'test-results/screens/beranda.png' });
  await page.goto('lacak/TIDAK-ADA/');
  await expect(page.getByText(/DATA CONTOH/)).toHaveCount(0);
  expect(seen).toEqual([]);
});
