import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { ReviewerLocationIntegrity, type ReviewerLocationIntegrityProps } from '../../src/features/location-integrity/ReviewerLocationIntegrity';

function props(overrides: Partial<ReviewerLocationIntegrityProps> = {}): ReviewerLocationIntegrityProps {
  return {
    assessment: {
      caseId: 'LAB-DEMO-001',
      assessmentId: 'assessment-current',
      assessmentVersion: 2,
      evidenceId: 'evidence-current',
      status: 'MOCK_DETECTED',
      signals: {
        nativeMockFlag: 'DETECTED',
        legacyMockProvider: 'DETECTED',
        locationQuality: 'ACCEPTABLE',
        locationFreshness: 'FRESH',
        providerStatus: 'AVAILABLE',
        permissionStatus: 'GRANTED',
        consistencyStatus: 'UNKNOWN',
        runtimeIntegrity: 'NOT_ASSESSED',
        mockConfigurationStatus: 'UNKNOWN'
      },
      reasonCodes: ['PLATFORM_MOCK_FLAG_REPORTED'],
      capturedAt: '2026-11-25T08:00:00.000Z',
      receivedAt: '2026-11-25T08:00:03.000Z',
      detectorVersion: '1',
      apiLevel: 35,
      trust: 'UNVERIFIED_CLIENT_CLAIM',
      physicalLocationVerified: false,
      limitations: ['CLIENT_SIGNAL_UNTRUSTED', 'NOT_PHYSICAL_LOCATION_PROOF'],
      riskSummary: { score: 45, level: 'HIGH', reviewRouting: 'MANUAL_REVIEW' }
    },
    serverAuthorization: {
      authorized: true,
      reviewerRole: 'LOCATION_REVIEWER',
      allowedActions: ['REQUEST_MORE_EVIDENCE', 'REQUIRE_ALTERNATIVE_VERIFICATION']
    },
    userResponses: [
      { at: '2026-11-25T08:01:00.000Z', action: 'PROVIDE_EXPLANATION', explanation: 'Saya memakai emulator untuk pengujian.', trust: 'USER_PROVIDED_CONTEXT_NOT_DETECTOR_EVIDENCE' },
      { at: '2026-11-25T08:02:00.000Z', action: 'REQUEST_RECHECK' }
    ],
    priorAssessments: [{ assessmentId: 'assessment-previous', assessmentVersion: 1, status: 'SIGNAL_UNAVAILABLE' }],
    onAction: () => undefined,
    ...overrides
  };
}

function html(input = props()): string {
  return renderToStaticMarkup(createElement(ReviewerLocationIntegrity, input));
}

test('review panel presents assessment evidence, limits, user explanation and recheck history', () => {
  const markup = html();
  assert.match(markup, /assessment-current/);
  assert.match(markup, /versi 2/);
  assert.match(markup, /evidence-current/);
  assert.match(markup, /Perangkat melaporkan mock-location flag/);
  assert.match(markup, /Saya memakai emulator untuk pengujian/);
  assert.match(markup, /assessment-previous/);
  assert.match(markup, /Permintaan recheck dicatat/);
  assert.match(markup, /bukan penilaian terhadap pelapor/);
  assert.match(markup, /bukan bukti lokasi fisik/);
  assert.match(markup, /Bukan peluang kesalahan pelapor/);
  // Neutral wording (CLAUDE.md): even a negated accusation word is not shown.
  assert.doesNotMatch(markup, /fraud|curang|pasti/i);
});

test('review actions are restricted to the authorized server action list and are version-bound', () => {
  const markup = html();
  assert.match(markup, /Minta bukti tambahan/);
  assert.match(markup, /Minta verifikasi alternatif/);
  assert.doesNotMatch(markup, /Lanjutkan dengan review/);
  assert.doesNotMatch(markup, /Tolak warga|FRAUD_CONFIRMED|AUTO_REJECT/i);
});

test('unauthorized or missing server reviewer role exposes no action controls', () => {
  const unauthorized = html(props({
    serverAuthorization: { authorized: false, reviewerRole: 'LOCATION_REVIEWER', allowedActions: ['CLOSE'] }
  }));
  assert.match(unauthorized, /Akses reviewer belum dikonfirmasi oleh server/);
  assert.doesNotMatch(unauthorized, />Tutup pemeriksaan</);

  const missingRole = html(props({
    serverAuthorization: { authorized: true, reviewerRole: null, allowedActions: ['CLOSE'] }
  }));
  assert.match(missingRole, /Akses reviewer belum dikonfirmasi oleh server/);
  assert.doesNotMatch(missingRole, />Tutup pemeriksaan</);
});
