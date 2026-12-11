/**
 * "Spoken approvals": the host setting that lets a desktop call answer a
 * permission request by voice (consent-arbiter.ts, voice-approval-gate.ts).
 * Off unless saved true, in every build. Turning Voice on doesn't turn this on.
 */
import { getSettings as getExperimentalSettings } from '../experimental-settings';
import { VOICE_SPOKEN_APPROVALS_FLAG } from '../../../shared/voice';

// Read by name below (voice code has no computed member reads); stops compiling if the shared name changes.
const _SPOKEN_APPROVALS_READ = 'voiceSpokenApprovals' satisfies typeof VOICE_SPOKEN_APPROVALS_FLAG;

/** Only a saved true counts. */
export function isSpokenApprovalsOn(): boolean {
  return getExperimentalSettings().voiceSpokenApprovals === true;
}

/** Whether a call on this backend may answer approvals by voice right now. */
export function spokenApprovalsFor(info: { supportsVoiceApprovals?: boolean }): boolean {
  return info.supportsVoiceApprovals === true && isSpokenApprovalsOn();
}
