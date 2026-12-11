import { describe, expect, it, vi } from 'vitest';

const flags = vi.hoisted(() => ({ value: {} as Record<string, boolean> }));
vi.mock('../../experimental-settings', () => ({ getSettings: () => flags.value }));

import { VOICE_DISPATCHER_FLAG } from '../../../../shared/voice';
import { VOICE_GROUP_CALLS_FLAG } from '../../../../shared/voice-group';
import { isVoiceGroupCallsEnabled } from './group-call-flag';

describe('isVoiceGroupCallsEnabled', () => {
  it.each([
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [true, true, true],
  ])('voice %s, group calls %s → %s', (voice, group, expected) => {
    flags.value = { [VOICE_DISPATCHER_FLAG]: voice, [VOICE_GROUP_CALLS_FLAG]: group };
    expect(isVoiceGroupCallsEnabled()).toBe(expected);
  });

  it('is off when nothing was ever saved', () => {
    flags.value = {};
    expect(isVoiceGroupCallsEnabled()).toBe(false);
  });

  it('needs only its own switch once voice graduated (v1.0): voice missing reads on, saved false off', () => {
    flags.value = { [VOICE_GROUP_CALLS_FLAG]: true };
    expect(isVoiceGroupCallsEnabled()).toBe(true);
    flags.value = { [VOICE_DISPATCHER_FLAG]: false, [VOICE_GROUP_CALLS_FLAG]: true };
    expect(isVoiceGroupCallsEnabled()).toBe(false);
  });
});
