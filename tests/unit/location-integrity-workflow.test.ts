import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  LocationIntegrityApiError,
  LocationIntegrityContractError,
  LocationIntegrityWorkflow,
  parseLocationIntegrityAssessment,
  performLocationRecheck,
  requestLocationAlternative,
  submitLocationExplanation,
  type LocationIntegrityApiAdapter,
  type LocationIntegrityAssessment,
  type VerificationActionResponse
} from '../../src/features/location-integrity/LocationIntegrityWorkflow';

function assessment(status: LocationIntegrityAssessment['status'] = 'MOCK_DETECTED', source: LocationIntegrityAssessment['source'] = 'ANDROID_NATIVE'): LocationIntegrityAssessment {
  return {
    schemaVersion: 'location-integrity/v2',
    assessmentId: 'assessment-1',
    assessmentVersion: 1,
    previousAssessmentId: null,
    status,
    source,
    capturedAt: '2026-11-25T10:00:00.000Z',
    assessedAt: '2026-11-25T10:00:01.000Z',
    reasonCodes: ['PLATFORM_MOCK_FLAG_REPORTED'],
    limitations: ['CLIENT_SIGNAL_NOT_AUTHENTICITY_PROOF']
  };
}

function actionResponse(overrides: Partial<VerificationActionResponse> = {}): VerificationActionResponse {
  return {
    recorded: true,
    responseId: 'response-1',
    assessmentId: 'assessment-1',
    action: 'PROVIDE_EXPLANATION',
    technicalEvidenceChanged: false,
    riskChanged: false,
    nextStep: 'HUMAN_REVIEW',
    message: 'Penjelasan dicatat.',
    ...overrides
  };
}

function api(overrides: Partial<LocationIntegrityApiAdapter> = {}): LocationIntegrityApiAdapter {
  return {
    assess: async () => assessment(),
    submitExplanation: async () => actionResponse(),
    requestAlternativeVerification: async () => actionResponse({ action: 'REQUEST_ALTERNATIVE_VERIFICATION', nextStep: 'ALTERNATIVE_VERIFICATION' }),
    ...overrides
  };
}

test('accepts the frozen lab-v2 statuses and returns an allowlisted view model without coordinates', () => {
  for (const status of ['NORMAL_SIGNAL', 'MOCK_DETECTED', 'SUSPICIOUS', 'SIGNAL_UNAVAILABLE'] as const) {
    const result = parseLocationIntegrityAssessment({ ...assessment(status), latitude: -6.2, longitude: 106.8, riskScore: 99 });
    assert.equal(result.status, status);
    assert.equal('latitude' in result, false);
    assert.equal('longitude' in result, false);
    assert.equal('riskScore' in result, false);
  }
});

test('rejects unknown statuses and browser-normal claims rather than rendering them as normal', () => {
  assert.throws(() => parseLocationIntegrityAssessment({ ...assessment(), status: 'FRAUD_CONFIRMED' }), LocationIntegrityContractError);
  assert.throws(() => parseLocationIntegrityAssessment(assessment('NORMAL_SIGNAL', 'PWA_BROWSER')), LocationIntegrityContractError);
  assert.throws(() => parseLocationIntegrityAssessment(assessment('NORMAL_SIGNAL', 'UNAVAILABLE')), LocationIntegrityContractError);
});

test('recheck is server-bound to the prior assessment and requires a linked newer version', async () => {
  const previous = assessment();
  let submitted: unknown;
  const next = { ...assessment('SIGNAL_UNAVAILABLE'), assessmentId: 'assessment-2', assessmentVersion: 2, previousAssessmentId: previous.assessmentId };
  const result = await performLocationRecheck(api({ assess: async (input) => { submitted = input; return next; } }), 'workflow-1', previous);
  assert.deepEqual(submitted, { workflowId: 'workflow-1', purpose: 'RECHECK', previousAssessmentId: 'assessment-1' });
  assert.equal(result.assessmentId, 'assessment-2');
  await assert.rejects(
    performLocationRecheck(api({ assess: async () => ({ ...next, previousAssessmentId: null }) }), 'workflow-1', previous),
    LocationIntegrityContractError
  );
});

test('explanation sends only user context and assessment binding; server must confirm evidence and risk are unchanged', async () => {
  let submitted: unknown;
  await submitLocationExplanation(api({ submitExplanation: async (input) => { submitted = input; return actionResponse(); } }), 'workflow-1', assessment(), ' Saya memakai aplikasi pengujian. ');
  assert.deepEqual(submitted, { workflowId: 'workflow-1', assessmentId: 'assessment-1', explanation: 'Saya memakai aplikasi pengujian.' });
  await assert.rejects(submitLocationExplanation(api(), 'workflow-1', assessment(), 'x'), LocationIntegrityContractError);
  await assert.rejects(
    submitLocationExplanation(api({ submitExplanation: async () => actionResponse({ riskChanged: true as false }) }), 'workflow-1', assessment(), 'Konteks pengguna'),
    LocationIntegrityContractError
  );
});

test('alternative verification requires an explicit server response and cannot mutate evidence or risk', async () => {
  const response = await requestLocationAlternative(api(), 'workflow-1', assessment('SIGNAL_UNAVAILABLE'));
  assert.equal(response.action, 'REQUEST_ALTERNATIVE_VERIFICATION');
  await assert.rejects(
    requestLocationAlternative(api({ requestAlternativeVerification: async () => actionResponse({ action: 'PROVIDE_EXPLANATION' }) }), 'workflow-1', assessment()),
    LocationIntegrityContractError
  );
});

test('renders neutral accessible content for each server status without an automatic rejection path', () => {
  const cases = [
    ['NORMAL_SIGNAL', 'Tidak ada mock flag yang dilaporkan', 'belum membuktikan lokasi fisik'],
    ['MOCK_DETECTED', 'Perangkat melaporkan indikator mock-location', 'belum membuktikan penyalahgunaan'],
    ['SUSPICIOUS', 'Kualitas atau kebaruan lokasi perlu diperiksa', 'bukan bukti Fake GPS dan bukan penilaian terhadap pelapor'],
    ['SIGNAL_UNAVAILABLE', 'Pemeriksaan lokasi tidak tersedia', 'tidak dianggap sebagai sinyal normal']
  ] as const;
  for (const [status, title, copy] of cases) {
    const html = renderToStaticMarkup(createElement(LocationIntegrityWorkflow, {
      workflowId: 'workflow-1', api: api(), initialAssessment: assessment(status), onContinue: () => undefined
    }));
    assert.match(html, new RegExp(title));
    assert.ok(html.includes(copy));
    assert.match(html, /aria-live="polite"/);
    assert.doesNotMatch(html, /Tolak pengajuan|fraud confirmed|GPS verified genuine/i);
  }
});

test('renders labelled explanation and available user actions only for a non-normal status', () => {
  const html = renderToStaticMarkup(createElement(LocationIntegrityWorkflow, {
    workflowId: 'workflow-1', api: api(), initialAssessment: assessment('MOCK_DETECTED'), onContinue: () => undefined
  }));
  assert.match(html, /aria-labelledby="location-integrity-title"/);
  assert.match(html, /Periksa ulang/);
  assert.match(html, /Berikan penjelasan/);
  assert.match(html, /Verifikasi alternatif/);
  assert.doesNotMatch(html, /value=".*latitude|value=".*longitude/i);
});

test('renders a normal result with continuation and without verification action controls', () => {
  const html = renderToStaticMarkup(createElement(LocationIntegrityWorkflow, {
    workflowId: 'workflow-1', api: api(), initialAssessment: assessment('NORMAL_SIGNAL'), onContinue: () => undefined
  }));
  assert.match(html, />Lanjutkan<\/button>/);
  assert.doesNotMatch(html, /Verifikasi alternatif|Berikan penjelasan/);
});

test('starts in an accessible loading state while the parent adapter resolves an assessment', () => {
  const html = renderToStaticMarkup(createElement(LocationIntegrityWorkflow, {
    workflowId: 'workflow-1', api: api(), onContinue: () => undefined
  }));
  assert.match(html, /role="status" aria-live="polite"/);
  assert.match(html, /Memeriksa sinyal lokasi/);
});

test('exposes typed session-expiry errors for the host application to route through sign-in', () => {
  const error = new LocationIntegrityApiError('SESSION_EXPIRED', 'expired');
  assert.equal(error.code, 'SESSION_EXPIRED');
});

test('location-integrity screens pass the banned-word check, negations included (CLAUDE.md neutral wording)', async () => {
  const fs = await import('node:fs');
  const { bannedWordsIn } = await import('../../src/domain/v5/wording');
  for (const file of ['LocationIntegrityWorkflow.tsx', 'ReviewerLocationIntegrity.tsx', 'ProfessionalLocationIntegrityPanel.tsx', 'FakeGpsWarningModal.tsx']) {
    const source = fs.readFileSync(`src/features/location-integrity/${file}`, 'utf8');
    // Only user-visible Indonesian/English copy in quotes and JSX text, not identifiers like fraudReview.
    const copy = [...source.matchAll(/'([^'\n]{12,})'|>([^<>{}\n]{12,})</g)].map((m) => m[1] ?? m[2]).filter((t) => / /.test(t));
    // bannedWordsIn matches whole words; inflected forms such as "kecurangan" are checked as substrings too.
    const hits = copy.flatMap((t) => [...bannedWordsIn(t), ...(t.match(/curang|fraud|korups|penipu|palsu/gi) ?? [])].map((w) => `${w}: ${t}`));
    assert.deepEqual(hits, [], file);
  }
});
