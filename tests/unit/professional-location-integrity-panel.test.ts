import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { test } from 'node:test';
import { ProfessionalLocationIntegrityPanel, type ProfessionalLocationIntegrityPanelProps } from '../../src/features/location-integrity/ProfessionalLocationIntegrityPanel';
import type { V5Case } from '../../src/domain/v5/model';

function props(overrides: Partial<ProfessionalLocationIntegrityPanelProps> = {}): ProfessionalLocationIntegrityPanelProps {
  return {
    caseData: { id: 'CASE-INTERNAL-1', publicCode: 'JKT-TEST1', createdAt: '2026-11-28T08:00:00.000Z', evidence: [] } as unknown as V5Case,
    role: 'COORDINATOR', integrity: null, risk: null, fingerprint: null, samples: null,
    evidence: [], workflow: [], events: [], eventChainValid: true,
    assessments: [], reviewHistory: [], action: '', setAction: () => undefined,
    note: '', setNote: () => undefined, actionBusy: false, actionMessage: '', onSubmitAction: () => undefined,
    ...overrides
  };
}

function markup(input = props()): string {
  return renderToStaticMarkup(createElement(ProfessionalLocationIntegrityPanel, input));
}

test('review panel groups case, signal summary, evidence, investigation history and collapsed technical details', () => {
  const html = markup();
  for (const section of ['location-integrity-case-header', 'Ringkasan integritas lokasi', 'Indikator bukti', 'Riwayat investigasi', 'Detail teknis dan audit']) {
    assert.ok(html.includes(section), `expected ${section}`);
  }
  assert.match(html, /SHADOW · REVIEW ONLY/);
  assert.match(html, /Assessment tidak tersedia; ketiadaan data bukan hasil bersih/);
  assert.match(html, /Sinyal native tidak tersedia/);
  assert.doesNotMatch(html, /Fake GPS terdeteksi|Lokasi terverifikasi asli/);
  assert.doesNotMatch(html, /<details[^>]* open/);
});

test('technical identifiers stay inside the collapsed technical disclosure', () => {
  const html = markup();
  const details = html.slice(html.indexOf('data-testid="location-integrity-technical-details"'));
  assert.match(details, /CASE-INTERNAL-1/);
  assert.doesNotMatch(html.slice(0, html.indexOf('data-testid="location-integrity-technical-details"')), /CASE-INTERNAL-1/);
});
