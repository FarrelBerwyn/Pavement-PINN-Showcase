/**
 * First Operations Manager of a real agency (production bootstrap). Creates the agency, its
 * jurisdictions and one OM, records one signed audit event, and returns the OM's sign-in code
 * exactly once. Only the code's HMAC is stored (Workspaces); the PIN is chosen by the OM at first
 * sign-in, so no PIN exists here. Refuses an agency that already exists, so it cannot run twice.
 *
 * Must run while the server is stopped: it takes the same single-instance guard as the server.
 */
import path from 'node:path';
import { acquireFileStoreGuard } from '../runtime/fileStoreGuard';
import { V5Store } from '../v5/store';
import { SYSTEM_ACTOR } from '../../src/domain/v5/stateMachine';
import { Workspaces, type Agency } from './workspaces';

export interface BootstrapInput {
  dataDir: string;
  agency: { id: string; name: string; kind: Agency['kind']; region: string; authorityIds: string[]; contact?: string; slaDays?: number; sessionHours?: number };
  jurisdictions: { adminArea: string; roadStatus: string; decreeRefs: string[]; priority?: number }[];
  om: { name: string; title: string };
  now?: string;
}

export interface BootstrapResult { agencyId: string; memberId: string; code: string; eventSeq: number }

export class BootstrapError extends Error {}

const KINDS: Agency['kind'][] = ['NASIONAL', 'PROVINSI', 'KABUPATEN', 'KOTA', 'DESA', 'TOL'];

export function validateBootstrap(input: BootstrapInput): string[] {
  const problems: string[] = [];
  const a = input.agency;
  if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(a.id)) problems.push('agency id: 3-64 huruf kecil, angka atau tanda minus (contoh: dpupr-karawang)');
  if (a.name.trim().length < 5) problems.push('nama instansi terlalu pendek');
  if (!KINDS.includes(a.kind)) problems.push(`jenis instansi harus salah satu dari ${KINDS.join(', ')}`);
  if (!/^\d{2,10}$/.test(a.region)) problems.push('kode wilayah BPS berupa angka (contoh: 3215)');
  if (a.authorityIds.length === 0 || a.authorityIds.some((x) => !/^[A-Za-z0-9-]{2,64}$/.test(x))) problems.push('minimal satu authority id (contoh: pemkab-karawang)');
  if (input.jurisdictions.length === 0) problems.push('minimal satu wilayah kewenangan (adminArea|roadStatus|SK)');
  for (const j of input.jurisdictions) if (!j.adminArea.trim() || !j.roadStatus.trim()) problems.push(`wilayah kewenangan tidak lengkap: ${JSON.stringify(j)}`);
  if (input.om.name.trim().length < 3) problems.push('nama Operations Manager terlalu pendek');
  return problems;
}

export function bootstrapAgency(input: BootstrapInput): BootstrapResult {
  const problems = validateBootstrap(input);
  if (problems.length) throw new BootstrapError(`Input belum lengkap:\n- ${problems.join('\n- ')}`);
  let guard: ReturnType<typeof acquireFileStoreGuard>;
  try {
    guard = acquireFileStoreGuard(input.dataDir);
  } catch (error) {
    throw new BootstrapError(`Data sedang dipakai server lain. Matikan server dulu, lalu ulangi. (${(error as Error).message})`);
  }
  try {
    const now = input.now ?? new Date().toISOString();
    const spaces = new Workspaces(path.join(input.dataDir, 'v6'));
    if (spaces.agency(input.agency.id)) throw new BootstrapError(`Instansi ${input.agency.id} sudah ada. Skrip ini hanya untuk OM pertama; anggota berikutnya dibuat dari menu "Tim & Kode".`);
    const deletionLedger = process.env.V5_DELETION_LEDGER_PATH?.trim();
    const store = new V5Store(path.join(input.dataDir, 'v5'), undefined, deletionLedger ? path.resolve(deletionLedger) : undefined, process.env.V5_DELETION_LEDGER_REQUIRED === 'true');
    const a = input.agency;
    spaces.upsertAgency({ id: a.id, name: a.name.trim(), kind: a.kind, authorityIds: a.authorityIds, region: a.region, logoUri: null, contact: a.contact ?? '', slaDays: a.slaDays ?? 7, sessionHours: a.sessionHours ?? 12 },
      input.jurisdictions.map((j, i) => ({ adminArea: j.adminArea.trim(), roadStatus: j.roadStatus.trim(), decreeRefs: j.decreeRefs, priority: j.priority ?? 10 - i })));
    const { member, code } = spaces.addMember({ agencyId: a.id, name: input.om.name.trim(), title: input.om.title.trim() || 'Operations Manager', role: 'OM' }, now);
    // No name, code or PIN in the log: the member id is the reference.
    const event = store.recordEntity('agency.bootstrapped', { type: 'agency', id: a.id }, { member_id: member.id, role: 'OM', kind: a.kind, region: a.region, jurisdictions: input.jurisdictions.length }, SYSTEM_ACTOR, now);
    return { agencyId: a.id, memberId: member.id, code, eventSeq: event.seq };
  } finally {
    guard.release();
  }
}

/**
 * The first code was lost before the OM ever signed in: issue a new one. Allowed only while the
 * agency has exactly one OM and that OM has not chosen a PIN yet; anything later goes through the
 * app's "Tim & Kode" menu, where another OM renews codes with a PIN re-check.
 */
export function reissueFirstCode(dataDir: string, agencyId: string, now = new Date().toISOString()): BootstrapResult {
  let guard: ReturnType<typeof acquireFileStoreGuard>;
  try {
    guard = acquireFileStoreGuard(dataDir);
  } catch (error) {
    throw new BootstrapError(`Data sedang dipakai server lain. Matikan server dulu, lalu ulangi. (${(error as Error).message})`);
  }
  try {
    const spaces = new Workspaces(path.join(dataDir, 'v6'));
    if (!spaces.agency(agencyId)) throw new BootstrapError(`Instansi ${agencyId} belum ada.`);
    const oms = spaces.members(agencyId).filter((m) => m.role === 'OM');
    if (oms.length !== 1 || oms[0].pinHash) throw new BootstrapError('Kode hanya bisa diterbitkan ulang lewat skrip bila instansi punya tepat satu OM yang belum pernah masuk. Selebihnya pakai menu "Tim & Kode".');
    const code = spaces.renewCode(oms[0].id, now);
    if (!code) throw new BootstrapError('Kode tidak bisa diterbitkan ulang.');
    const deletionLedger = process.env.V5_DELETION_LEDGER_PATH?.trim();
    const store = new V5Store(path.join(dataDir, 'v5'), undefined, deletionLedger ? path.resolve(deletionLedger) : undefined, process.env.V5_DELETION_LEDGER_REQUIRED === 'true');
    const event = store.recordEntity('agency.bootstrap_code_reissued', { type: 'agency', id: agencyId }, { member_id: oms[0].id, role: 'OM' }, SYSTEM_ACTOR, now);
    return { agencyId, memberId: oms[0].id, code, eventSeq: event.seq };
  } finally {
    guard.release();
  }
}
