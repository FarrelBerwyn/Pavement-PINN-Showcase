/**
 * Checkpoints over the event log (07 §4): RFC 6962 Merkle tree with an audit path per event, and a
 * signed line-based checkpoint. Bitcoin anchoring with OpenTimestamps is not built, so the checkpoint
 * says so rather than implying a timestamp it lacks.
 */
import { createHash } from 'node:crypto';

const sha = (...parts: Buffer[]) => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
};

export const leafHash = (eventHashHex: string) => sha(Buffer.from([0x00]), Buffer.from(eventHashHex, 'utf8'));
const nodeHash = (l: Buffer, r: Buffer) => sha(Buffer.from([0x01]), l, r);

function splitPoint(n: number): number {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
}

function mth(leaves: Buffer[]): Buffer {
  if (leaves.length === 0) return sha();
  if (leaves.length === 1) return leaves[0];
  const k = splitPoint(leaves.length);
  return nodeHash(mth(leaves.slice(0, k)), mth(leaves.slice(k)));
}

export const merkleRoot = (eventHashes: string[]) => mth(eventHashes.map(leafHash)).toString('hex');

/** RFC 6962 §2.1.1 audit path, deepest sibling first. */
export function inclusionProof(eventHashes: string[], index: number): string[] {
  const walk = (leaves: Buffer[], m: number): Buffer[] => {
    if (leaves.length <= 1) return [];
    const k = splitPoint(leaves.length);
    return m < k ? [...walk(leaves.slice(0, k), m), mth(leaves.slice(k))] : [...walk(leaves.slice(k), m - k), mth(leaves.slice(0, k))];
  };
  return walk(eventHashes.map(leafHash), index).map((b) => b.toString('hex'));
}

export function verifyInclusion(eventHash: string, index: number, size: number, path: string[], root: string): boolean {
  let fn = index;
  let sn = size - 1;
  let hash = leafHash(eventHash);
  for (const step of path) {
    const sibling = Buffer.from(step, 'hex');
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      hash = nodeHash(sibling, hash);
      if (fn % 2 === 0) while (fn % 2 === 0 && fn !== 0) { fn >>= 1; sn >>= 1; }
    } else {
      hash = nodeHash(hash, sibling);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && hash.toString('hex') === root;
}

export function checkpointText(c: { chainId: string; period: string; firstSeq: number; lastSeq: number; root: string; prev: string; time: string }): string {
  return ['pavement-pinn checkpoint v1', `chain: ${c.chainId}`, `period: ${c.period}`, `range: ${c.firstSeq}-${c.lastSeq}`, `root: ${c.root}`, `prev: ${c.prev}`, `time: ${c.time}`].join('\n');
}

/**
 * RFC 6962 §2.1.2 consistency proof between the first `m` leaves and all `n` leaves. With it, anyone
 * holding an older checkpoint can check that the newer log only appended events: nothing earlier was
 * edited, reordered or removed. Same hashing (0x00 leaf / 0x01 node) as the inclusion proofs.
 */
export function consistencyProof(eventHashes: string[], m: number): string[] {
  const n = eventHashes.length;
  if (!Number.isInteger(m) || m < 1 || m > n) throw new Error(`consistency proof needs 1 <= m <= n (m=${m}, n=${n})`);
  const leaves = eventHashes.map(leafHash);
  const sub = (k: number, d: Buffer[], complete: boolean): Buffer[] => {
    if (k === d.length) return complete ? [] : [mth(d)];
    const split = splitPoint(d.length);
    return k <= split
      ? [...sub(k, d.slice(0, split), complete), mth(d.slice(split))]
      : [...sub(k - split, d.slice(split), false), mth(d.slice(0, split))];
  };
  return sub(m, leaves, true).map((b) => b.toString('hex'));
}

/** RFC 9162 §2.1.4.2 consistency verification. */
export function verifyConsistency(m: number, n: number, firstRoot: string, secondRoot: string, proof: string[]): boolean {
  if (!Number.isInteger(m) || !Number.isInteger(n) || m < 1 || m > n) return false;
  if (m === n) return proof.length === 0 && firstRoot === secondRoot;
  if (proof.length === 0) return false;
  const path = proof.map((p) => Buffer.from(p, 'hex'));
  if ((m & (m - 1)) === 0) path.unshift(Buffer.from(firstRoot, 'hex'));
  let fn = m - 1;
  let sn = n - 1;
  while (fn & 1) { fn >>= 1; sn >>= 1; }
  let fr = path[0];
  let sr = path[0];
  for (const c of path.slice(1)) {
    if (sn === 0) return false;
    if (fn & 1 || fn === sn) {
      fr = nodeHash(c, fr);
      sr = nodeHash(c, sr);
      if (!(fn & 1)) while (!(fn & 1) && fn !== 0) { fn >>= 1; sn >>= 1; }
    } else {
      sr = nodeHash(sr, c);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && fr.toString('hex') === firstRoot && sr.toString('hex') === secondRoot;
}

/** Signed tree head text: the whole log at one size, in the same line format as checkpoints. */
export function treeHeadText(h: { chainId: string; size: number; root: string; time: string; keyId: string }): string {
  return ['pavement-pinn tree-head v1', `chain: ${h.chainId}`, `size: ${h.size}`, `root: ${h.root}`, `key: ${h.keyId}`, `time: ${h.time}`].join('\n');
}
