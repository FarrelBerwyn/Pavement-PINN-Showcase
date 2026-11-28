/**
 * Hash-chained, signed event log (07_AUDIT_INTEGRITY.md §2-§3). Append-only JSONL.
 * Personal data never enters the log: actor refs are
 * HMACs, payloads hold ids, codes, integers and moderated text.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type ChainId = 'prod';

export const GENESIS_HASH = '0'.repeat(64);
const EVENT_DOMAIN = 'PPINN-EVT-v1\n';
export const KEY_ID = 'srv-2026-01';

/**
 * RFC 8785 JSON Canonicalization: keys sorted by UTF-16 code units (the default sort), no
 * whitespace, ECMAScript number and string serialisation (JSON.stringify). Non-finite numbers
 * and undefined values have no canonical form and are refused.
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Non-finite numbers cannot be canonicalized');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const parts = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`);
    return `{${parts.join(',')}}`;
  }
  throw new Error(`Cannot canonicalize ${typeof value}`);
}

export const sha256Hex = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** Throws on any non-integer number: money, measures and scores are integers in the log (07 §2.1). */
export function assertIntegerPayload(value: unknown, where = 'payload'): void {
  if (typeof value === 'number' && !Number.isInteger(value)) throw new Error(`${where} holds a non-integer number: ${value}`);
  if (Array.isArray(value)) value.forEach((v, i) => assertIntegerPayload(v, `${where}[${i}]`));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) assertIntegerPayload(v, `${where}.${k}`);
}

export interface ChainEvent {
  v: 1;
  chain_id: ChainId;
  seq: number;
  event_id: string;
  type: string;
  entity: { type: string; id: string };
  actor: { ref: string; role: string; kind: string; overlap_basis: string | null };
  server_received_at: string;
  payload: Record<string, unknown>;
  payload_sha256: string;
  refs: { evidence_sha256: string[]; corrects_event_hash: string | null; prev_state: string | null; next_state: string | null };
  prev_hash: string;
  event_hash: string;
  sig: { alg: 'Ed25519'; key_id: string; value: string };
}

export type EventDraft = Pick<ChainEvent, 'type' | 'entity' | 'server_received_at' | 'payload'> & {
  actor: { ref: string; role: string; kind: string; overlap_basis?: string | null };
  refs?: Partial<ChainEvent['refs']>;
  idempotency?: { operationId: string; transitionId: string };
};

export function hashEventBody(event: Omit<ChainEvent, 'event_hash' | 'sig'> & Partial<Pick<ChainEvent, 'event_hash' | 'sig'>>): string {
  const { event_hash: _hash, sig: _sig, ...body } = event;
  return sha256Hex(EVENT_DOMAIN + canonicalize(body));
}

export type EventStatus = 'OK' | 'HASH_MISMATCH' | 'LINK_BROKEN' | 'BAD_SIGNATURE' | 'SEQ_GAP' | 'UNREADABLE' | 'BAD_FORMAT' | 'UNKNOWN_KEY' | 'DUPLICATE_EVENT_ID';

/** Verification keys by key id. A plain KeyObject is treated as the key for every key id (legacy). */
export type VerificationKeys = KeyObject | ReadonlyMap<string, KeyObject>;

export interface VerifyReport {
  ok: boolean;
  chainId: ChainId;
  checked: number;
  headHash: string;
  firstFailure: { seq: number; status: EventStatus; line: number } | null;
}

/** Verifies raw JSONL so a byte edited anywhere in a stored line is seen (07 §3.3, IN-1, IN-2). */
export function verifyChainText(chainId: ChainId, text: string, keys: VerificationKeys): VerifyReport {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  let prevHash = GENESIS_HASH;
  let expectedSeq = 1;
  const seenIds = new Set<string>();
  const keyFor = (keyId: unknown): KeyObject | null => {
    if (!(keys instanceof Map)) return keys as KeyObject;
    return typeof keyId === 'string' ? (keys as ReadonlyMap<string, KeyObject>).get(keyId) ?? null : null;
  };
  const failure = (seq: number, status: EventStatus, line: number): VerifyReport => ({ ok: false, chainId, checked: line - 1, headHash: prevHash, firstFailure: { seq, status, line } });
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    let e: ChainEvent;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      return failure(expectedSeq, 'UNREADABLE', lineNo);
    }
    if (!e || typeof e !== 'object' || typeof e.event_hash !== 'string' || !e.sig || typeof e.sig.value !== 'string' || typeof e.payload !== 'object' || e.payload === null) return failure(expectedSeq, 'UNREADABLE', lineNo);
    // A hash mismatch at this seq comes first: an edit must be pinned to the edited event.
    let recomputed: string;
    let payloadHash: string;
    try {
      recomputed = hashEventBody(e);
      payloadHash = sha256Hex(canonicalize(e.payload));
    } catch {
      return failure(e.seq ?? expectedSeq, 'UNREADABLE', lineNo);
    }
    if (recomputed !== e.event_hash || payloadHash !== e.payload_sha256) return failure(e.seq, 'HASH_MISMATCH', lineNo);
    // Hash-covered fields that must hold fixed values: an event copied from another chain or
    // written by a different format version is refused even when its own hash is consistent.
    if (e.v !== 1 || e.chain_id !== chainId || e.sig.alg !== 'Ed25519') return failure(e.seq, 'BAD_FORMAT', lineNo);
    if (e.prev_hash !== prevHash) return failure(e.seq, 'LINK_BROKEN', lineNo);
    if (e.seq !== expectedSeq) return failure(e.seq, 'SEQ_GAP', lineNo);
    if (seenIds.has(e.event_id)) return failure(e.seq, 'DUPLICATE_EVENT_ID', lineNo);
    const key = keyFor(e.sig.key_id);
    if (!key) return failure(e.seq, 'UNKNOWN_KEY', lineNo);
    if (!verify(null, Buffer.from(e.event_hash, 'utf8'), key, Buffer.from(e.sig.value, 'base64'))) return failure(e.seq, 'BAD_SIGNATURE', lineNo);
    seenIds.add(e.event_id);
    prevHash = e.event_hash;
    expectedSeq++;
  }
  return { ok: true, chainId, checked: lines.length, headHash: prevHash, firstFailure: null };
}

/** SHA-256 of the SubjectPublicKeyInfo DER: the fingerprint printed in reports and checkpoints. */
export function publicKeyFingerprint(key: KeyObject): string {
  return sha256Hex(key.export({ type: 'spki', format: 'der' }) as Buffer);
}

/**
 * Signing key source, in order: AUDIT_SIGNING_KEY_PEM (PKCS#8 PEM, `\n` escapes allowed),
 * AUDIT_SIGNING_KEY_FILE, then `<dir>/signing-key.pem` (generated once). Keeping the key outside
 * the data directory means someone who can edit the log cannot also re-sign it.
 */
function loadSigningKey(dir: string): { key: KeyObject; source: 'ENV' | 'FILE_ENV' | 'DATA_DIR' } {
  const pem = process.env.AUDIT_SIGNING_KEY_PEM?.trim();
  if (pem) return { key: createPrivateKey(pem.replace(/\\n/g, '\n')), source: 'ENV' };
  const file = process.env.AUDIT_SIGNING_KEY_FILE?.trim();
  if (file) return { key: createPrivateKey(fs.readFileSync(file)), source: 'FILE_ENV' };
  const keyFile = path.join(dir, 'signing-key.pem');
  if (!fs.existsSync(keyFile)) {
    const { privateKey } = generateKeyPairSync('ed25519');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o400 });
  }
  return { key: createPrivateKey(fs.readFileSync(keyFile)), source: 'DATA_DIR' };
}

/** Retired verification keys: AUDIT_RETIRED_PUBLIC_KEYS_JSON = {"<key id>": "<SPKI PEM>"}. */
function loadRetiredKeys(): Map<string, KeyObject> {
  const raw = process.env.AUDIT_RETIRED_PUBLIC_KEYS_JSON?.trim();
  const out = new Map<string, KeyObject>();
  if (!raw) return out;
  const parsed = JSON.parse(raw) as Record<string, string>;
  for (const [id, pem] of Object.entries(parsed)) out.set(id, createPublicKey(pem.replace(/\\n/g, '\n')));
  return out;
}

/** One appender per chain. Appends are synchronous, so `seq` and `prev_hash` stay gap-free. */
export class EventChain {
  private head = new Map<ChainId, { seq: number; hash: string }>();
  private readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  /** Key id written into new signatures. Env override for rotation; default keeps old logs valid. */
  readonly keyId: string;
  readonly keySource: 'ENV' | 'FILE_ENV' | 'DATA_DIR';
  get signingKey(): KeyObject { return this.privateKey; }
  private readonly logPepper: string;
  private readonly retired: Map<string, KeyObject>;
  /** Parsed-event cache, invalidated by file size and mtime so an outside edit is never hidden. */
  private cache = new Map<ChainId, { size: number; mtimeMs: number; events: ChainEvent[]; ids: Map<string, ChainEvent> }>();

  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    const loaded = loadSigningKey(dir);
    this.privateKey = loaded.key;
    this.keySource = loaded.source;
    this.publicKey = createPublicKey(this.privateKey);
    this.keyId = process.env.AUDIT_SIGNING_KEY_ID?.trim() || KEY_ID;
    this.retired = loadRetiredKeys();
    const pepperFile = path.join(dir, 'log-pepper');
    if (!fs.existsSync(pepperFile)) fs.writeFileSync(pepperFile, randomUUID(), { mode: 0o400 });
    this.logPepper = fs.readFileSync(pepperFile, 'utf8');
  }

  /** Current key plus retired ones, by key id. */
  verificationKeys(): Map<string, KeyObject> {
    const keys = new Map(this.retired);
    keys.set(this.keyId, this.publicKey);
    return keys;
  }

  /** Public half of every verification key, for offline verifiers. Never the private key. */
  publicKeys(): { keyId: string; current: boolean; alg: 'Ed25519'; spkiPem: string; fingerprintSha256: string }[] {
    return [...this.verificationKeys()].map(([keyId, key]) => ({ keyId, current: keyId === this.keyId, alg: 'Ed25519' as const, spkiPem: key.export({ type: 'spki', format: 'pem' }).toString(), fingerprintSha256: publicKeyFingerprint(key) }));
  }

  fileFor(chainId: ChainId): string {
    return path.join(this.dir, `events-${chainId}.jsonl`);
  }

  /** `staff:` / `dev:` + HMAC, so the log never names a person (07 §2.1). */
  actorRef(kind: 'PERSON' | 'DEVICE' | 'SYSTEM', id: string): string {
    if (kind === 'SYSTEM') return id;
    const prefix = kind === 'PERSON' ? 'staff' : 'dev';
    return `${prefix}:${createHmac('sha256', this.logPepper).update(id).digest('hex').slice(0, 32)}`;
  }

  private readHead(chainId: ChainId): { seq: number; hash: string } {
    const known = this.head.get(chainId);
    if (known) return known;
    const text = this.readText(chainId);
    const lines = text.split('\n').filter((l) => l.trim() !== '');
    let current = { seq: 0, hash: GENESIS_HASH };
    if (lines.length > 0) {
      const last: ChainEvent = JSON.parse(lines[lines.length - 1]);
      current = { seq: last.seq, hash: last.event_hash };
    }
    this.head.set(chainId, current);
    return current;
  }

  readText(chainId: ChainId): string {
    const file = this.fileFor(chainId);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  }

  append(chainId: ChainId, draft: EventDraft): ChainEvent {
    assertIntegerPayload(draft.payload);
    const deterministicId = draft.idempotency
      ? `evt-${sha256Hex(`${draft.idempotency.operationId}\n${draft.entity.id}\n${draft.type}\n${draft.idempotency.transitionId}`).slice(0, 48)}`
      : null;
    if (deterministicId) {
      const existing = this.eventById(chainId, deterministicId);
      if (existing) {
        const candidate = { type: draft.type, entity: draft.entity, actor: { ref: draft.actor.ref, role: draft.actor.role, kind: draft.actor.kind, overlap_basis: draft.actor.overlap_basis ?? null }, server_received_at: draft.server_received_at, payload: draft.payload, refs: { evidence_sha256: draft.refs?.evidence_sha256 ?? [], corrects_event_hash: draft.refs?.corrects_event_hash ?? null, prev_state: draft.refs?.prev_state ?? null, next_state: draft.refs?.next_state ?? null } };
        const prior = { type: existing.type, entity: existing.entity, actor: existing.actor, server_received_at: existing.server_received_at, payload: existing.payload, refs: existing.refs };
        if (canonicalize(candidate) !== canonicalize(prior)) throw new Error(`EVENT_ID_CONFLICT:${deterministicId}`);
        return existing;
      }
    }
    const head = this.readHead(chainId);
    const body: Omit<ChainEvent, 'event_hash' | 'sig'> = {
      v: 1,
      chain_id: chainId,
      seq: head.seq + 1,
      event_id: deterministicId ?? randomUUID(),
      type: draft.type,
      entity: draft.entity,
      actor: { ref: draft.actor.ref, role: draft.actor.role, kind: draft.actor.kind, overlap_basis: draft.actor.overlap_basis ?? null },
      server_received_at: draft.server_received_at,
      payload: draft.payload,
      payload_sha256: sha256Hex(canonicalize(draft.payload)),
      refs: { evidence_sha256: draft.refs?.evidence_sha256 ?? [], corrects_event_hash: draft.refs?.corrects_event_hash ?? null, prev_state: draft.refs?.prev_state ?? null, next_state: draft.refs?.next_state ?? null },
      prev_hash: head.hash
    };
    const event_hash = hashEventBody(body);
    const event: ChainEvent = { ...body, event_hash, sig: { alg: 'Ed25519', key_id: this.keyId, value: sign(null, Buffer.from(event_hash, 'utf8'), this.privateKey).toString('base64') } };
    const fd = fs.openSync(this.fileFor(chainId), 'a');
    try {
      fs.writeSync(fd, `${JSON.stringify(event)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.head.set(chainId, { seq: event.seq, hash: event.event_hash });
    const cached = this.cache.get(chainId);
    const stat = fs.statSync(this.fileFor(chainId));
    if (cached && cached.events.at(-1)?.event_hash === event.prev_hash || (cached && cached.events.length === 0 && event.seq === 1)) {
      cached!.events.push(event);
      cached!.ids.set(event.event_id, event);
      cached!.size = stat.size;
      cached!.mtimeMs = stat.mtimeMs;
    } else {
      this.cache.delete(chainId);
    }
    return event;
  }

  private load(chainId: ChainId): { events: ChainEvent[]; ids: Map<string, ChainEvent> } {
    const file = this.fileFor(chainId);
    if (!fs.existsSync(file)) return { events: [], ids: new Map() };
    const stat = fs.statSync(file);
    const hit = this.cache.get(chainId);
    if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit;
    const events = this.readText(chainId).split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as ChainEvent);
    const entry = { size: stat.size, mtimeMs: stat.mtimeMs, events, ids: new Map(events.map((e) => [e.event_id, e])) };
    this.cache.set(chainId, entry);
    return entry;
  }

  private eventById(chainId: ChainId, id: string): ChainEvent | undefined {
    return this.load(chainId).ids.get(id);
  }

  /** Every event, oldest first. Returns a copy: callers may filter or sort it freely. */
  events(chainId: ChainId): ChainEvent[] {
    return [...this.load(chainId).events];
  }

  /** Event hashes in log order, the Merkle leaves. */
  eventHashes(chainId: ChainId): string[] {
    return this.load(chainId).events.map((e) => e.event_hash);
  }

  private verified = new Map<ChainId, { digest: string; report: VerifyReport }>();

  /**
   * Full verification. The result is reused only for byte-identical file contents (SHA-256 of the
   * whole file), so any edit, however small or fast, forces a fresh check of every signature.
   */
  verify(chainId: ChainId): VerifyReport {
    const text = this.readText(chainId);
    const digest = sha256Hex(text);
    const hit = this.verified.get(chainId);
    if (hit && hit.digest === digest) return { ...hit.report };
    const report = verifyChainText(chainId, text, this.verificationKeys());
    this.verified.set(chainId, { digest, report });
    return { ...report };
  }

  /** Forgets the cached head; the file is re-read on the next append. */
  reloadHead(chainId: ChainId): void {
    this.head.delete(chainId);
  }
}
