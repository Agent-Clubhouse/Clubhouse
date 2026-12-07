/**
 * Which voice backend this build uses. The one place a backend is chosen:
 * the session service asks here and knows the result only as a VoiceBackend.
 * GPT-Live is the only one today; another family, or one that runs offline,
 * is added here and nowhere else in the service or the bridge.
 */
import type { VoiceBackend } from './backend';
import { gptLiveBackend } from './gpt-live-backend';

export function selectedVoiceBackend(): VoiceBackend {
  return gptLiveBackend;
}
