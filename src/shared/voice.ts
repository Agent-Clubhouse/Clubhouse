/**
 * Experimental voice chat with the Dispatcher (GPT-Live), slice 1: the flag
 * and whether an OpenAI key is in the environment. Clubhouse never stores a
 * key; the renderer only learns whether one was found.
 */

/** The preview-only experimental flag. Off unless turned on. */
export const VOICE_DISPATCHER_FLAG = 'voiceDispatcher';

/** The variable read from the login shell's environment. Only its name lives in code. */
export const VOICE_KEY_ENV_NAME = 'OPENAI_API_KEY';

export interface VoiceKeyStatus {
  /** The experimental flag is on in this build. When off, nothing is read and `key` is 'missing'. */
  enabled: boolean;
  key: 'found' | 'missing';
}

export function isVoiceKeyStatus(value: unknown): value is VoiceKeyStatus {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return Object.keys(v).length === 2
    && typeof v.enabled === 'boolean'
    && (v.key === 'found' || v.key === 'missing');
}
