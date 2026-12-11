import { describe, it, expect, beforeEach, vi } from 'vitest';
import { inspect, format } from 'util';

const h = vi.hoisted(() => ({
  env: {} as Record<string, string>,
  fresh: null as Record<string, string> | null,
  flags: {} as Record<string, boolean>,
  unreadable: false,
}));

vi.mock('../../util/shell', () => ({
  getShellEnvironment: vi.fn(() => h.env),
  readLoginShellEnvironmentUncached: vi.fn(async () => h.fresh),
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
// As the real module: a graduated flag is on unless saved false, and off while the file can't be read.
vi.mock('../experimental-settings', () => ({
  getSettings: vi.fn(() => (h.unreadable ? {} : h.flags)),
  isGraduatedFeatureOn: vi.fn((key: string) => !h.unreadable && h.flags[key] !== false),
}));

import { getShellEnvironment, readLoginShellEnvironmentUncached } from '../../util/shell';
import { appLog } from '../log-service';
import { VOICE_AZURE_FLAG, VOICE_DISPATCHER_FLAG, VOICE_REMOTE_CALLS_FLAG, isVoiceKeyStatus } from '../../../shared/voice';
import {
  VoiceApiKey, _resetVoiceKeyForTesting, checkVoiceKeyAgain, getVoiceKeyStatus, isRemoteVoiceCallsAllowed, isVoiceAzureEnabled, isVoiceEnabled, resolveVoiceKey,
} from './voice-credentials';

// Fake values only. Nothing here is, or looks up, a real key.
const ENV_KEY = 'sk-test-ENVSENTINEL-000000000000000000';
const LATER_KEY = 'sk-test-LATERSENTINEL-1111111111111111';
/** Where the key is looked for: the variable's name only. */
const SOURCE = { source: 'env', name: 'OPENAI_API_KEY' };

beforeEach(() => {
  vi.clearAllMocks();
  h.env = {};
  h.fresh = null;
  h.flags = { [VOICE_DISPATCHER_FLAG]: true };
  h.unreadable = false;
  _resetVoiceKeyForTesting();
});

/** v1.0 graduation: what each saved value means, in every build (stable-mode-gates covers the real store). */
describe('graduated flags', () => {
  it.each([
    ['missing', {}, true],
    ['saved false', { [VOICE_DISPATCHER_FLAG]: false }, false],
    ['saved true', { [VOICE_DISPATCHER_FLAG]: true }, true],
  ])('voice with its flag %s', (_name, saved, on) => {
    h.flags = saved;
    expect(isVoiceEnabled()).toBe(on);
  });

  it.each([
    ['missing', {}, true],
    ['saved false (ignored)', { [VOICE_AZURE_FLAG]: false }, true],
    ['saved true', { [VOICE_AZURE_FLAG]: true }, true],
  ])('Azure Voice Live with its old flag %s, and never without voice', (_name, saved, on) => {
    h.flags = saved;
    expect(isVoiceAzureEnabled()).toBe(on);
    h.flags = { ...saved, [VOICE_DISPATCHER_FLAG]: false };
    expect(isVoiceAzureEnabled()).toBe(false);
  });

  it.each([
    ['missing', {}, false],
    ['saved false', { [VOICE_REMOTE_CALLS_FLAG]: false }, false],
    ['saved true', { [VOICE_REMOTE_CALLS_FLAG]: true }, true],
  ])('"Allow calls from paired devices" with its flag %s: a permission stays off unless saved on', (_name, saved, on) => {
    h.flags = saved;
    expect(isRemoteVoiceCallsAllowed()).toBe(on);
  });

  it('reads voice, Azure and paired calls as off while the saved flags can\'t be read', () => {
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_AZURE_FLAG]: true, [VOICE_REMOTE_CALLS_FLAG]: true };
    h.unreadable = true;
    expect(isVoiceEnabled()).toBe(false);
    expect(isVoiceAzureEnabled()).toBe(false);
    expect(isRemoteVoiceCallsAllowed()).toBe(false);
    expect(resolveVoiceKey()).toBeNull();
  });
});

describe('with the flag off', () => {
  beforeEach(() => { h.flags = { [VOICE_DISPATCHER_FLAG]: false }; h.env = { OPENAI_API_KEY: ENV_KEY }; h.fresh = { OPENAI_API_KEY: ENV_KEY }; });

  it('reads nothing and reports missing', async () => {
    expect(getVoiceKeyStatus()).toEqual({ enabled: false, key: 'missing', keySource: SOURCE });
    expect(await checkVoiceKeyAgain()).toEqual({ enabled: false, key: 'missing', keySource: SOURCE });
    expect(resolveVoiceKey()).toBeNull();
    expect(getShellEnvironment).not.toHaveBeenCalled();
    expect(readLoginShellEnvironmentUncached).not.toHaveBeenCalled();
  });
});

describe('"Allow calls from paired devices"', () => {
  it('is off unless turned on, and counts only with voice on', () => {
    expect(isRemoteVoiceCallsAllowed()).toBe(false);
    h.flags = { [VOICE_DISPATCHER_FLAG]: true, [VOICE_REMOTE_CALLS_FLAG]: true };
    expect(isRemoteVoiceCallsAllowed()).toBe(true);
    h.flags = { [VOICE_DISPATCHER_FLAG]: false, [VOICE_REMOTE_CALLS_FLAG]: true };
    expect(isRemoteVoiceCallsAllowed()).toBe(false);
  });
});

describe('the key from the environment', () => {
  it('is found in the login-shell environment, trimmed, and reported as found only', () => {
    h.env = { OPENAI_API_KEY: `  ${ENV_KEY}\n` };
    const status = getVoiceKeyStatus();
    expect(status).toEqual({ enabled: true, key: 'found', keySource: SOURCE });
    expect(isVoiceKeyStatus(status)).toBe(true);
    expect(resolveVoiceKey()?.reveal()).toBe(ENV_KEY);
  });

  it.each([[{}], [{ OPENAI_API_KEY: '' }], [{ OPENAI_API_KEY: '   ' }]])('is missing when unset or blank (%j)', (env) => {
    h.env = env as Record<string, string>;
    expect(getVoiceKeyStatus()).toEqual({ enabled: true, key: 'missing', keySource: SOURCE });
    expect(resolveVoiceKey()).toBeNull();
  });
});

describe('Check again', () => {
  it('finds a key added after launch, for voice only, without touching the shared cache', async () => {
    expect(getVoiceKeyStatus().key).toBe('missing');
    h.fresh = { OPENAI_API_KEY: LATER_KEY };
    expect(await checkVoiceKeyAgain()).toEqual({ enabled: true, key: 'found', keySource: SOURCE });
    expect(resolveVoiceKey()?.reveal()).toBe(LATER_KEY);
    expect(getVoiceKeyStatus().key).toBe('found');
    // The shared, cached environment other features use is unchanged.
    expect(h.env).toEqual({});
  });

  it('notices a key that was removed after launch', async () => {
    h.env = { OPENAI_API_KEY: ENV_KEY };
    h.fresh = {};
    expect(await checkVoiceKeyAgain()).toEqual({ enabled: true, key: 'missing', keySource: SOURCE });
    expect(resolveVoiceKey()).toBeNull();
  });

  it('keeps what it knew when the shell cannot be read', async () => {
    h.env = { OPENAI_API_KEY: ENV_KEY };
    h.fresh = null;
    expect(await checkVoiceKeyAgain()).toEqual({ enabled: true, key: 'found', keySource: SOURCE });
    expect(resolveVoiceKey()?.reveal()).toBe(ENV_KEY);
  });

  it('logs found or missing, never the key', async () => {
    h.fresh = { OPENAI_API_KEY: LATER_KEY };
    await checkVoiceKeyAgain();
    expect(vi.mocked(appLog).mock.calls).toContainEqual(['voice:credentials', 'info', 'Voice key checked again', { meta: { key: 'found' } }]);
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('SENTINEL');
  });
});

describe('VoiceApiKey', () => {
  it('prints as [redacted] however it is logged or serialised', () => {
    const key = new VoiceApiKey(ENV_KEY);
    const carriers = [
      String(key),
      `${key}`,
      JSON.stringify({ key }),
      inspect(key),
      inspect({ nested: { key } }, { depth: 5 }),
      format('%s %o %O %j', key, key, { key }, { key }),
      new Error(`failed with ${key}`).message,
    ];
    for (const text of carriers) expect(text).not.toContain('ENVSENTINEL');
    expect(String(key)).toBe('[redacted]');
    expect(key.reveal()).toBe(ENV_KEY);
  });

  it('holds the value in a private field, so object walks and clones find nothing', () => {
    const key = new VoiceApiKey(ENV_KEY);
    expect(Object.keys(key)).toEqual([]);
    expect(Object.getOwnPropertyNames(key)).toEqual([]);
    expect(JSON.stringify(structuredClone({ key }))).not.toContain('ENVSENTINEL');
  });
});
