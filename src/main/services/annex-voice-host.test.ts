import { beforeEach, describe, expect, it, vi } from 'vitest';
import { deferredVoid } from '../../../test/deferred';
import type { AnnexVoiceBrokerDeps } from './annex-voice-broker';
import type { AnnexVoiceLifecycleTarget } from './annex-voice-lifecycle';

const { broker, create, register, callLog, displayName, dispatcherId, log } = vi.hoisted(() => {
  const broker = {
    onSuspend: vi.fn(async () => {}),
    recheck: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    onDeviceRevoked: vi.fn<(id: string) => Promise<void>>(async () => {}),
  };
  return {
    broker,
    create: vi.fn<(deps: AnnexVoiceBrokerDeps) => typeof broker>(),
    register: vi.fn<(hooks: AnnexVoiceLifecycleTarget) => void>(),
    callLog: vi.fn(),
    displayName: vi.fn(),
    dispatcherId: vi.fn(),
    log: vi.fn(),
  };
});

vi.mock('./annex-voice-broker', () => ({ createAnnexVoiceBroker: create }));
vi.mock('./annex-voice-lifecycle', () => ({ registerAnnexVoiceLifecycle: register }));
vi.mock('./dispatcher/voice-broker-call-log', () => ({ createBrokerCallLog: callLog }));
vi.mock('./dispatcher/dispatcher-service', () => ({ dispatcherDisplayName: displayName, getDispatcherAgentId: dispatcherId }));
vi.mock('./log-service', () => ({ appLog: log }));

const deps = { authorize: vi.fn(), emit: vi.fn() };

describe('Annex voice host', () => {
  beforeEach(() => {
    vi.resetModules();
    create.mockReturnValue(broker);
  });

  it('can inspect and revoke before first use without starting voice or logging', async () => {
    const host = await import('./annex-voice-host');
    expect(host.existingAnnexVoiceBroker()).toBeNull();
    await expect(host.voiceDeviceRevoked('phone')).resolves.toBeUndefined();
    expect(create).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
    expect(callLog).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('shares the first broker, call log and pairing callbacks, with live Dispatcher identity and redaction', async () => {
    const host = await import('./annex-voice-host');
    const journal = { begin: vi.fn() };
    callLog.mockReturnValue(journal);
    expect(host.annexVoiceBroker(deps)).toBe(broker);
    expect(host.existingAnnexVoiceBroker()).toBe(broker);
    expect(host.annexVoiceBroker({ authorize: vi.fn(), emit: vi.fn() })).toBe(broker);
    expect(create).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    expect(callLog).toHaveBeenCalledTimes(1);

    const [options] = create.mock.calls[0];
    expect(options).toMatchObject(deps);
    expect(options.callLog).toBe(journal);
    expect(options.dispatcherId).toBe(dispatcherId);
    displayName.mockReturnValueOnce('Robin').mockReturnValueOnce('Sam');
    expect(options.dispatcherName()).toBe('Robin');
    expect(options.dispatcherName()).toBe('Sam');
    expect(displayName).toHaveBeenCalledWith();
    expect(options.redact('offer a=ice-pwd:private')).toBe('offer a=ice-pwd:<redacted>');
  });

  it('honors injected overrides of every host default', async () => {
    const { annexVoiceBroker } = await import('./annex-voice-host');
    const overrides = {
      ...deps, dispatcherName: vi.fn(), dispatcherId: vi.fn(), redact: vi.fn(),
      callLog: { begin: vi.fn(), append: vi.fn(), finish: vi.fn(), record: vi.fn(), turns: vi.fn() },
    };
    annexVoiceBroker(overrides);
    expect(create).toHaveBeenCalledWith(overrides);
  });

  it('forwards device and lifecycle events and waits for shutdown without warnings', async () => {
    const host = await import('./annex-voice-host');
    host.annexVoiceBroker(deps);
    const [hooks] = register.mock.calls[0];
    await hooks.onSuspend();
    expect(broker.onSuspend).toHaveBeenCalledTimes(1);
    await hooks.recheck();
    expect(broker.recheck).toHaveBeenCalledTimes(1);
    await host.voiceDeviceRevoked('tablet');
    expect(broker.onDeviceRevoked).toHaveBeenCalledExactlyOnceWith('tablet');

    const closing = deferredVoid();
    broker.dispose.mockReturnValue(closing.promise);
    let done = false;
    const quit = hooks.dispose().then(() => { done = true; });
    await Promise.resolve();
    expect(broker.dispose).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    closing.resolve();
    await quit;
    expect(log).not.toHaveBeenCalled();
  });

  it('contains failures and logs only the operation and error kind, never call contents', async () => {
    const host = await import('./annex-voice-host');
    host.annexVoiceBroker(deps);
    const [hooks] = register.mock.calls[0];
    broker.onSuspend.mockRejectedValue(new TypeError('private transcript'));
    broker.recheck.mockRejectedValue('private offer');
    broker.onDeviceRevoked.mockRejectedValue({ message: 'private answer' });
    broker.dispose.mockRejectedValue(new RangeError('private turn'));

    await expect(hooks.onSuspend()).resolves.toBeUndefined();
    await expect(hooks.recheck()).resolves.toBeUndefined();
    await expect(host.voiceDeviceRevoked('phone')).resolves.toBeUndefined();
    await expect(hooks.dispose()).resolves.toBeUndefined();
    expect(log.mock.calls).toStrictEqual([
      ['core:annex', 'warn', 'Voice broker suspend failed', { meta: { errorType: 'TypeError' } }],
      ['core:annex', 'warn', 'Voice broker recheck failed', { meta: { errorType: 'string' } }],
      ['core:annex', 'warn', 'Voice broker revoke failed', { meta: { errorType: 'object' } }],
      ['core:annex', 'warn', 'Voice broker dispose failed', { meta: { errorType: 'RangeError' } }],
    ]);
  });
});
