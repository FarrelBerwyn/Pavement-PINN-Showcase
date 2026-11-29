import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventChain, publicKeyFingerprint } from '../../server/v5/chain';

test('AUDIT_SIGNING_KEY_FILE (the Docker secret path) signs the log and nothing is written to the data dir', () => {
  const secrets = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-secret-'));
  const keyFile = path.join(secrets, 'audit_signing_key');
  // Same format as `openssl genpkey -algorithm ed25519` and the Node one-liner in docs/DEPLOY_ID.md.
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o400 });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-data-'));
  const previous = { file: process.env.AUDIT_SIGNING_KEY_FILE, pem: process.env.AUDIT_SIGNING_KEY_PEM };
  try {
    delete process.env.AUDIT_SIGNING_KEY_PEM;
    process.env.AUDIT_SIGNING_KEY_FILE = keyFile;
    const chain = new EventChain(dataDir);
    assert.equal(publicKeyFingerprint(chain.publicKey), publicKeyFingerprint(publicKey));
    assert.equal(fs.readdirSync(dataDir, { recursive: true }).some((f) => String(f).endsWith('signing-key.pem')), false, 'no key generated next to the log');
  } finally {
    if (previous.file === undefined) delete process.env.AUDIT_SIGNING_KEY_FILE; else process.env.AUDIT_SIGNING_KEY_FILE = previous.file;
    if (previous.pem !== undefined) process.env.AUDIT_SIGNING_KEY_PEM = previous.pem;
  }
});

test('the optional compose override mounts the key as a secret, and the key folder is never committed', () => {
  const override = fs.readFileSync('docker-compose.audit-key.yml', 'utf8');
  assert.match(override, /AUDIT_SIGNING_KEY_FILE: \/run\/secrets\/audit_signing_key\n/);
  assert.match(override, /secrets:\n\s+- audit_signing_key/);
  assert.match(override, /file: \$\{AUDIT_SIGNING_KEY_HOST_FILE:-\.\/secrets\/audit_signing_key\.pem\}/);
  const base = fs.readFileSync('docker-compose.yml', 'utf8');
  assert.doesNotMatch(base, /AUDIT_SIGNING_KEY_FILE|^secrets:/m, 'the default stack does not require the secret');
  const ignored = execFileSync('git', ['check-ignore', 'secrets/audit_signing_key.pem'], { encoding: 'utf8' }).trim();
  assert.equal(ignored, 'secrets/audit_signing_key.pem');
});
