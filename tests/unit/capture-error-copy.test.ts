/** Photo-storage refusals (face-blurring service down) reach the citizen in Indonesian, without blame. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import { CAPTURE_ERROR_COPY, IMAGE_SERVICE_DOWN_CODES, captureErrorCopy } from '../../src/features/roles/captureErrors';
import { ErrorNote } from '../../src/features/roles/ui';
import { bannedWordsIn } from '../../src/domain/v5/wording';

const SERVER_MESSAGE = 'the privacy service is down, so faces cannot be blurred.';
// Same shape as V5ApiError (src/features/roles/api.ts needs Vite's import.meta.env, unavailable here).
const apiError = (message: string, code: string) => Object.assign(new Error(message), { code });

test('the server code maps to Indonesian text; older servers are recognised by their English message', () => {
  assert.equal(captureErrorCopy(apiError(SERVER_MESSAGE, 'PRIVACY_UNAVAILABLE')), CAPTURE_ERROR_COPY.PRIVACY_UNAVAILABLE);
  assert.equal(captureErrorCopy(apiError('x', 'PRIVACY_INVALID_RESPONSE')), CAPTURE_ERROR_COPY.PRIVACY_INVALID_RESPONSE);
  assert.equal(captureErrorCopy(new Error(SERVER_MESSAGE)), CAPTURE_ERROR_COPY.PRIVACY_UNAVAILABLE);
  assert.equal(captureErrorCopy(apiError('Coordinates are invalid.', 'VALIDATION')), null);
  assert.equal(captureErrorCopy(null), null);
  assert.equal(captureErrorCopy('privacy service is down'), null, 'only error objects');
});

test('the copy is Indonesian, says nothing is lost, and blames neither the photo nor the person', () => {
  for (const text of Object.values(CAPTURE_ERROR_COPY)) {
    assert.deepEqual(bannedWordsIn(text), [], text);
    assert.match(text, /tidak hilang/);
    assert.match(text, /coba kirim lagi/);
    assert.doesNotMatch(text, /privacy|service|blurred|fake|palsu|manipulasi|mencurigakan/i, text);
  }
});

test('ErrorNote (photo capture in the role workspaces) shows the Indonesian text, not the server message', () => {
  const html = renderToStaticMarkup(createElement(ErrorNote, { error: apiError(SERVER_MESSAGE, 'PRIVACY_UNAVAILABLE') }));
  assert.ok(html.includes(CAPTURE_ERROR_COPY.PRIVACY_UNAVAILABLE));
  assert.doesNotMatch(html, /privacy service/);
});

test('report form: the refusal is shown in Indonesian, and the AI-off note no longer promises the photo is stored', () => {
  const source = fs.readFileSync('src/features/community-reports/ReportRoadIssueCard.tsx', 'utf8');
  assert.match(source, /const photoRefusal = captureErrorCopy\(e\);/);
  assert.doesNotMatch(source, /Foto Anda tetap tersimpan/);
  assert.match(source, /Foto Anda tetap ada di formulir ini/);
  // The early warning appears only when the image service itself is unreachable.
  assert.match(source, /IMAGE_SERVICE_DOWN_CODES\.has\(cvError\.code\) && \(/);
  assert.ok(IMAGE_SERVICE_DOWN_CODES.has('INFERENCE_UNAVAILABLE'));
  assert.ok(!IMAGE_SERVICE_DOWN_CODES.has('ANALYSIS_FAILED'), 'a model failure on one photo says nothing about the blur service');
});
