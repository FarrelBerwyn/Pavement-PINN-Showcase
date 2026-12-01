/** P2/P3: server secrets never reach the browser bundle source; the browser only ships VITE_ public config. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const SERVER_SECRETS = /FINGERPRINT_API_KEY|FINGERPRINT_PSEUDONYM_KEYS_JSON|PLAY_INTEGRITY_SERVICE_ACCOUNT|private_key|SESSION_SECRET/;

function files(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(path.join(dir, e.name)) : /\.(ts|tsx)$/.test(e.name) ? [path.join(dir, e.name)] : []);
}

test('no frontend source references a server-side secret', () => {
  const offenders = files('src').filter((f) => SERVER_SECRETS.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('the browser Fingerprint adapter reads only VITE_ public settings and sends only the event id', () => {
  const source = fs.readFileSync('src/services/fingerprintProvider.ts', 'utf8');
  const envKeys = [...source.matchAll(/viteEnv\.([A-Z_]+)/g)].map((m) => m[1]);
  assert.ok(envKeys.length > 0);
  assert.ok(envKeys.every((k) => k.startsWith('VITE_FINGERPRINT_')), envKeys.join(','));
  const submit = fs.readFileSync('src/features/roles/submitReport.ts', 'utf8');
  assert.match(submit, /fingerprintEventId: fingerprintRequestId/);
  assert.doesNotMatch(submit, /vpn|bot|tamper|visitorId/i, 'no client-side provider verdicts are sent');
});

test('a built bundle, when present, contains no server secret name', () => {
  const assets = path.join('dist', 'assets');
  if (!fs.existsSync(assets)) return;
  for (const f of fs.readdirSync(assets).filter((n) => n.endsWith('.js'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(assets, f), 'utf8'), /FINGERPRINT_API_KEY|PLAY_INTEGRITY_SERVICE_ACCOUNT|FINGERPRINT_PSEUDONYM_KEYS_JSON/, f);
  }
});
