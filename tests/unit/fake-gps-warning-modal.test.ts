import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { FakeGpsWarningModal, shouldShowFakeGpsWarning } from '../../src/features/location-integrity/FakeGpsWarningModal';
import type { CitizenLocationIntegritySummary } from '../../src/features/roles/submitReport';

function assessment(status: CitizenLocationIntegritySummary['status'], overrides: Partial<CitizenLocationIntegritySummary> = {}): CitizenLocationIntegritySummary {
  return { assessmentId: 'ASSESS-TEST', assessmentVersion: 1, status, quality: 'NOT_ASSESSED', freshness: 'NOT_ASSESSED', reasonCodes: [], ...overrides };
}

function markup(notice: { id: string; kind: 'MOCK_DETECTED' | 'SIGNAL_UNAVAILABLE'; assessmentVersion: number; reasonCodes: string[] } | null, allowUnavailableNotice = false): string {
  return renderToStaticMarkup(createElement(FakeGpsWarningModal, { notice, allowUnavailableNotice, onDismiss: () => undefined }));
}

test('warning requires a server MOCK_DETECTED assessment with a stable ID and version', () => {
  assert.equal(shouldShowFakeGpsWarning(assessment('MOCK_DETECTED')), false);
  assert.equal(shouldShowFakeGpsWarning(assessment('MOCK_DETECTED', { reasonCodes: ['PLATFORM_MOCK_FLAG_REPORTED'] })), true);
  assert.equal(shouldShowFakeGpsWarning(assessment('MOCK_DETECTED', { reasonCodes: ['UNRECOGNIZED_CLIENT_REASON'] })), false);
  assert.equal(shouldShowFakeGpsWarning(assessment('MOCK_DETECTED', { assessmentId: null })), false);
  assert.equal(shouldShowFakeGpsWarning(assessment('MOCK_DETECTED', { assessmentVersion: null })), false);
  assert.equal(shouldShowFakeGpsWarning(assessment('NORMAL_SIGNAL')), false);
  assert.equal(shouldShowFakeGpsWarning(assessment('SIGNAL_UNAVAILABLE')), false);
  assert.equal(shouldShowFakeGpsWarning(assessment('SUSPICIOUS')), false);
  assert.equal(shouldShowFakeGpsWarning(null), false);
});

test('Type A warning uses evidence-backed neutral review copy and hides assessment identifiers', () => {
  const html = markup({ id: 'internal-assessment-id', kind: 'MOCK_DETECTED', assessmentVersion: 3, reasonCodes: ['PLATFORM_MOCK_FLAG_REPORTED'] });
  assert.match(html, /Peringatan Integritas Lokasi/);
  assert.match(html, /Laporan memerlukan pemeriksaan lebih lanjut/);
  assert.match(html, /Flag mock-location dilaporkan oleh platform/);
  assert.match(html, /Laporan tidak otomatis ditolak/);
  assert.doesNotMatch(html, /internal-assessment-id|assessmentVersion|ASSESS-TEST/);
});

test('unavailable notice stays hidden unless explicitly enabled and never uses accusation styling or copy', () => {
  const notice = { id: 'assessment-unavailable', kind: 'SIGNAL_UNAVAILABLE' as const, assessmentVersion: 2, reasonCodes: [] };
  assert.equal(markup(notice), '');
  const html = markup(notice, true);
  assert.match(html, /Verifikasi Lokasi/);
  assert.match(html, /belum memberikan sinyal yang cukup/);
  assert.match(html, /tidak berarti GPS dimanipulasi/);
  assert.doesNotMatch(html, /Peringatan Integritas Lokasi|terdeteksi indikasi manipulasi/);
  assert.doesNotMatch(html, /(?:border|text|bg)-(?:rose|amber)-/);
});

test('unknown statuses and unavailable signals cannot render the Fake GPS accusation', () => {
  for (const status of ['NORMAL_SIGNAL', 'SIGNAL_UNAVAILABLE', 'SUSPICIOUS'] as const) {
    assert.equal(shouldShowFakeGpsWarning(assessment(status)), false);
  }
  assert.equal(markup(null), '');
});
