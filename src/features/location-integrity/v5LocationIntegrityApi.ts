import { V5ApiError, v5 } from '../roles/api';
import type {
  LocationIntegrityApiAdapter,
  LocationIntegrityAssessment,
  LocationIntegrityAssessmentRequest,
  UserExplanationRequest,
  VerificationActionResponse
} from './LocationIntegrityWorkflow';
import { LocationIntegrityApiError, parseLocationIntegrityAssessment } from './LocationIntegrityWorkflow';

interface Challenge { challengeId: string; nonce: string; expiresAt: string }
interface ChallengeResponse { assessment: LocationIntegrityAssessment; challenge: Challenge }
type CitizenAction = VerificationActionResponse['action'] | 'REQUEST_RECHECK' | 'CONTINUE_WITH_REVIEW';

const currentChallenge = new Map<string, Challenge>();
const currentAssessment = new Map<string, LocationIntegrityAssessment>();
const key = () => crypto.randomUUID().replaceAll('-', '');

function mapError(error: unknown): never {
  if (error instanceof V5ApiError) {
    const code = error.code === 'UNAUTHENTICATED' ? 'SESSION_EXPIRED' : error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND' ? 'FORBIDDEN' : 'UNAVAILABLE';
    throw new LocationIntegrityApiError(code, error.message);
  }
  throw error;
}

async function issueChallenge(workflowId: string, purpose: 'INITIAL' | 'RECHECK'): Promise<LocationIntegrityAssessment> {
  try {
    const result = await v5<ChallengeResponse>(`/cases/${encodeURIComponent(workflowId)}/location-integrity/challenge`, { purpose }, key());
    const assessment = parseLocationIntegrityAssessment(result.assessment);
    if (!result.challenge?.challengeId || !result.challenge.nonce || !Number.isFinite(Date.parse(result.challenge.expiresAt))) throw new LocationIntegrityApiError('INVALID_RESPONSE', 'Tantangan verifikasi dari server tidak lengkap.');
    currentChallenge.set(workflowId, result.challenge);
    currentAssessment.set(workflowId, assessment);
    return assessment;
  } catch (error) { return mapError(error); }
}

async function freshLocationMetadata(): Promise<{ capturedAt: string; accuracyM: number }> {
  if (!navigator.geolocation) throw new LocationIntegrityApiError('UNAVAILABLE', 'Lokasi browser tidak tersedia. Gunakan verifikasi alternatif.');
  return new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
    (position) => resolve({ capturedAt: new Date(position.timestamp).toISOString(), accuracyM: position.coords.accuracy }),
    () => reject(new LocationIntegrityApiError('UNAVAILABLE', 'Lokasi tidak dapat diperiksa ulang. Anda dapat memakai verifikasi alternatif.')),
    { enableHighAccuracy: true, maximumAge: 0, timeout: 15_000 }
  ));
}

async function sendAction(workflowId: string, assessment: LocationIntegrityAssessment, action: CitizenAction, details: Record<string, unknown> = {}) {
  let challenge = currentChallenge.get(workflowId);
  let boundAssessment = currentAssessment.get(workflowId);
  if (!challenge || !boundAssessment || boundAssessment.assessmentId !== assessment.assessmentId) {
    await issueChallenge(workflowId, 'INITIAL');
    challenge = currentChallenge.get(workflowId);
    boundAssessment = currentAssessment.get(workflowId);
  }
  if (!challenge || !boundAssessment) throw new LocationIntegrityApiError('UNAVAILABLE', 'Tantangan belum tersedia. Coba lagi.');
  try {
    const result = await v5<Record<string, unknown>>(`/cases/${encodeURIComponent(workflowId)}/location-integrity/response`, {
      assessmentId: assessment.assessmentId,
      assessmentVersion: assessment.assessmentVersion,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      action,
      ...details
    }, key());
    currentChallenge.delete(workflowId);
    if (action === 'REQUEST_RECHECK') {
      const next = parseLocationIntegrityAssessment(result.assessment);
      currentAssessment.set(workflowId, next);
      // A fresh, one-use server challenge is issued for the new linked assessment version.
      await issueChallenge(workflowId, 'RECHECK');
      return next;
    }
    // A successful user response consumes its challenge. Obtain a fresh one for any later action.
    await issueChallenge(workflowId, 'INITIAL');
    return result;
  } catch (error) { return mapError(error); }
}

export const v5LocationIntegrityApi: LocationIntegrityApiAdapter = {
  async assess(input: LocationIntegrityAssessmentRequest) {
    if (input.purpose === 'INITIAL') return issueChallenge(input.workflowId, 'INITIAL');
    const current = currentAssessment.get(input.workflowId);
    if (!current || current.assessmentId !== input.previousAssessmentId) throw new LocationIntegrityApiError('INVALID_RESPONSE', 'Pemeriksaan sebelumnya tidak cocok dengan sesi ini.');
    const metadata = await freshLocationMetadata();
    return sendAction(input.workflowId, current, 'REQUEST_RECHECK', metadata) as Promise<LocationIntegrityAssessment>;
  },
  async submitExplanation(input: UserExplanationRequest): Promise<VerificationActionResponse> {
    const assessment = currentAssessment.get(input.workflowId);
    if (!assessment || assessment.assessmentId !== input.assessmentId) throw new LocationIntegrityApiError('INVALID_RESPONSE', 'Assessment penjelasan sudah berubah. Muat ulang pemeriksaan.');
    return await sendAction(input.workflowId, assessment, 'PROVIDE_EXPLANATION', { explanation: input.explanation }) as unknown as VerificationActionResponse;
  },
  async requestAlternativeVerification(input): Promise<VerificationActionResponse> {
    const assessment = currentAssessment.get(input.workflowId);
    if (!assessment || assessment.assessmentId !== input.assessmentId) throw new LocationIntegrityApiError('INVALID_RESPONSE', 'Assessment verifikasi alternatif sudah berubah. Muat ulang pemeriksaan.');
    return await sendAction(input.workflowId, assessment, 'REQUEST_ALTERNATIVE_VERIFICATION') as unknown as VerificationActionResponse;
  },
  async continueWithReview(workflowId: string, assessment: LocationIntegrityAssessment): Promise<VerificationActionResponse> {
    return await sendAction(workflowId, assessment, 'CONTINUE_WITH_REVIEW') as unknown as VerificationActionResponse;
  }
};
