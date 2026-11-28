/**
 * Verification that runs in the reader's own browser, so the "verified" result does not rest on
 * the server saying so: the Merkle inclusion proof is recomputed with WebCrypto, the checkpoint's
 * Ed25519 signature is checked against the published key, and the key fingerprint is shown for
 * comparison with the one printed in the PDF. Same hashing as server/v5/merkle.ts (RFC 6962).
 */
const enc = new TextEncoder();

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const buf = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { buf.set(p, at); at += p.length; }
  return new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
}

export const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const fromHex = (h: string) => new Uint8Array((h.match(/.{2}/g) ?? []).map((x) => parseInt(x, 16)));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const leafHash = (eventHashHex: string) => sha256(new Uint8Array([0]), enc.encode(eventHashHex));
const nodeHash = (l: Uint8Array, r: Uint8Array) => sha256(new Uint8Array([1]), l, r);

/** RFC 9162 §2.1.3.2 inclusion verification. */
export async function verifyInclusionInBrowser(eventHash: string, index: number, size: number, path: string[], root: string): Promise<boolean> {
  if (index < 0 || index >= size) return false;
  let fn = index;
  let sn = size - 1;
  let r = await leafHash(eventHash);
  for (const step of path) {
    const p = fromHex(step);
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = await nodeHash(p, r);
      if (fn % 2 === 0) while (fn % 2 === 0 && fn !== 0) { fn >>= 1; sn >>= 1; }
    } else {
      r = await nodeHash(r, p);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && toHex(r) === root;
}

function pemToDer(pem: string): Uint8Array {
  return fromB64(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
}

/** SHA-256 of the SubjectPublicKeyInfo DER, identical to the fingerprint printed in reports. */
export async function keyFingerprint(spkiPem: string): Promise<string> {
  return toHex(await sha256(pemToDer(spkiPem)));
}

/** Ed25519 signature check over UTF-8 text. Null when this browser has no Ed25519 in WebCrypto. */
export async function verifyEd25519(spkiPem: string, text: string, sigB64: string): Promise<boolean | null> {
  try {
    const key = await crypto.subtle.importKey('spki', pemToDer(spkiPem), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromB64(sigB64), enc.encode(text));
  } catch {
    return null;
  }
}
