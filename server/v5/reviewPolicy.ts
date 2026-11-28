export type ReviewStatus = 'NORMAL' | 'REVIEW' | 'AWAITING_EVIDENCE' | 'ESCALATED' | 'VERIFIED' | 'SUSPICIOUS' | 'REJECT_RECOMMENDED' | 'APPROVED' | 'REJECTED';
export type ReviewAction = 'VERIFY' | 'REQUEST_EVIDENCE' | 'SUSPICIOUS' | 'RECOMMEND_REJECTION' | 'ESCALATE' | 'APPROVE' | 'REJECT' | 'RETURN' | 'OVERRIDE';

export function reviewActionAllowed(status: ReviewStatus, action: ReviewAction, supervisor: boolean): boolean {
  if (supervisor) return status === 'ESCALATED' && ['APPROVE', 'REJECT', 'RETURN', 'REQUEST_EVIDENCE', 'OVERRIDE'].includes(action);
  return ['REVIEW', 'SUSPICIOUS', 'REJECT_RECOMMENDED'].includes(status) && ['VERIFY', 'REQUEST_EVIDENCE', 'SUSPICIOUS', 'RECOMMEND_REJECTION', 'ESCALATE'].includes(action);
}
