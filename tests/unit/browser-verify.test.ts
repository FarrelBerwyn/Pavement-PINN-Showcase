/** The verify page's in-browser checks agree with the server's Merkle and key code. */
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { inclusionProof, merkleRoot } from '../../server/v5/merkle';
import { publicKeyFingerprint } from '../../server/v5/chain';
import { keyFingerprint, verifyEd25519, verifyInclusionInBrowser } from '../../src/features/audit/browserVerify';

test('WebCrypto inclusion check matches RFC 6962 proofs from the server, and rejects a wrong leaf', async () => {
  for (const size of [1, 2, 5, 8, 13]) {
    const leaves = Array.from({ length: size }, (_, i) => `h${i}`);
    const root = merkleRoot(leaves);
    for (let i = 0; i < size; i++) {
      assert.equal(await verifyInclusionInBrowser(leaves[i], i, size, inclusionProof(leaves, i), root), true, `${size}/${i}`);
      assert.equal(await verifyInclusionInBrowser('other', i, size, inclusionProof(leaves, i), root), false);
    }
  }
});

test('WebCrypto Ed25519 check and key fingerprint agree with node:crypto', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const text = 'pavement-pinn checkpoint v1\nchain: prod';
  const sig = sign(null, Buffer.from(text, 'utf8'), privateKey).toString('base64');
  assert.equal(await verifyEd25519(pem, text, sig), true);
  assert.equal(await verifyEd25519(pem, `${text}x`, sig), false);
  assert.equal(await keyFingerprint(pem), publicKeyFingerprint(publicKey));
});
