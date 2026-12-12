/**
 * The group voice call switch (#5189), still preview-only. Group calls count as on
 * only while voice itself (graduated: on unless saved off) and group calls are on; either off means no group call can be
 * prepared or started, and one in progress ends.
 */
import { getSettings as getExperimentalSettings } from '../../experimental-settings';
import { isGraduatedFlagOn } from '../../../../shared/graduated-flags';
import type { VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import type { VOICE_GROUP_CALLS_FLAG } from '../../../../shared/voice-group';

// Read by name below; these stop compiling if the shared names change.
const _VOICE_READ = 'voiceDispatcher' satisfies typeof VOICE_DISPATCHER_FLAG;
const _GROUP_READ = 'voiceGroupCalls' satisfies typeof VOICE_GROUP_CALLS_FLAG;

export function isVoiceGroupCallsEnabled(): boolean {
  const flags = getExperimentalSettings();
  return isGraduatedFlagOn(flags, _VOICE_READ) && flags.voiceGroupCalls === true;
}
