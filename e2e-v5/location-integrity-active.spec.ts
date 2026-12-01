import fs from 'node:fs';
import { expect, test } from '@playwright/test';

const dataDir = process.env.V5_DATA_DIR ?? '.data/v5-live';
const screenshots = process.env.V5_SCREENSHOT_DIR ?? 'test-results/v5-screens';
const access = JSON.parse(fs.readFileSync(`${dataDir}/test-access.local.json`, 'utf8')) as { id: string; code: string; pin: string }[];

test('active PINN citizen report hides routine integrity details while reviewer evidence stays available', async ({ page, context, browser }) => {
  const errors: string[] = [];
  let caseId = '';
  let publicCode = '';
  let locationIntegrityStatus = '';
  let p1Status = '';
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    // An anonymous citizen has no session: GET /api/auth/me answers 401 by contract
    // (tests/integration/session-lifecycle.test.ts) and Chrome logs every 4xx as a console error.
    // Only that one expected response is ignored; any other console or page error still fails.
    const expectedAnonymousProbe = message.text().startsWith('Failed to load resource: the server responded with a status of 401')
      && new URL(message.location().url || 'about:blank').pathname === '/api/auth/me';
    if (!expectedAnonymousProbe) errors.push(`console: ${message.text()}`);
  });
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || new URL(response.url()).pathname !== '/api/v5/cases') return;
    try {
      const body = await response.json();
      caseId = body.data?.caseId ?? '';
      publicCode = body.data?.publicCode ?? '';
      locationIntegrityStatus = body.data?.locationIntegrity?.status ?? '';
      p1Status = body.data?.locationIntegrityP1?.status ?? '';
    } catch { /* The final assertions report a missing submission response. */ }
  });
  await context.addInitScript(() => {
    let scene = Math.floor(Math.random() * 1e6);
    navigator.mediaDevices.getUserMedia = async () => {
      scene += 1;
      const canvas = document.createElement('canvas');
      canvas.width = 800; canvas.height = 600;
      const ctx = canvas.getContext('2d')!;
      let seed = scene * 2654435761;
      const next = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
      for (let y = 0; y < 12; y++) for (let x = 0; x < 16; x++) {
        const shade = Math.floor(next() * 255);
        ctx.fillStyle = `rgb(${shade},${shade},${shade})`;
        ctx.fillRect(x * 50, y * 50, 50, 50);
      }
      const stream = canvas.captureStream(5);
      setInterval(() => { const pixel = ctx.getImageData(0, 0, 1, 1); ctx.putImageData(pixel, 0, 0); }, 200);
      return stream;
    };
    localStorage.setItem('pp-onboarded', '1');
    localStorage.setItem('pp-map-coach', '1');
  });

  await page.goto('/beranda/');
  // Wait for the real citizen landing page to hydrate before interacting; this is
  // especially important in the production-built E2E server where assets load async.
  const landingHeading = page.getByRole('heading', { name: /Lihat jalan rusak\?/ });
  try {
    await expect(landingHeading).toBeVisible({ timeout: 60_000 });
  } catch (error) {
    const diagnostics = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      bodyText: document.body.innerText.slice(0, 1200),
      rootHtml: document.getElementById('root')?.innerHTML.slice(0, 1600) ?? null
    }));
    throw new Error(`Citizen landing did not render. Browser errors: ${errors.join(' | ')}; page: ${JSON.stringify(diagnostics)}; cause: ${String(error)}`);
  }
  await page.getByRole('button', { name: /^Laporkan jalan rusak$/ }).first().click();
  await page.waitForURL(/peta/);
  await page.getByTestId('report-open-camera').click();
  await expect(page.getByRole('heading', { name: 'Lapor jalan rusak' })).toBeVisible();
  await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return !!video && video.readyState >= 2 && video.videoWidth > 0;
  }, undefined, { timeout: 20_000 });
  await page.getByRole('button', { name: 'Ambil Foto Kerusakan Jalan' }).click();
  await expect(page.getByRole('heading', { name: 'Konfirmasi Foto' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Lanjutkan' }).click();
  await expect(page.getByTestId('road-owner')).toBeVisible({ timeout: 90_000 });
  // A fallback visual value is shown when the AI has no class, but the citizen must confirm it.
  await page.getByLabel('Jenis kerusakan').selectOption('POTHOLE');
  await page.getByRole('radio', { name: 'Sedang' }).or(page.getByRole('button', { name: 'Sedang' })).first().click();
  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  const confirm = page.getByRole('checkbox').first();
  if (await confirm.isVisible().catch(() => false)) {
    await confirm.check();
    await page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click();
  }
  await expect(page.getByTestId('report-code')).toBeVisible({ timeout: 60_000 });
  expect(caseId).toMatch(/^CASE-/);
  expect(publicCode).toMatch(/^(KRW|JKT|IDN)-/);
  expect(['NORMAL_SIGNAL', 'MOCK_DETECTED', 'SUSPICIOUS', 'SIGNAL_UNAVAILABLE']).toContain(locationIntegrityStatus);
  // The citizen sees a short, neutral note on the server check (tests/unit/v5-capture.test.ts
  // "active citizen submission renders the server location-integrity assessment"). It must never
  // carry the shadow score, coordinates, provider signals or reason internals, never call an
  // unavailable signal "normal", and never read as a rejection.
  const citizenNote = page.getByTestId('server-location-integrity');
  await expect(citizenNote).toHaveCount(1);
  await expect(citizenNote).toHaveAttribute('data-status', locationIntegrityStatus);
  const noteText = await citizenNote.innerText();
  expect(noteText).not.toMatch(/skor|score|risk|-?\d+\.\d{3,}|vpn|bot|NATIVE_MOCK|SAMPLE_|ditolak/i);
  // Spoofing wording appears only when the server raised a spoofing indication; otherwise the
  // citizen sees the status notice and no warning.
  const spoofingRaised = locationIntegrityStatus === 'MOCK_DETECTED' || p1Status === 'SUSPICIOUS' || p1Status === 'MOCK_DETECTED';
  if (spoofingRaised) {
    await expect(page.getByTestId('server-location-integrity-spoofing-note')).toHaveCount(1);
    expect(noteText).toContain('Hal ini bukan bukti lokasi fisik');
  } else {
    await expect(page.getByTestId('server-location-integrity-spoofing-note')).toHaveCount(0);
    expect(noteText).not.toMatch(/mock-location|Fake GPS|manipulasi/i);
  }
  if (locationIntegrityStatus === 'SIGNAL_UNAVAILABLE') expect(noteText).not.toContain('Tidak ada indikator mock-location');
  await expect(page.getByTestId('active-location-integrity-flow')).toHaveCount(0);
  if (locationIntegrityStatus === 'MOCK_DETECTED') {
    await expect(page.getByTestId('fake-gps-warning-dialog')).toBeVisible();
    await page.screenshot({ path: `${screenshots}/fg5-citizen-mock-warning.png`, fullPage: true });
    await page.getByRole('button', { name: 'Saya Mengerti' }).click();
  } else {
    await expect(page.getByTestId('fake-gps-warning-dialog')).toHaveCount(0);
  }
  await page.screenshot({ path: `${screenshots}/fg5-citizen-no-routine-integrity-panel.png`, fullPage: true });

  // The v5 browser config places the citizen in Jakarta, so use the matching Jakarta workspace.
  const staff = access.find((row) => row.id === 'sudin-bm-jaktim-om1');
  expect(staff, 'isolated test coordinator credentials exist').toBeTruthy();
  const reviewer = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await reviewer.goto('/login/');
  await reviewer.getByTestId('v6-code').fill(staff!.code);
  await reviewer.getByTestId('v6-code-next').click();
  await reviewer.getByTestId('v6-pin').fill(staff!.pin);
  await reviewer.getByTestId('v6-pin-ok').click();
  await reviewer.waitForURL(/kerja/);
  await reviewer.goto(`/kerja/${caseId}`);
  await expect(reviewer.getByTestId('v5-location-integrity-review')).toBeVisible();
  await expect(reviewer.getByTestId('v5-fraud-review-detail')).toContainText('Sinyal native tidak tersedia');
  await expect(reviewer.getByTestId('v5-location-integrity-review')).toContainText('Shadow risk signal');
  const technicalDetails = reviewer.getByTestId('location-integrity-technical-details');
  await technicalDetails.locator('summary').first().click(); // outer summary; "Raw audit events" is a nested <details>
  await expect(technicalDetails).toContainText('Evidence IDs');
  await technicalDetails.getByText('Raw audit events').click();
  await expect(technicalDetails).toContainText('Rantai audit valid');
  await reviewer.screenshot({ path: `${screenshots}/fg5-reviewer-integrity-evidence.png`, fullPage: true });
  await reviewer.setViewportSize({ width: 390, height: 844 });
  await expect(reviewer.getByTestId('v5-location-integrity-review')).toBeVisible();
  await expect(reviewer.getByTestId('location-integrity-reviewer-actions')).toBeVisible();
  const panelFitsMobile = await reviewer.getByTestId('v5-location-integrity-review').evaluate((element) => element.scrollWidth <= element.clientWidth + 1);
  expect(panelFitsMobile, 'review panel should not create a horizontal overflow at mobile width').toBe(true);
  await reviewer.screenshot({ path: `${screenshots}/fg5-reviewer-mobile-integrity.png`, fullPage: true });
  expect(errors, `no uncaught browser errors: ${errors.join('; ')}`).toEqual([]);
  await reviewer.close();
});
