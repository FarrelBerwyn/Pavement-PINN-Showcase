import fs from 'node:fs';
import { V5_TRANSITIONS } from '../../src/domain/v5/stateMachine';
import { V5_ROLES, LEGACY_ROLE_ALIASES } from '../../src/domain/v5/model';
const MATRIX: Record<string, string> = {
  'case.accept': 'ACCEPT','case.close_invalid': 'CLOSE_INVALID','case.merge': 'MERGE','case.transfer': 'TRANSFER_AUTHORITY','case.transfer_confirm': 'CONFIRM_TRANSFER','case.refer_external': 'REFER_EXTERNAL','inspection.assign': 'ASSIGN_INSPECTION','inspection.submit': 'SUBMIT_INSPECTION','inspection.verify': 'VERIFY_INSPECTION','inspection.request_reinspection': 'REQUEST_REINSPECTION','plan.propose': 'PROPOSE_PLAN','plan.return': 'RETURN_PLAN','plan.approve': 'APPROVE_PLAN','work_order.issue': 'ISSUE_WORK_ORDER','work.start': 'START_WORK','work.submit_evidence': 'SUBMIT_WORK_EVIDENCE','work.verify': 'VERIFY_WORK','work.reject': 'REJECT_WORK','work.accept': 'ACCEPT_WORK','case.set_pending': 'SET_PENDING','case.mark_hazard': 'MARK_HAZARD','followup.citizen_confirm': 'RECORD_FOLLOW_UP','followup.record': 'RECORD_FOLLOW_UP','case.reopen': 'REOPEN','case.close_monitoring': 'CLOSE_MONITORING'
};
const LABEL: Record<string, string> = { CITIZEN: 'Warga', FIELD_INSPECTOR: 'Petugas Inspeksi', COORDINATOR: 'Koordinator Pemeliharaan', APPROVER: 'Pejabat Penyetuju', REPAIR_CREW: 'Pelaksana Perbaikan', SUPERVISOR: 'Pengawas Pekerjaan', AUDITOR: 'Auditor', AGENCY_HEAD: 'Pimpinan Instansi', ADMIN: 'Admin Wilayah' };
const permissions: Record<string, Record<string, string>> = {};
for (const [perm, action] of Object.entries(MATRIX)) {
  const allowed = (V5_TRANSITIONS as any)[action].roles as string[];
  permissions[perm] = Object.fromEntries(V5_ROLES.map((r) => [r, allowed.includes(r) ? 'Y' : (r === 'AGENCY_HEAD' && perm === 'plan.approve' ? 'C4' : '-')]));
}
const out = {
  _provenance: 'Reconstructed from src/domain/v5/stateMachine.ts (V5_TRANSITIONS) and src/domain/v5/model.ts by scripts/reference-data/generate-roles.ts. The code is the source of truth; this file mirrors it for reviewers and tests.',
  legend: { Y: 'may act', '-': 'may not act', C4: 'acts only through a separate APPROVER assignment, logged as an overlap' },
  roles: V5_ROLES.map((key) => ({ key, label_id: LABEL[key] ?? key })),
  permissions,
  legacy_role_aliases: LEGACY_ROLE_ALIASES
};
fs.writeFileSync(process.argv[2] ?? 'docs/v5/data/roles.json', JSON.stringify(out, null, 2) + '\n');
console.log('roles', V5_ROLES.length);
