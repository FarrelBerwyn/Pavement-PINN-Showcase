import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { EVENT_STEP_ID, documentVerifyUrl } from '../../server/v5/documents';
import { bannedWordsIn } from '../../src/domain/v5/wording';

/** Every dotted case-level event type written anywhere in the v5 server or domain code. */
function caseEventTypes(): string[] {
  const prefixes = 'case|inspection|plan|work|work_order|cost|pinn|flag|response|follow_up|routing|location|location_integrity|evidence|escalation|correction|ai|access';
  const pattern = new RegExp(`'((?:${prefixes})\\.[a-z_]+)'`, 'g');
  const found = new Set<string>();
  for (const dir of ['server/v5', 'src/domain/v5']) {
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      for (const m of fs.readFileSync(path.join(dir, file), 'utf8').matchAll(pattern)) found.add(m[1]);
    }
  }
  // Agency-level access events never appear in a case chronology; data file names are not events.
  return [...found].filter((t) => !/\.(json|csv)$/.test(t) && (!t.startsWith('access.') || t === 'access.guest_code_issued')).sort();
}

test('the audit report chronology has an Indonesian label for every case event type (no raw codes)', () => {
  const types = caseEventTypes();
  assert.ok(types.length > 40, `found ${types.length} event types`);
  const missing = types.filter((t) => !EVENT_STEP_ID[t]);
  assert.deepEqual(missing, [], `label these event types in server/v5/documents.ts EVENT_STEP_ID: ${missing.join(', ')}`);
});

test('chronology labels are neutral and never read as a rejection or an accusation', () => {
  for (const [type, label] of Object.entries(EVENT_STEP_ID)) {
    assert.deepEqual(bannedWordsIn(label), [], `${type}: ${label}`);
    assert.doesNotMatch(label, /[a-z_]+\.[a-z_]+/, `${type} label must not contain a raw code`);
  }
  assert.match(EVENT_STEP_ID['location.shadow_assessed'], /tidak menolak laporan/);
});

test('the PDF verification link includes the deployment base path', () => {
  assert.equal(documentVerifyUrl('https://lapor.contoh.id', 'DOC-KRW-ABC123-v1', '/'), 'https://lapor.contoh.id/v/DOC-KRW-ABC123-v1');
  assert.equal(documentVerifyUrl('https://lapor.contoh.id/', 'DOC-KRW-ABC123-v1', '/PavementPinn/'), 'https://lapor.contoh.id/PavementPinn/v/DOC-KRW-ABC123-v1');
  const previous = process.env.VITE_BASE_PATH;
  try {
    delete process.env.VITE_BASE_PATH;
    assert.equal(documentVerifyUrl('http://127.0.0.1:3300', 'DOC-X-v1'), 'http://127.0.0.1:3300/PavementPinn/v/DOC-X-v1', 'default base, as the dev server serves it');
    process.env.VITE_BASE_PATH = '/';
    assert.equal(documentVerifyUrl('http://127.0.0.1:3100', 'DOC-X-v1'), 'http://127.0.0.1:3100/v/DOC-X-v1', 'Docker image builds with base /');
  } finally {
    if (previous === undefined) delete process.env.VITE_BASE_PATH;
    else process.env.VITE_BASE_PATH = previous;
  }
});

test('a size typed without a marker card is the inspector input, never labelled as an AI estimate', async () => {
  const { buildPlaceholders } = await import('../../server/v5/documents');
  const { caseAt } = await import('../helpers/v5Fixtures');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { createElement } = await import('react');
  const { Chip } = await import('../../src/features/roles/ui');
  const render = (areaStatus: 'MEASURED' | 'AI_ESTIMATE') => {
    const c = caseAt('INSPECTION_VERIFIED');
    c.inspection = { ...c.inspection!, areaStatus };
    return buildPlaceholders({ docId: 'DOC-X-v1', version: 1, supersedes: null, c, events: [], evidenceHashes: [], snapshot: { chainId: 'prod', firstSeq: 1, lastSeq: 1, root: '0'.repeat(64), period: 'p', time: '2026-11-01T03:00:00.000Z' }, verifyUrl: 'https://x/v/DOC-X-v1', authorityAddress: '-', authorityContact: '-' }, 'data:image/png;base64,').measurement_table;
  };
  const typed = render('AI_ESTIMATE');
  assert.match(typed, /Panjang kerusakan/);
  assert.equal((typed.match(/MASUKAN – tanpa kartu penanda/g) ?? []).length, 3, 'length, width and area');
  assert.doesNotMatch(typed, /PERKIRAAN AI/);
  const marked = render('MEASURED');
  assert.equal((marked.match(/TERUKUR/g) ?? []).length, 4, 'length, width, area and depth');
  assert.doesNotMatch(marked, /tanpa kartu penanda/);
  assert.match(renderToStaticMarkup(createElement(Chip, { kind: 'INPUT_NO_MARKER' })), /MASUKAN – tanpa kartu penanda/);
});
