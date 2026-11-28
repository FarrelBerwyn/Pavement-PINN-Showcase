/**
 * Public transparency endpoints for the audit log (07 §4): the same model Certificate Transparency
 * uses. Anyone can fetch a signed tree head, ask for an inclusion proof of an event and a consistency
 * proof between two log sizes, download the public keys, and check every stored checkpoint, without
 * trusting this server's own "verified" flag. Auditors can export the whole log for offline checks
 * with `npm run audit:verify`.
 *
 * Nothing here exposes personal data: events already hold only HMAC actor refs, ids, codes and
 * integers (07 §2.1), and the export is limited to auditor and admin roles anyway.
 */
import { sign } from 'node:crypto';
import type { Request, Response, Router } from 'express';
import { rateLimit } from '../middleware/rateLimit';
import type { V5Actor } from '../../src/domain/v5/model';
import type { ChainId } from './chain';
import { consistencyProof, inclusionProof, merkleRoot, treeHeadText } from './merkle';
import type { V5Store } from './store';
import { anchorStatusLine, checkpointDigest, otsEnabled, submitToCalendars } from './anchoring';

interface Deps {
  store: V5Store;
  actorOf: (req: Request) => V5Actor | null;
  can: (actor: V5Actor, roles: readonly string[]) => boolean;
  sendFail: (res: Response, status: number, code: string, message: string) => unknown;
}

const CHAINS: readonly ChainId[] = ['prod'];

export function signedTreeHead(store: V5Store, chainId: ChainId, time = new Date().toISOString()) {
  const hashes = store.chain.eventHashes(chainId);
  const root = merkleRoot(hashes);
  const text = treeHeadText({ chainId, size: hashes.length, root, time, keyId: store.chain.keyId });
  return { chainId, size: hashes.length, root, time, keyId: store.chain.keyId, signedText: text, sig: sign(null, Buffer.from(text, 'utf8'), store.chain.signingKey).toString('base64') };
}

/** Fire-and-forget anchoring of a new checkpoint. Failures are recorded, never thrown. */
export function anchorCheckpoint(store: V5Store, checkpoint: { checkpointHash: string; signedText: string }): void {
  if (!otsEnabled() || store.anchorFor(checkpoint.checkpointHash)) return;
  void submitToCalendars(checkpointDigest(checkpoint.signedText))
    .then((record) => store.saveAnchor(checkpoint.checkpointHash, record))
    .catch(() => undefined);
}

export function registerTransparencyRoutes(router: Router, deps: Deps): void {
  const { store, actorOf, can, sendFail } = deps;
  const publicLimit = rateLimit('v5-transparency', 120, 60_000);
  const exportLimit = rateLimit('v5-audit-export', 10, 60_000);
  const chainOf = (req: Request, res: Response): ChainId | null => {
    const id = req.params.chainId as ChainId;
    if (!CHAINS.includes(id)) { sendFail(res, 404, 'NOT_FOUND', 'Unknown chain.'); return null; }
    return id;
  };
  const intParam = (v: unknown): number | null => {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 ? n : null;
  };

  router.get('/api/v5/public/transparency/:chainId', publicLimit, (req, res) => {
    const chainId = chainOf(req, res);
    if (!chainId) return;
    const chain = store.verify(chainId);
    const checkpoints = store.verifyCheckpoints(chainId);
    const latest = store.checkpoints().filter((c) => c.chainId === chainId).at(-1) ?? null;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: {
      treeHead: signedTreeHead(store, chainId),
      keys: store.chain.publicKeys(),
      eventLog: { ok: chain.ok, checked: chain.checked, truncated: chain.truncated, firstFailure: chain.firstFailure },
      checkpoints: { ...checkpoints, latest: latest ? { checkpointHash: latest.checkpointHash, lastSeq: latest.lastSeq, root: latest.root, time: latest.time, anchor: anchorStatusLine(store.anchorFor(latest.checkpointHash)) } : null },
      hashing: 'RFC 6962: leaf = SHA-256(0x00 || event_hash as UTF-8), node = SHA-256(0x01 || left || right). Signatures: Ed25519 over the UTF-8 event_hash and over the signed text.',
      proves: 'Events and checkpoints are signed and append-only: an edit, reorder or removal of earlier events breaks a hash, signature, Merkle root or consistency proof.',
      doesNotProve: 'That what was reported in the field is true. A server holding its own key could also re-sign a forged history; external timestamp anchors and copies of earlier tree heads held by others are what rule that out.'
    } });
  });

  router.get('/api/v5/public/transparency/:chainId/inclusion', publicLimit, (req, res) => {
    const chainId = chainOf(req, res);
    if (!chainId) return;
    const hashes = store.chain.eventHashes(chainId);
    const seq = intParam(req.query.seq);
    const size = req.query.size === undefined ? hashes.length : intParam(req.query.size);
    if (seq === null || size === null || size > hashes.length || seq > size) return sendFail(res, 400, 'VALIDATION', 'Need 1 <= seq <= size <= log size.');
    const leaves = hashes.slice(0, size);
    res.json({ success: true, data: { seq, size, eventHash: leaves[seq - 1], leafIndex: seq - 1, root: merkleRoot(leaves), path: inclusionProof(leaves, seq - 1) } });
  });

  router.get('/api/v5/public/transparency/:chainId/consistency', publicLimit, (req, res) => {
    const chainId = chainOf(req, res);
    if (!chainId) return;
    const hashes = store.chain.eventHashes(chainId);
    const first = intParam(req.query.first);
    const second = req.query.second === undefined ? hashes.length : intParam(req.query.second);
    if (first === null || second === null || second > hashes.length || first > second) return sendFail(res, 400, 'VALIDATION', 'Need 1 <= first <= second <= log size.');
    const prefix = hashes.slice(0, second);
    res.json({ success: true, data: { first, second, firstRoot: merkleRoot(hashes.slice(0, first)), secondRoot: merkleRoot(prefix), path: first === second ? [] : consistencyProof(prefix, first) } });
  });

  router.get('/api/v5/public/transparency/:chainId/checkpoints', publicLimit, (req, res) => {
    const chainId = chainOf(req, res);
    if (!chainId) return;
    const list = store.checkpoints().filter((c) => c.chainId === chainId).map((c) => {
      const anchor = store.anchorFor(c.checkpointHash);
      return { ...c, anchor: { status: anchorStatusLine(anchor), receipts: (anchor?.receipts ?? []).map((r, i) => ({ calendar: r.calendar, status: r.status, submittedAt: r.submittedAt, otsUrl: r.otsBase64 ? `/api/v5/public/anchors/${c.checkpointHash}/${i}.ots` : null })) } };
    });
    res.json({ success: true, data: { checkpoints: list, verification: store.verifyCheckpoints(chainId) } });
  });

  router.get('/api/v5/public/anchors/:checkpointHash/:index.ots', publicLimit, (req, res) => {
    const anchor = /^[0-9a-f]{64}$/.test(req.params.checkpointHash) ? store.anchorFor(req.params.checkpointHash) : null;
    const receipt = anchor?.receipts[Number(req.params.index)];
    if (!receipt?.otsBase64) return sendFail(res, 404, 'NOT_FOUND', 'No timestamp proof for this checkpoint.');
    res.setHeader('Content-Disposition', `attachment; filename="checkpoint-${req.params.checkpointHash.slice(0, 16)}.txt.ots"`);
    res.type('application/octet-stream').send(Buffer.from(receipt.otsBase64, 'base64'));
  });

  /** Offline audit bundle: raw JSONL (byte-exact), checkpoints, public keys, tree head. */
  router.get('/api/v5/audit/export/:chainId', exportLimit, (req, res) => {
    const actor = actorOf(req);
    if (!actor) return sendFail(res, 401, 'UNAUTHENTICATED', 'Sign in first.');
    if (actor.kind !== 'PERSON' || !can(actor, ['AUDITOR', 'ADMIN'])) return sendFail(res, 403, 'FORBIDDEN', 'Auditors and Operations Managers only.');
    const chainId = chainOf(req, res);
    if (!chainId) return;
    res.setHeader('Content-Disposition', `attachment; filename="pavement-pinn-audit-${chainId}-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json({
      format: 'pavement-pinn-audit-export/1',
      exportedAt: new Date().toISOString(),
      chainId,
      eventsJsonl: store.chain.readText(chainId),
      checkpoints: store.checkpoints().filter((c) => c.chainId === chainId),
      keys: store.chain.publicKeys().map(({ keyId, spkiPem, fingerprintSha256 }) => ({ keyId, spkiPem, fingerprintSha256 })),
      treeHead: signedTreeHead(store, chainId)
    });
  });
}
