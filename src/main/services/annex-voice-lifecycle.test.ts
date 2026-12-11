import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  _resetAnnexVoiceLifecycleForTesting, annexVoiceQuitting, recheckAnnexVoice, registerAnnexVoiceLifecycle, stopAnnexVoice, suspendAnnexVoice,
} from './annex-voice-lifecycle';

function target() {
  return { onSuspend: vi.fn(async () => undefined), recheck: vi.fn(async () => undefined), dispose: vi.fn(async () => undefined) };
}

beforeEach(() => _resetAnnexVoiceLifecycleForTesting());

describe('annex voice lifecycle', () => {
  it('before any broker, every hook resolves and does nothing', async () => {
    await expect(suspendAnnexVoice()).resolves.toBeUndefined();
    await expect(recheckAnnexVoice()).resolves.toBeUndefined();
    await expect(stopAnnexVoice()).resolves.toBeUndefined();
  });

  it('hooks reach the registered broker, and quit is awaited', async () => {
    const t = target();
    let finish!: () => void;
    t.dispose.mockReturnValueOnce(new Promise<undefined>((resolve) => { finish = () => resolve(undefined); }));
    registerAnnexVoiceLifecycle(t);
    await suspendAnnexVoice();
    await recheckAnnexVoice();
    expect(t.onSuspend).toHaveBeenCalledTimes(1);
    expect(t.recheck).toHaveBeenCalledTimes(1);
    let stopped = false;
    const stop = stopAnnexVoice().then(() => { stopped = true; });
    await Promise.resolve();
    expect(stopped).toBe(false);
    finish();
    await stop;
    expect(t.dispose).toHaveBeenCalledTimes(1);
  });

  it('a broker made after quit began is disposed at once', async () => {
    await stopAnnexVoice();
    expect(annexVoiceQuitting()).toBe(true);
    const t = target();
    registerAnnexVoiceLifecycle(t);
    expect(t.dispose).toHaveBeenCalledTimes(1);
  });
});
