/**
 * Public timestamp anchoring of signed checkpoints with OpenTimestamps (07 §4.4).
 *
 * Why this and not "a blockchain for the app": the audit log only needs a third party that can show
 * a checkpoint existed by a certain time, so the operator cannot quietly rewrite history later.
 * OpenTimestamps commits a SHA-256 digest into Bitcoin through free public calendars; no tokens,
 * wallets, fees or personal data are involved, and only the 32-byte checkpoint hash leaves the server.
 *
 * Flow: POST the digest to each calendar → the reply is a *pending* timestamp (the calendar promises
 * to include it in a Bitcoin transaction, usually within a few hours). We store each reply as a
 * standard detached `.ots` proof. Anyone can then run `ots upgrade` and `ots verify` with the
 * checkpoint text. Until then the status is PENDING, never "anchored".
 *
 * Switched off unless OTS_ENABLED=true. Calendars: OTS_CALENDARS (comma separated).
 */
import { createHash } from 'node:crypto';

export const DEFAULT_OTS_CALENDARS = [
  'https://alice.btc.calendar.opentimestamps.org',
  'https://bob.btc.calendar.opentimestamps.org',
  'https://finney.calendar.eternitywall.com'
];

/** Detached timestamp file header (python-opentimestamps DetachedTimestampFile.HEADER_MAGIC). */
const HEADER_MAGIC = Buffer.from('004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e89294', 'hex');
const MAJOR_VERSION = 0x01;
const OP_SHA256 = 0x08;
const MAX_REPLY_BYTES = 10_000;

export interface AnchorReceipt {
  calendar: string;
  submittedAt: string;
  status: 'PENDING' | 'FAILED';
  /** Base64 of the complete detached .ots proof file (only when PENDING). */
  otsBase64: string | null;
  error: string | null;
}

export interface AnchorRecord {
  digestSha256: string;
  receipts: AnchorReceipt[];
}

export function otsEnabled(): boolean {
  return process.env.OTS_ENABLED === 'true';
}

export function otsCalendars(): string[] {
  const raw = process.env.OTS_CALENDARS?.split(',').map((s) => s.trim()).filter(Boolean);
  return (raw?.length ? raw : DEFAULT_OTS_CALENDARS).map((u) => u.replace(/\/+$/, ''));
}

/** Builds a standard detached `.ots` file for a SHA-256 file digest and one calendar reply. */
export function detachedOtsFile(digest: Buffer, calendarReply: Buffer): Buffer {
  if (digest.length !== 32) throw new Error('OpenTimestamps digest must be 32 bytes (SHA-256)');
  return Buffer.concat([HEADER_MAGIC, Buffer.from([MAJOR_VERSION, OP_SHA256]), digest, calendarReply]);
}

/** Parses the header back out, for tests and for the verify endpoint. */
export function parseDetachedOts(file: Buffer): { digest: Buffer; timestamp: Buffer } | null {
  if (file.length < HEADER_MAGIC.length + 2 + 32) return null;
  if (!file.subarray(0, HEADER_MAGIC.length).equals(HEADER_MAGIC)) return null;
  let at = HEADER_MAGIC.length;
  if (file[at++] !== MAJOR_VERSION || file[at++] !== OP_SHA256) return null;
  return { digest: file.subarray(at, at + 32), timestamp: file.subarray(at + 32) };
}

/** The text that a checkpoint signs is what gets stamped: sha256(text) == checkpoint hash. */
export const checkpointDigest = (signedText: string): Buffer => createHash('sha256').update(signedText, 'utf8').digest();

type Fetcher = (url: string, init: { method: 'POST'; headers: Record<string, string>; body: Buffer; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Submits one digest to every configured calendar. Never throws; failures are recorded per calendar. */
export async function submitToCalendars(digest: Buffer, opts: { calendars?: string[]; fetcher?: Fetcher; timeoutMs?: number; now?: () => string } = {}): Promise<AnchorRecord> {
  const calendars = opts.calendars ?? otsCalendars();
  const doFetch = opts.fetcher ?? (fetch as unknown as Fetcher);
  const now = opts.now ?? (() => new Date().toISOString());
  const receipts = await Promise.all(calendars.map(async (calendar): Promise<AnchorReceipt> => {
    const submittedAt = now();
    try {
      const res = await doFetch(`${calendar}/digest`, {
        method: 'POST',
        headers: { Accept: 'application/vnd.opentimestamps.v1', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'pavement-pinn-audit/1' },
        body: digest,
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000)
      });
      if (!res.ok) return { calendar, submittedAt, status: 'FAILED', otsBase64: null, error: `HTTP ${res.status}` };
      const reply = Buffer.from(await res.arrayBuffer());
      if (reply.length === 0 || reply.length > MAX_REPLY_BYTES) return { calendar, submittedAt, status: 'FAILED', otsBase64: null, error: 'Unexpected reply size' };
      return { calendar, submittedAt, status: 'PENDING', otsBase64: detachedOtsFile(digest, reply).toString('base64'), error: null };
    } catch (error) {
      return { calendar, submittedAt, status: 'FAILED', otsBase64: null, error: (error as Error).name === 'TimeoutError' ? 'Timed out' : 'Not reachable' };
    }
  }));
  return { digestSha256: digest.toString('hex'), receipts };
}

/** One honest line for documents and the verify page. */
export function anchorStatusLine(record: AnchorRecord | null | undefined): string {
  if (!record) return otsEnabled() ? 'Menunggu pengiriman ke kalender OpenTimestamps' : 'Belum dijangkarkan; OpenTimestamps belum diaktifkan';
  const pending = record.receipts.filter((r) => r.status === 'PENDING');
  if (!pending.length) return 'Pengiriman ke kalender OpenTimestamps gagal; titik periksa tetap ditandatangani server';
  return `Diajukan ke ${pending.length} kalender OpenTimestamps (menunggu konfirmasi blok Bitcoin). Unduh berkas .ots di halaman verifikasi lalu jalankan "ots upgrade" dan "ots verify".`;
}
