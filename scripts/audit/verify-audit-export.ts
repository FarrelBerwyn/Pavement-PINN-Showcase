/**
 * Offline verifier for an audit export (GET /api/v5/audit/export/prod, auditor or admin role).
 *
 *   npm run audit:verify -- path/to/pavement-pinn-audit-prod-YYYY-MM-DD.json [--expect-key <sha256>]
 *
 * Checks, without contacting the server:
 *   1. every event: canonical hash, payload hash, chain link, sequence, unique id, Ed25519 signature;
 *   2. every checkpoint: signed text, hash, signature, prev link, root = Merkle root of its log prefix,
 *      and an RFC 6962 consistency proof from the previous checkpoint;
 *   3. the tree head: signature and root over the whole exported log.
 * Pass --expect-key with a fingerprint you obtained elsewhere (a printed report, a colleague) so a
 * forged export signed with a different key cannot pass. Exit code 0 only when everything holds.
 */
import fs from 'node:fs';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { publicKeyFingerprint, sha256Hex, verifyChainText, type ChainId } from '../../server/v5/chain';
import { checkpointText, consistencyProof, merkleRoot, treeHeadText, verifyConsistency } from '../../server/v5/merkle';

interface ExportFile {
  format: string;
  chainId: ChainId;
  eventsJsonl: string;
  checkpoints: { chainId: string; period: string; firstSeq: number; lastSeq: number; root: string; prev: string; time: string; signedText: string; checkpointHash: string; sig: string; keyId: string }[];
  keys: { keyId: string; spkiPem: string; fingerprintSha256: string }[];
  treeHead: { chainId: string; size: number; root: string; time: string; keyId: string; signedText: string; sig: string };
}

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const expectIdx = args.indexOf('--expect-key');
const expectKey = expectIdx >= 0 ? args[expectIdx + 1]?.toLowerCase() : null;
if (!file) {
  console.error('Usage: npm run audit:verify -- <export.json> [--expect-key <sha256 fingerprint>]');
  process.exit(2);
}

const data = JSON.parse(fs.readFileSync(file, 'utf8')) as ExportFile;
const problems: string[] = [];
const ok = (label: string) => console.log(`  ✔ ${label}`);
const bad = (label: string) => { problems.push(label); console.log(`  ✘ ${label}`); };

if (data.format !== 'pavement-pinn-audit-export/1') bad(`unknown export format ${data.format}`);

console.log('Keys');
const keys = new Map<string, KeyObject>();
for (const k of data.keys) {
  const key = createPublicKey(k.spkiPem);
  const fp = publicKeyFingerprint(key);
  if (fp !== k.fingerprintSha256) bad(`key ${k.keyId}: fingerprint does not match its PEM`);
  else ok(`key ${k.keyId} sha256:${fp}`);
  keys.set(k.keyId, key);
}
if (expectKey) {
  if ([...keys.values()].some((k) => publicKeyFingerprint(k) === expectKey)) ok('expected key fingerprint is present');
  else bad('expected key fingerprint is NOT in the export');
} else {
  console.log('  ! no --expect-key given: this proves internal consistency, not who signed it');
}

console.log('Events');
const report = verifyChainText(data.chainId, data.eventsJsonl, keys);
if (report.ok) ok(`${report.checked} events, head ${report.headHash}`);
else bad(`event log fails at seq ${report.firstFailure?.seq} (line ${report.firstFailure?.line}): ${report.firstFailure?.status}`);
// Checkpoints and the tree head sign the stored event hashes. When an event's content no longer
// matches its hash, say so on every signature that covers it instead of showing a green tick.
const failedSeq = report.ok ? null : report.firstFailure?.seq ?? 1;
// A line that is not JSON any more was already reported above; keep going so every section prints.
const hashes = data.eventsJsonl.split('\n').filter((l) => l.trim()).map((l) => { try { return String((JSON.parse(l) as { event_hash: string }).event_hash); } catch { return ''; } });

console.log('Checkpoints');
let prev: ExportFile['checkpoints'][number] | null = null;
for (const [i, c] of data.checkpoints.entries()) {
  const label = `#${i + 1} (${c.period}, events 1-${c.lastSeq})`;
  const text = checkpointText(c);
  const key = keys.get(c.keyId);
  const problemsBefore = problems.length;
  if (text !== c.signedText) bad(`${label}: signed text does not match its fields`);
  if (sha256Hex(c.signedText) !== c.checkpointHash) bad(`${label}: hash mismatch`);
  if (!key || !verify(null, Buffer.from(c.signedText, 'utf8'), key, Buffer.from(c.sig, 'base64'))) bad(`${label}: signature invalid or key unknown`);
  if (c.prev !== (prev?.checkpointHash ?? '0'.repeat(64))) bad(`${label}: previous-checkpoint link broken`);
  if (c.lastSeq > hashes.length || merkleRoot(hashes.slice(0, c.lastSeq)) !== c.root) bad(`${label}: root is not the root of the exported log prefix`);
  else if (prev && prev.lastSeq < c.lastSeq && !verifyConsistency(prev.lastSeq, c.lastSeq, prev.root, c.root, consistencyProof(hashes.slice(0, c.lastSeq), prev.lastSeq))) bad(`${label}: not a consistent extension of the previous checkpoint`);
  else if (failedSeq !== null && failedSeq <= c.lastSeq) bad(`${label}: signed over event hashes, but event seq ${failedSeq} no longer matches its hash, so this checkpoint does not cover the exported content`);
  if (problems.length === problemsBefore) ok(label);
  prev = c;
}
if (!data.checkpoints.length) console.log('  (no checkpoints yet: they are made when a report document is issued)');

console.log('Tree head');
const th = data.treeHead;
const thKey = keys.get(th.keyId);
const thText = treeHeadText(th);
if (thText !== th.signedText || !thKey || !verify(null, Buffer.from(th.signedText, 'utf8'), thKey, Buffer.from(th.sig, 'base64'))) bad('tree head signature invalid');
else if (th.size !== hashes.length || merkleRoot(hashes) !== th.root) bad('tree head does not match the exported log');
else if (failedSeq !== null) bad(`tree head is signed over event hashes, but event seq ${failedSeq} no longer matches its hash`);
else ok(`size ${th.size}, root ${th.root}`);

console.log(problems.length ? `\nFAILED: ${problems.length} problem(s).` : '\nOK: the export is internally consistent and signed.');
process.exit(problems.length ? 1 : 0);
