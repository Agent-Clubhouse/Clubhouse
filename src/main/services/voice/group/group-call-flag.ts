/**
 * The group voice call switch (#5189). Group calls count as on only while both
 * voice itself and group calls are on; either off means no group call can be
 * prepared or started, and one in progress ends.
 */
import { getSettings as getExperimentalSettings } from '../../experimental-settings';
import type { VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import type { VOICE_GROUP_CALLS_FLAG } from '../../../../shared/voice-group';

// Read by name below; these stop compiling if the shared names change.
const _VOICE_READ = 'voiceDispatcher' satisfies typeof VOICE_DISPATCHER_FLAG;
const _GROUP_READ = 'voiceGroupCalls' satisfies typeof VOICE_GROUP_CALLS_FLAG;

export function isVoiceGroupCallsEnabled(): boolean {
  const flags = getExperimentalSettings();
  return flags.voiceDispatcher === true && flags.voiceGroupCalls === true;
}
