/**
 * Transparency-log layer over the signed event chain: consistency proofs, checkpoint history
 * verification, strict event checks, key handling, OpenTimestamps receipts and the offline verifier.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { EventChain, publicKeyFingerprint, verifyChainText } from '../../server/v5/chain';
import { consistencyProof, merkleRoot, verifyConsistency } from '../../server/v5/merkle';
import { V5Store } from '../../server/v5/store';
import { anchorStatusLine, checkpointDigest, detachedOtsFile, parseDetachedOts, submitToCalendars } from '../../server/v5/anchoring';
import { signedTreeHead } from '../../server/v5/transparency';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'v5-transparency-'));
const draft = (i: number) => ({
  type: 'case.submitted',
  entity: { type: 'case', id: `CASE-${i}` },
  actor: { ref: 'system:test', role: 'SYSTEM', kind: 'SYSTEM' },
  server_received_at: '2026-11-01T03:00:00.000Z',
  payload: { n: i }
});

test('RFC 6962 consistency proofs verify for every prefix and reject a rewritten prefix', () => {
  for (let n = 1; n <= 33; n++) {
    const leaves = Array.from({ length: n }, (_, i) => `e${i}`);
    for (let m = 1; m <= n; m++) {
      const proof = m === n ? [] : consistencyProof(leaves, m);
      assert.equal(verifyConsistency(m, n, merkleRoot(leaves.slice(0, m)), merkleRoot(leaves), proof), true, `${m}/${n}`);
      if (m < n) {
        const forged = [...leaves];
        forged[0] = 'rewritten';
        assert.equal(verifyConsistency(m, n, merkleRoot(leaves.slice(0, m)), merkleRoot(forged), consistencyProof(forged, m)), false, `forged ${m}/${n}`);
      }
    }
  }
  assert.equal(verifyConsistency(3, 2, 'a', 'b', []), false, 'a shrinking log is never consistent');
});

test('strict verification: an event copied from another chain id or signed by an unknown key fails', () => {
  const chain = new EventChain(tmp());
  for (let i = 1; i <= 3; i++) chain.append('prod', draft(i));
  const text = chain.readText('prod');
  assert.equal(verifyChainText('prod', text, chain.verificationKeys()).ok, true);
  // Same bytes checked as another chain: refused as BAD_FORMAT, not silently accepted.
  const wrongChain = verifyChainText('staging' as never, text, chain.verificationKeys());
  assert.equal(wrongChain.firstFailure?.status, 'BAD_FORMAT');
  // A keyring that lacks the key id used in the log.
  const other = generateKeyPairSync('ed25519').publicKey;
  const unknown = verifyChainText('prod', text, new Map([['some-other-key', other]]));
  assert.equal(unknown.firstFailure?.status, 'UNKNOWN_KEY');
});

test('verification result is cached only for byte-identical files', () => {
  const dir = tmp();
  const chain = new EventChain(dir);
  for (let i = 1; i <= 5; i++) chain.append('prod', draft(i));
  assert.equal(chain.verify('prod').ok, true);
  const file = chain.fileFor('prod');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"n":3', '"n":4'));
  const after = chain.verify('prod');
  assert.equal(after.ok, false);
  assert.equal(after.firstFailure?.seq, 3);
});

test('signing key from AUDIT_SIGNING_KEY_PEM is used, nothing is written to the data dir, and the key id is configurable', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const dir = tmp();
  process.env.AUDIT_SIGNING_KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replace(/\n/g, '\\n');
  process.env.AUDIT_SIGNING_KEY_ID = 'srv-2026-11';
  try {
    const chain = new EventChain(dir);
    assert.equal(chain.keySource, 'ENV');
    assert.equal(fs.existsSync(path.join(dir, 'signing-key.pem')), false);
    const e = chain.append('prod', draft(1));
    assert.equal(e.sig.key_id, 'srv-2026-11');
    assert.equal(publicKeyFingerprint(chain.publicKey), publicKeyFingerprint(publicKey));
    assert.equal(chain.publicKeys()[0].fingerprintSha256, publicKeyFingerprint(publicKey));
    assert.equal(chain.verify('prod').ok, true);
  } finally {
    delete process.env.AUDIT_SIGNING_KEY_PEM;
    delete process.env.AUDIT_SIGNING_KEY_ID;
  }
});

test('checkpoint history: valid chain of checkpoints passes; editing, re-rooting or truncating the log fails', () => {
  const dir = tmp();
  const store = new V5Store(dir);
  for (let i = 1; i <= 4; i++) store.chain.append('prod', draft(i));
  store.addCheckpoint('prod', store.chain.eventHashes('prod'), '2026-11-01T04:00:00.000Z');
  for (let i = 5; i <= 9; i++) store.chain.append('prod', draft(i));
  store.addCheckpoint('prod', store.chain.eventHashes('prod'), '2026-11-01T05:00:00.000Z');
  const good = store.verifyCheckpoints('prod');
  assert.deepEqual(good, { ok: true, checked: 2, failures: [] });

  // Truncate the log below the newest checkpoint: its root is no longer in the log.
  const file = store.chain.fileFor('prod');
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  fs.writeFileSync(file, `${lines.slice(0, 6).join('\n')}\n`);
  const truncated = store.verifyCheckpoints('prod');
  assert.equal(truncated.ok, false);
  assert.ok(truncated.failures.some((f) => f.index === 1 && f.problem === 'ROOT_NOT_IN_LOG'));

  // A checkpoint whose text was edited after signing.
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  store.checkpoints()[0].root = '0'.repeat(64);
  const edited = store.verifyCheckpoints('prod');
  assert.ok(edited.failures.some((f) => f.index === 0 && f.problem === 'TEXT_MISMATCH'));
});

test('signed tree head covers the whole log and verifies with the published key', async () => {
  const store = new V5Store(tmp());
  for (let i = 1; i <= 6; i++) store.chain.append('prod', draft(i));
  const sth = signedTreeHead(store, 'prod', '2026-11-01T06:00:00.000Z');
  assert.equal(sth.size, 6);
  assert.equal(sth.root, merkleRoot(store.chain.eventHashes('prod')));
  const { verify } = await import('node:crypto');
  assert.equal(verify(null, Buffer.from(sth.signedText, 'utf8'), store.chain.publicKey, Buffer.from(sth.sig, 'base64')), true);
});

test('OpenTimestamps: detached .ots file has the standard header, digest and calendar reply; failures are recorded, not thrown', async () => {
  const digest = checkpointDigest('pavement-pinn checkpoint v1\nchain: prod');
  assert.equal(digest.length, 32);
  const reply = Buffer.from([0xf0, 0x10, ...Buffer.alloc(16, 7), 0x08, 0x00, 0x83, 0xdf, 0xe3, 0x0d, 0x2e, 0xf9, 0x0c, 0x8e]);
  const file = detachedOtsFile(digest, reply);
  assert.equal(file.subarray(0, 31).toString('latin1'), '\x00OpenTimestamps\x00\x00Proof\x00\xbf\x89\xe2\xe8\x84\xe8\x92\x94');
  const parsed = parseDetachedOts(file)!;
  assert.deepEqual(parsed.digest, digest);
  assert.deepEqual(parsed.timestamp, reply);

  const seen: string[] = [];
  const record = await submitToCalendars(digest, {
    calendars: ['https://a.example', 'https://b.example'],
    now: () => '2026-11-01T00:00:00.000Z',
    fetcher: async (url, init) => {
      seen.push(url);
      assert.equal(init.headers.Accept, 'application/vnd.opentimestamps.v1');
      assert.deepEqual(init.body, digest);
      if (url.startsWith('https://b.')) throw new Error('offline');
      return { ok: true, status: 200, arrayBuffer: async () => reply.buffer.slice(reply.byteOffset, reply.byteOffset + reply.length) as ArrayBuffer };
    }
  });
  assert.deepEqual(seen.sort(), ['https://a.example/digest', 'https://b.example/digest']);
  assert.equal(record.receipts.find((r) => r.calendar === 'https://a.example')?.status, 'PENDING');
  assert.equal(record.receipts.find((r) => r.calendar === 'https://b.example')?.status, 'FAILED');
  assert.match(anchorStatusLine(record), /menunggu konfirmasi blok Bitcoin/);
  assert.match(anchorStatusLine(null), /Belum dijangkarkan/);
});

test('offline verifier: an untouched export passes, a tampered export fails with a non-zero exit', () => {
  const dir = tmp();
  const store = new V5Store(dir);
  for (let i = 1; i <= 7; i++) store.chain.append('prod', draft(i));
  store.addCheckpoint('prod', store.chain.eventHashes('prod'), '2026-11-01T04:00:00.000Z');
  store.chain.append('prod', draft(8));
  const exportFile = path.join(dir, 'export.json');
  const bundle = {
    format: 'pavement-pinn-audit-export/1', exportedAt: '2026-11-01T05:00:00.000Z', chainId: 'prod',
    eventsJsonl: store.chain.readText('prod'), checkpoints: store.checkpoints(),
    keys: store.chain.publicKeys().map(({ keyId, spkiPem, fingerprintSha256 }) => ({ keyId, spkiPem, fingerprintSha256 })),
    treeHead: signedTreeHead(store, 'prod', '2026-11-01T05:00:00.000Z')
  };
  fs.writeFileSync(exportFile, JSON.stringify(bundle));
  const fp = publicKeyFingerprint(store.chain.publicKey);
  const run = (file: string, extra: string[] = []) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ['--import', 'tsx', 'scripts/audit/verify-audit-export.ts', file, ...extra], { encoding: 'utf8' }) };
    } catch (e) {
      const err = e as { status: number; stdout: string };
      return { code: err.status, out: err.stdout };
    }
  };
  const ok = run(exportFile, ['--expect-key', fp]);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /OK: the export is internally consistent and signed/);

  const tampered = path.join(dir, 'tampered.json');
  fs.writeFileSync(tampered, JSON.stringify({ ...bundle, eventsJsonl: bundle.eventsJsonl.replace('"n":2', '"n":9') }));
  const bad = run(tampered);
  assert.equal(bad.code, 1);
  assert.match(bad.out, /event log fails at seq 2/);
  // The checkpoint (events 1-7) and the tree head sign the stored hashes; they must not show a green
  // tick over content that no longer matches them.
  assert.match(bad.out, /✘ #1 .*event seq 2 no longer matches its hash/);
  assert.match(bad.out, /✘ tree head is signed over event hashes, but event seq 2/);
  assert.doesNotMatch(bad.out, /✔ #1/);

  // A change after the checkpoint leaves that checkpoint valid; only the tree head covers it.
  const late = path.join(dir, 'tampered-late.json');
  fs.writeFileSync(late, JSON.stringify({ ...bundle, eventsJsonl: bundle.eventsJsonl.replace('"n":8', '"n":5') }));
  const lateOut = run(late, ['--expect-key', fp]);
  assert.equal(lateOut.code, 1);
  assert.match(lateOut.out, /event log fails at seq 8/);
  assert.match(lateOut.out, /✔ #1 /, 'events 1-7 are untouched, so the checkpoint over them still holds');
  assert.match(lateOut.out, /✘ tree head .*seq 8/);

  // A line that is no longer JSON is reported, not a crash.
  const broken = path.join(dir, 'broken.json');
  const lines = bundle.eventsJsonl.split('\n');
  lines[3] = lines[3].slice(0, 20);
  fs.writeFileSync(broken, JSON.stringify({ ...bundle, eventsJsonl: lines.join('\n') }));
  const brokenOut = run(broken, ['--expect-key', fp]);
  assert.equal(brokenOut.code, 1);
  assert.match(brokenOut.out, /event log fails at seq 4/);
  assert.match(brokenOut.out, /FAILED/);

  const wrongKey = run(exportFile, ['--expect-key', createHash('sha256').update('someone else').digest('hex')]);
  assert.equal(wrongKey.code, 1);
});
