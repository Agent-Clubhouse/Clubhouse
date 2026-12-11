/**
 * The OpenAI key for voice chat with the Dispatcher comes only
 * from OPENAI_API_KEY in the user's login-shell environment. Clubhouse never
 * stores, asks for or signs in for a key.
 *
 * The environment is read through getShellEnvironment, which is read once and
 * cached for the app's life. "Check again" reads the login shell afresh for
 * voice only (readLoginShellEnvironmentUncached), so a key added after launch
 * is found without a restart while every other consumer keeps the environment
 * Clubhouse started with. The fresh result is kept in memory for voice only,
 * never written anywhere. On Windows there is no login shell to re-read, so a
 * new variable needs a restart.
 *
 * Both reads lay the shell's output over the environment Clubhouse launched
 * with, so a key exported in a terminal that started Clubhouse stays found
 * after it's removed from the profile, until Clubhouse restarts.
 *
 * The key stays in main: never a file, log, setting, telemetry or error
 * message, and never sent to the renderer, which learns only found or missing.
 * The resolved key is wrapped in VoiceApiKey, which prints as "[redacted]".
 */
import { inspect } from 'util';
import { getShellEnvironment, readLoginShellEnvironmentUncached } from '../../util/shell';
import { appLog } from '../log-service';
import { getSettings as getExperimentalSettings, isGraduatedFeatureOn } from '../experimental-settings';
import { VOICE_AZURE_FLAG, VOICE_DISPATCHER_FLAG, VOICE_KEY_ENV_NAME, VOICE_REMOTE_CALLS_FLAG, type VoiceKeyStatus } from '../../../shared/voice';

const NS = 'voice:credentials';
const REDACTED = '[redacted]';

/** A key that won't print. Only reveal() gives the value, for the one request that needs it. */
export class VoiceApiKey {
  readonly #value: string;
  constructor(value: string) { this.#value = value; }
  reveal(): string { return this.#value; }
  toString(): string { return REDACTED; }
  toJSON(): string { return REDACTED; }
  [inspect.custom](): string { return REDACTED; }
}

/** What the last "Check again" found, for voice only. Undefined until one ran. */
let rechecked: { key: VoiceApiKey | null } | undefined;

// Read by name below (voice code has no computed member reads); these stop compiling if the shared names change.
const _FLAG_READ = 'voiceDispatcher' satisfies typeof VOICE_DISPATCHER_FLAG;
const _KEY_READ = 'OPENAI_API_KEY' satisfies typeof VOICE_KEY_ENV_NAME;

/** Voice (graduated): on unless saved off, in every build; off while the saved flags can't be read. */
export function isVoiceEnabled(): boolean {
  return isGraduatedFeatureOn(VOICE_DISPATCHER_FLAG);
}

/**
 * Azure Voice Live is offered whenever voice is on (v1.0). A saved voiceAzureLive
 * came from a preview switch that no longer exists, so it is ignored either way.
 * Offered is not chosen: the default provider stays GPT-Live (voice-backends).
 */
export function isVoiceAzureEnabled(): boolean {
  return isVoiceEnabled();
}

const _AZURE_OPT_OUT_READ = 'voiceAzureLive' satisfies typeof VOICE_AZURE_FLAG;

/**
 * The old preview "Azure Voice Live" switch was saved off. It no longer hides
 * Azure, but an Azure choice made before v1.0 doesn't count on such a host until
 * the person picks Azure again (voice-backends.ts). Never rewritten.
 */
export function wasAzureTurnedOffInPreview(): boolean {
  return getExperimentalSettings().voiceAzureLive === false;
}

const _REMOTE_CALLS_READ = 'voiceRemoteCalls' satisfies typeof VOICE_REMOTE_CALLS_FLAG;

/** "Allow calls from paired devices": on, and voice itself on. Off unless turned on. */
export function isRemoteVoiceCallsAllowed(): boolean {
  // A permission: only a saved true counts, in every build.
  return isVoiceEnabled() && getExperimentalSettings().voiceRemoteCalls === true;
}

function keyIn(env: Record<string, string>): VoiceApiKey | null {
  const value = env.OPENAI_API_KEY;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed ? new VoiceApiKey(trimmed) : null;
}

function currentKey(): VoiceApiKey | null {
  return rechecked ? rechecked.key : keyIn(getShellEnvironment());
}

function status(): VoiceKeyStatus {
  const keySource = { source: 'env' as const, name: VOICE_KEY_ENV_NAME };
  if (!isVoiceEnabled()) return { enabled: false, key: 'missing', keySource };
  return { enabled: true, key: currentKey() ? 'found' : 'missing', keySource };
}

/** The key to use, for main only. Null when voice is off or no key is set. */
export function resolveVoiceKey(): VoiceApiKey | null {
  return isVoiceEnabled() ? currentKey() : null;
}

/** What the renderer may know: whether voice is on and whether a key was found. */
export function getVoiceKeyStatus(): VoiceKeyStatus {
  return status();
}

/**
 * Read the login shell again for voice only. If the shell can't be read (or on
 * Windows), what was known stays as it was.
 */
export async function checkVoiceKeyAgain(): Promise<VoiceKeyStatus> {
  if (!isVoiceEnabled()) return status();
  const env = await readLoginShellEnvironmentUncached();
  if (env) {
    rechecked = { key: keyIn(env) };
  } else if (process.platform !== 'win32') {
    appLog(NS, 'warn', 'Voice could not re-read the login shell environment');
  }
  const result = status();
  appLog(NS, 'info', 'Voice key checked again', { meta: { key: result.key } });
  return result;
}

/** For tests. */
export function _resetVoiceKeyForTesting(): void {
  rechecked = undefined;
}
