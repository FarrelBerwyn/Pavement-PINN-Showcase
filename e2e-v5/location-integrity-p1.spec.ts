/**
 * Phase 1 acceptance (anti-spoofing UI integration), real browser against the production bundle:
 *   citizen opens the report → GPS samples → backend P1 preflight → dynamic warning from the backend
 *   result → citizen confirms → submission binds the confirmation → reviewer opens the case and sees
 *   the same assessment, its binding, evidence and limitations → reviewer action is recorded.
 * The location "jump" below is a genuine simulated location feed (DevTools geolocation override),
 * not a stubbed API answer: every status shown comes from the running server.
 */
import fs from 'node:fs';
import { expect, test, type BrowserContext, type Page } from '@playwright/test';

const dataDir = process.env.V5_DATA_DIR ?? '.data/v5-live';
const screenshots = process.env.V5_SCREENSHOT_DIR ?? 'test-results/v5-screens';
const access = JSON.parse(fs.readFileSync(`${dataDir}/test-access.local.json`, 'utf8')) as { id: string; code: string; pin: string }[];
const REPORT_POINT = { latitude: -6.2006, longitude: 106.8574, accuracy: 8 };
/** ~1.1 km north of the report point: a jump of that size within seconds is implausible movement. */
const JUMP_FROM = { latitude: -6.19065, longitude: 106.8574, accuracy: 8 };

type Json = Record<string, any>;

async function prepareCitizen(context: BrowserContext) {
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
}

/** Records every preflight and submission body the server returned, in order. */
function recordApi(page: Page) {
  const preflights: Json[] = [];
  const submissions: Json[] = [];
  const preflightRequests: Json[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/v5/location-integrity/preflight') preflightRequests.push(request.postDataJSON());
  });
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST') return;
    const pathname = new URL(response.url()).pathname;
    if (pathname !== '/api/v5/location-integrity/preflight' && pathname !== '/api/v5/cases') return;
    try {
      const body = await response.json();
      (pathname === '/api/v5/cases' ? submissions : preflights).push(body);
    } catch { /* assertions below report a missing body */ }
  });
  return { preflights, submissions, preflightRequests };
}

async function openReportForm(page: Page) {
  await page.goto('/beranda/');
  await expect(page.getByRole('heading', { name: /Lihat jalan rusak\?/ })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: /^Laporkan jalan rusak$/ }).first().click();
  await page.waitForURL(/peta/);
  await page.getByTestId('report-open-camera').click();
  await expect(page.getByRole('heading', { name: 'Lapor jalan rusak' })).toBeVisible();
}

async function photographAndClassify(page: Page) {
  await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return !!video && video.readyState >= 2 && video.videoWidth > 0;
  }, undefined, { timeout: 20_000 });
  await page.getByRole('button', { name: 'Ambil Foto Kerusakan Jalan' }).click();
  await expect(page.getByRole('heading', { name: 'Konfirmasi Foto' })).toBeVisible({ timeout: 10_000 });
  await page.getByRole('button', { name: 'Lanjutkan' }).click();
  await expect(page.getByTestId('road-owner')).toBeVisible({ timeout: 90_000 });
  await page.getByLabel('Jenis kerusakan').selectOption('POTHOLE');
  await page.getByRole('radio', { name: 'Sedang' }).or(page.getByRole('button', { name: 'Sedang' })).first().click();
}

async function staffLogin(page: Page) {
  const staff = access.find((row) => row.id === 'sudin-bm-jaktim-om1');
  expect(staff, 'isolated test coordinator credentials exist').toBeTruthy();
  await page.goto('/login/');
  await page.getByTestId('v6-code').fill(staff!.code);
  await page.getByTestId('v6-code-next').click();
  await page.getByTestId('v6-pin').fill(staff!.pin);
  await page.getByTestId('v6-pin-ok').click();
  await page.waitForURL(/kerja/);
}

test('simulated location jump: backend SUSPICIOUS warning, bound confirmation, reviewer sees the same assessment', async ({ page, context, browser }) => {
  await prepareCitizen(context);
  const api = recordApi(page);

  // The simulated feed starts ~1.1 km away, then jumps to the damage location within seconds.
  await context.setGeolocation(JUMP_FROM);
  await openReportForm(page);
  await page.waitForTimeout(1_500);
  await context.setGeolocation(REPORT_POINT);
  await photographAndClassify(page);

  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  const panel = page.getByTestId('location-preflight');
  await expect(panel).toBeVisible();
  // The checkbox cannot be ticked before the backend answers.
  const result = page.getByTestId('location-preflight-result');
  await expect(result).toBeVisible({ timeout: 30_000 });
  // The response body is parsed asynchronously: wait for it instead of reading the list at once.
  await expect.poll(() => api.preflights.length, { message: 'the browser called the backend preflight' }).toBeGreaterThanOrEqual(1);
  const firstPreflight = api.preflights.at(-1)!.data.assessment;
  await expect(result).toHaveAttribute('data-status', firstPreflight.status);
  await expect(result).toHaveAttribute('data-assessment-id', firstPreflight.assessmentId);
  expect(firstPreflight.status, `backend flagged the jump: ${JSON.stringify(firstPreflight)}`).toBe('SUSPICIOUS');
  await expect(result).toContainText('Lokasi perlu Anda periksa kembali');
  // A raised indication brings the Fake GPS reminder into the confirmation dialog.
  await expect(page.getByTestId('location-confirm-spoofing-reminder')).toContainText('Jangan menggunakan Fake GPS');
  await expect(page.getByTestId('location-confirm-intro')).toHaveCount(0);
  await expect(page.getByTestId('location-preflight-result-topics')).toContainText('Pergerakan atau pola titik GPS tidak konsisten');
  await expect(result).not.toContainText(/SAMPLE_|score|skor|ditolak|palsu|curang/i);
  await page.screenshot({ path: `${screenshots}/p1-citizen-suspicious-warning.png`, fullPage: true });

  // Recheck: a new GPS fix and a new backend check; the old answer can no longer be confirmed.
  await page.getByRole('button', { name: 'Periksa kembali' }).click();
  // The one-shot request times out while the sample watch runs (Chromium), then the form falls back
  // to the watch's freshest fix; allow for the 10 s request timeout.
  await page.waitForTimeout(12_000);
  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  await expect(page.getByTestId('location-preflight-result')).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => api.preflightRequests.length).toBe(2);
  expect(api.preflightRequests[0].lat, 'first check used the first fix').toBeCloseTo(JUMP_FROM.latitude, 5);
  expect(api.preflightRequests[1].lat, 'recheck moved the report point to the current fix').toBeCloseTo(REPORT_POINT.latitude, 5);
  await expect.poll(() => api.preflights.length).toBe(2);
  const seen = api.preflights.at(-1)!.data.assessment;
  expect(seen.assessmentId).not.toBe(firstPreflight.assessmentId);
  expect(seen.assessmentVersion, 'recheck is a new linked version of the same capture session').toBe(firstPreflight.assessmentVersion + 1);
  await expect(page.getByTestId('location-preflight-result')).toHaveAttribute('data-assessment-id', seen.assessmentId);
  await expect(page.getByTestId('location-preflight-result')).toHaveAttribute('data-status', seen.status);

  await page.getByTestId('location-confirm-checkbox').check();
  const confirmButton = page.getByRole('button', { name: 'Konfirmasi dan kirim' });
  await confirmButton.scrollIntoViewIfNeeded();
  await expect(confirmButton).toBeInViewport();
  expect(await confirmButton.evaluate((el) => getComputedStyle(el).backgroundColor), 'the primary button is painted, not transparent').not.toMatch(/^(transparent|rgba\(0, 0, 0, 0\))$/);
  await page.screenshot({ path: `${screenshots}/p1-citizen-confirm-ready.png` });
  await confirmButton.click();
  await expect(page.getByTestId('report-code')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => api.submissions.length).toBe(1);
  const sent = api.submissions.at(-1)!.data;
  expect(sent.state).toBe('TRIAGE');
  const p1 = sent.locationIntegrityP1;
  expect(p1.stage).toBe('SUBMISSION');
  expect(p1.confirmedAssessmentId, 'the submission is bound to the assessment the citizen confirmed').toBe(seen.assessmentId);
  expect(p1.assessmentVersion).toBe(seen.assessmentVersion + 1);
  const shown = page.getByTestId('server-location-integrity-p1');
  await expect(shown).toHaveAttribute('data-status', p1.status);
  await expect(shown).toHaveAttribute('data-assessment-id', p1.assessmentId);
  await expect(page.getByTestId('server-location-integrity')).toContainText(sent.publicCode);
  await page.getByTestId('server-location-integrity').screenshot({ path: `${screenshots}/p1-citizen-submitted.png` });

  // Reviewer: same assessment id and status, the confirmation binding, evidence and limitations.
  const reviewer = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await staffLogin(reviewer);
  await reviewer.goto(`/kerja/${sent.caseId}`);
  const review = reviewer.getByTestId('p1-assessment-review');
  await expect(review).toBeVisible({ timeout: 30_000 });
  await expect(review).toHaveAttribute('data-assessment-id', p1.assessmentId);
  await expect(review).toHaveAttribute('data-status', p1.status);
  await expect(reviewer.getByTestId('location-integrity-header-status')).toHaveText(p1.status);
  await expect(reviewer.getByTestId('p1-confirmation')).toHaveAttribute('data-binding', 'BOUND');
  await expect(reviewer.getByTestId('p1-acknowledged-status')).toHaveText(seen.status);
  await expect(reviewer.getByTestId('p1-check-travel')).toHaveText('Indikator ditandai');
  await expect(reviewer.getByTestId('p1-reasons')).toContainText('SAMPLE_MOVEMENT_IMPLAUSIBLE');
  await expect(reviewer.getByTestId('p1-reasons')).toContainText('Batas:');
  await expect(reviewer.getByTestId('p1-confidence')).toContainText('%');
  await expect(reviewer.getByTestId('p1-provider-native')).toHaveText('DISABLED');
  await expect(reviewer.getByTestId('p1-missing-signals')).toContainText('ANDROID_NATIVE_MOCK_FLAG');
  await expect(reviewer.getByTestId('p1-history')).toContainText('Konfirmasi lokasi oleh warga');
  // P5 fusion and the native layers, exactly as recorded for a PWA report.
  await expect(reviewer.getByTestId('fusion-review')).toHaveAttribute('data-state', 'available');
  await expect(reviewer.getByTestId('fusion-coverage')).toContainText('lapis');
  await expect(reviewer.getByTestId('fusion-native')).toHaveText('UNSUPPORTED (PWA)');
  await expect(reviewer.getByTestId('fusion-play-integrity')).toHaveText('UNSUPPORTED (PWA)');
  await expect(reviewer.getByTestId('fusion-gnss')).toContainText('UNSUPPORTED');
  await expect(reviewer.getByTestId('fusion-evidence')).toContainText('SAMPLE_MOVEMENT_IMPLAUSIBLE');
  await reviewer.getByTestId('fusion-review').screenshot({ path: `${screenshots}/p5-reviewer-fusion.png` });
  await review.screenshot({ path: `${screenshots}/p1-reviewer-assessment.png` });

  // Reviewer decision: a reason is required, the action is an audit event, the assessment stays.
  await reviewer.getByTestId('p1-action').selectOption('FLAG_POSSIBLE_FALSE_POSITIVE');
  await expect(reviewer.getByTestId('p1-action-submit')).toBeDisabled();
  await reviewer.getByTestId('p1-note').fill('Pelapor berjalan dari halte terdekat; perlu dicek ulang di lapangan.');
  await reviewer.getByTestId('p1-action-submit').click();
  await expect(reviewer.getByTestId('p1-action-message')).toContainText('keputusan risiko kasus tidak diubah');
  await expect(reviewer.getByTestId('p1-history')).toContainText('Tandai kemungkinan false positive');
  await expect(review).toHaveAttribute('data-assessment-id', p1.assessmentId);
  await expect(review).toHaveAttribute('data-status', p1.status);
  await reviewer.getByTestId('p1-reviewer-actions').screenshot({ path: `${screenshots}/p1-reviewer-action-recorded.png` });
  await reviewer.getByTestId('p1-history').screenshot({ path: `${screenshots}/p1-reviewer-history.png` });
  await reviewer.close();
});

test('a steady location: the warning follows whatever the backend returns, and the reviewer matches it', async ({ page, context, browser }) => {
  await prepareCitizen(context);
  const api = recordApi(page);
  await context.setGeolocation(REPORT_POINT);
  await openReportForm(page);
  await photographAndClassify(page);
  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  const result = page.getByTestId('location-preflight-result');
  await expect(result).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => api.preflights.length).toBe(1);
  const seen = api.preflights.at(-1)!.data.assessment;
  await expect(result).toHaveAttribute('data-status', seen.status);
  // Steady fixes at this point: P1 raises only a 1-point road indicator (reviewer-only), so NORMAL.
  expect(seen.status).toBe('NORMAL');
  await expect(result).toContainText('Pemeriksaan lokasi selesai');
  await expect(result).toContainText('tidak menjamin lokasi 100% autentik');
  // Nothing detected: no Fake GPS reminder, only the neutral intro.
  await expect(page.getByTestId('location-confirm-spoofing-reminder')).toHaveCount(0);
  await expect(page.getByTestId('location-confirm-intro')).toBeVisible();
  await expect(page.getByRole('dialog')).not.toContainText(/Fake GPS|manipulasi lokasi|mock-location/i);
  await page.screenshot({ path: `${screenshots}/p1-citizen-steady-${seen.status.toLowerCase()}.png`, fullPage: true });
  await page.getByTestId('location-confirm-checkbox').check();
  await page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click();
  await expect(page.getByTestId('report-code')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => api.submissions.length).toBe(1);
  const sent = api.submissions.at(-1)!.data;
  expect(sent.locationIntegrityP1.confirmedAssessmentId).toBe(seen.assessmentId);
  await expect(page.getByTestId('server-location-integrity-p1')).toHaveAttribute('data-status', sent.locationIntegrityP1.status);

  const reviewer = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await staffLogin(reviewer);
  await reviewer.goto(`/kerja/${sent.caseId}`);
  await expect(reviewer.getByTestId('p1-assessment-review')).toHaveAttribute('data-status', sent.locationIntegrityP1.status);
  await expect(reviewer.getByTestId('p1-assessment-review')).toHaveAttribute('data-assessment-id', sent.locationIntegrityP1.assessmentId);
  await reviewer.close();
});

test('preflight failure never blocks the report: the citizen sees "check unavailable" and can still send', async ({ page, context }) => {
  await prepareCitizen(context);
  const api = recordApi(page);
  await context.setGeolocation(REPORT_POINT);
  await page.route('**/api/v5/location-integrity/preflight', (route) => route.abort('connectionfailed'));
  await openReportForm(page);
  await photographAndClassify(page);
  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  await expect(page.getByTestId('location-preflight-unavailable')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('location-preflight-result')).toHaveCount(0);
  await page.getByTestId('location-confirm-checkbox').check();
  await page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click();
  await expect(page.getByTestId('report-code')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => api.submissions.length).toBe(1);
  const sent = api.submissions.at(-1)!.data;
  expect(sent.state).toBe('TRIAGE');
  expect(sent.locationIntegrityP1.confirmedAssessmentId).toBeNull();
  await expect(page.getByTestId('server-location-integrity-p1')).toHaveAttribute('data-status', sent.locationIntegrityP1.status);
});

test('no GPS trail: SIGNAL_UNAVAILABLE after a retry, the citizen still sends, the reviewer acts and every action is audited', async ({ page, context, browser }) => {
  await prepareCitizen(context);
  // A browser whose position watch never delivers (no sample trail); one-shot fixes still work.
  await context.addInitScript(() => { navigator.geolocation.watchPosition = () => 0; });
  const api = recordApi(page);
  await context.setGeolocation(REPORT_POINT);
  let failFirst = true;
  await page.route('**/api/v5/location-integrity/preflight', (route) => {
    if (failFirst) { failFirst = false; return route.abort('connectionfailed'); }
    return route.continue();
  });
  await openReportForm(page);
  await photographAndClassify(page);
  await page.getByRole('button', { name: 'Kirim laporan' }).click();

  // 1) The check fails: no status is shown, a retry is offered.
  await expect(page.getByTestId('location-preflight-unavailable')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('location-preflight-result')).toHaveCount(0);
  await page.getByTestId('location-preflight-retry').click();
  // 2) The retry reaches the backend: no samples, so SIGNAL_UNAVAILABLE (never NORMAL, never SUSPICIOUS).
  const result = page.getByTestId('location-preflight-result');
  await expect(result).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => api.preflights.length).toBe(1);
  const seen = api.preflights[0].data.assessment;
  expect(seen.status).toBe('SIGNAL_UNAVAILABLE');
  await expect(result).toHaveAttribute('data-status', 'SIGNAL_UNAVAILABLE');
  await expect(result).toContainText('Pemeriksaan integritas lokasi terbatas');
  await expect(page.getByTestId('location-preflight-snapshot')).toContainText('0 titik GPS');
  await page.screenshot({ path: `${screenshots}/p6-citizen-signal-unavailable.png` });

  // 3) Policy: the citizen may continue after confirming.
  await page.getByTestId('location-confirm-checkbox').check();
  await page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click();
  await expect(page.getByTestId('report-code')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => api.submissions.length).toBe(1);
  const sent = api.submissions[0].data;
  expect(sent.state).toBe('TRIAGE');
  expect(sent.locationIntegrityP1.confirmedAssessmentId).toBe(seen.assessmentId);
  await expect(page.getByTestId('server-location-integrity-p1')).toHaveAttribute('data-status', sent.locationIntegrityP1.status);

  // 4) Reviewer: same assessment, then three actions, each a separate audit event.
  const reviewer = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await staffLogin(reviewer);
  await reviewer.goto(`/kerja/${sent.caseId}`);
  const review = reviewer.getByTestId('p1-assessment-review');
  await expect(review).toHaveAttribute('data-assessment-id', sent.locationIntegrityP1.assessmentId, { timeout: 30_000 });
  await expect(review).toHaveAttribute('data-status', sent.locationIntegrityP1.status);
  await expect(reviewer.getByTestId('p1-confirmation')).toHaveAttribute('data-binding', 'BOUND');
  await expect(reviewer.getByTestId('p1-acknowledged-status')).toHaveText('SIGNAL_UNAVAILABLE');
  const act = async (action: string, note: string) => {
    await reviewer.getByTestId('p1-action').selectOption(action);
    await reviewer.getByTestId('p1-note').fill(note);
    await reviewer.getByTestId('p1-action-submit').click();
    await expect(reviewer.getByTestId('p1-action-message')).toContainText('keputusan risiko kasus tidak diubah');
  };
  await reviewer.getByTestId('p1-action').selectOption('ADD_NOTE');
  await reviewer.getByTestId('p1-note').fill('');
  await expect(reviewer.getByTestId('p1-action-submit')).toBeDisabled();
  await act('REQUEST_MORE_EVIDENCE', 'Mohon foto tambahan dari sisi jalan.');
  await act('ADD_NOTE', 'GPS browser tidak mengirim jejak; perlu dicek di lapangan.');
  await act('ESCALATE', 'Diteruskan ke supervisor untuk pemeriksaan.');
  const history = reviewer.getByTestId('p1-history');
  for (const label of ['Minta bukti tambahan', 'Tambah catatan reviewer', 'Eskalasi laporan']) await expect(history).toContainText(label);
  // The audit chain holds exactly these three reviewer events; the assessment did not change.
  const details = reviewer.getByTestId('location-integrity-technical-details');
  await details.locator('summary').first().click();
  await details.getByText('Raw audit events').click();
  await expect.poll(async () => ((await details.innerText()).match(/location_integrity\.reviewer_action/g) ?? []).length).toBe(3);
  await expect(details).toContainText('Rantai audit valid');
  await expect(review).toHaveAttribute('data-assessment-id', sent.locationIntegrityP1.assessmentId);
  await expect(review).toHaveAttribute('data-status', sent.locationIntegrityP1.status);
  await reviewer.getByTestId('p1-history').screenshot({ path: `${screenshots}/p6-reviewer-actions-history.png` });

  // 5) The reviewer panel fits a phone screen.
  await reviewer.setViewportSize({ width: 390, height: 844 });
  for (const id of ['v5-location-integrity-review', 'p1-assessment-review', 'fusion-review']) {
    const fits = await reviewer.getByTestId(id).evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
    expect(fits, `${id} has no horizontal overflow at 390 px`).toBe(true);
  }
  await reviewer.close();
});

test('poor GPS accuracy: LOW_QUALITY from the backend, an info notice (not a warning), the report still files', async ({ page, context, browser }) => {
  await prepareCitizen(context);
  const api = recordApi(page);
  // Indoors or in a dense alley: the fix is real but only good to ~180 m.
  await context.setGeolocation({ ...REPORT_POINT, accuracy: 180 });
  await openReportForm(page);
  await photographAndClassify(page);
  await page.getByRole('button', { name: 'Kirim laporan' }).click();
  const result = page.getByTestId('location-preflight-result');
  await expect(result).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => api.preflights.length).toBeGreaterThanOrEqual(1);
  const seen = api.preflights.at(-1)!.data.assessment;
  expect(seen.status, 'poor accuracy is a quality limit, never SUSPICIOUS').toBe('LOW_QUALITY');
  await expect(result).toHaveAttribute('data-status', 'LOW_QUALITY');
  await expect(result).toHaveAttribute('role', 'status', { timeout: 5_000 });
  await expect(result).toContainText('Sinyal GPS kurang baik');
  await expect(result).not.toContainText(/SAMPLE_|GPS_QUALITY|skor|score|ditolak|curang|palsu/i);
  // Poor accuracy is not spoofing: no Fake GPS reminder.
  await expect(page.getByTestId('location-confirm-spoofing-reminder')).toHaveCount(0);
  await page.screenshot({ path: `${screenshots}/p6-citizen-low-quality.png` });

  await page.getByTestId('location-confirm-checkbox').check();
  await page.getByRole('button', { name: 'Konfirmasi dan kirim' }).click();
  await expect(page.getByTestId('report-code')).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => api.submissions.length).toBe(1);
  const sent = api.submissions[0].data;
  expect(sent.state).toBe('TRIAGE');
  await expect(page.getByTestId('server-location-integrity-p1')).toHaveAttribute('data-status', sent.locationIntegrityP1.status);

  const reviewer = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await staffLogin(reviewer);
  await reviewer.goto(`/kerja/${sent.caseId}`);
  const review = reviewer.getByTestId('p1-assessment-review');
  await expect(review).toHaveAttribute('data-assessment-id', sent.locationIntegrityP1.assessmentId, { timeout: 30_000 });
  await expect(review).toHaveAttribute('data-status', sent.locationIntegrityP1.status);
  // Quality is a confidence limit in fusion, never risk.
  await expect(reviewer.getByTestId('fusion-review')).toContainText('menurunkan confidence, tidak menaikkan risiko');
  await reviewer.close();
});
