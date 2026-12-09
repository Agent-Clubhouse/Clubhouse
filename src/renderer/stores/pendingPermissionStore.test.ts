import { describe, it, expect, beforeEach, vi } from 'vitest';
import { usePendingPermissionStore, selectPendingForAgent } from './pendingPermissionStore';
import type { PendingPermissionInfo } from '../../shared/permission-types';

function makePermission(overrides?: Partial<PendingPermissionInfo>): PendingPermissionInfo {
  return {
    requestId: 'req-1',
    agentId: 'agent-1',
    toolName: 'Skill',
    createdAt: 1_000,
    timeoutMs: 110_000,
    ...overrides,
  };
}

describe('pendingPermissionStore', () => {
  let resolveSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    usePendingPermissionStore.setState({ byRequestId: {} });
    // The baseline preload mock uses plain functions, not spies.
    resolveSpy = vi.spyOn(window.clubhouse.agent, 'resolvePendingPermission');
  });

  it('gives a deliberate reselection a fresh nonce even after the target was cleared', () => {
    const target = { agentId: 'agent-1', requestId: 'req-b', source: 'queue' as const };
    usePendingPermissionStore.getState().selectTarget(target);
    const first = usePendingPermissionStore.getState().selectedTarget!.nonce;
    usePendingPermissionStore.getState().selectTarget(null);
    usePendingPermissionStore.getState().selectTarget(target);
    expect(usePendingPermissionStore.getState().selectedTarget!.nonce).toBeGreaterThan(first);
    usePendingPermissionStore.getState().selectTarget(null);
  });

  it('hydrate replaces the queue wholesale', () => {
    usePendingPermissionStore.getState().addPending(makePermission({ requestId: 'stale' }));

    usePendingPermissionStore.getState().hydrate([
      makePermission({ requestId: 'a' }),
      makePermission({ requestId: 'b' }),
    ]);

    expect(Object.keys(usePendingPermissionStore.getState().byRequestId).sort()).toEqual(['a', 'b']);
  });

  it('addPending and removePending track individual requests', () => {
    const store = usePendingPermissionStore.getState();
    store.addPending(makePermission({ requestId: 'a' }));
    store.addPending(makePermission({ requestId: 'b' }));

    usePendingPermissionStore.getState().removePending('a');

    expect(Object.keys(usePendingPermissionStore.getState().byRequestId)).toEqual(['b']);
  });

  it('removePending is a no-op for an unknown request', () => {
    usePendingPermissionStore.getState().addPending(makePermission({ requestId: 'a' }));
    const before = usePendingPermissionStore.getState().byRequestId;

    usePendingPermissionStore.getState().removePending('nope');

    expect(usePendingPermissionStore.getState().byRequestId).toBe(before);
  });

  it('clearForAgent drops only that agent’s requests', () => {
    const store = usePendingPermissionStore.getState();
    store.addPending(makePermission({ requestId: 'a', agentId: 'agent-1' }));
    store.addPending(makePermission({ requestId: 'b', agentId: 'agent-2' }));

    usePendingPermissionStore.getState().clearForAgent('agent-1');

    expect(Object.keys(usePendingPermissionStore.getState().byRequestId)).toEqual(['b']);
  });

  it('selectPendingForAgent filters by agent and orders oldest first', () => {
    const state = {
      byRequestId: {
        newer: makePermission({ requestId: 'newer', createdAt: 5_000 }),
        older: makePermission({ requestId: 'older', createdAt: 1_000 }),
        other: makePermission({ requestId: 'other', agentId: 'agent-2', createdAt: 2_000 }),
      },
    };

    expect(selectPendingForAgent(state, 'agent-1').map((p) => p.requestId)).toEqual(['older', 'newer']);
  });

  it('resolve forwards the decision to the main process', async () => {
    resolveSpy.mockResolvedValue({ status: 'resolved' });
    usePendingPermissionStore.getState().addPending(makePermission());

    const outcome = await usePendingPermissionStore.getState().resolve('agent-1', 'req-1', 'allow');

    expect(resolveSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'allow');
    expect(outcome).toEqual({ status: 'resolved' });
    expect(usePendingPermissionStore.getState().byRequestId['req-1']).toBeUndefined();
  });

  it('keeps remote prompts when local hydration finishes later and routes their answer only to their host', async () => {
    const permission = makePermission({ agentId: 'remote||sat||agent', requestId: 'remote||sat||request' });
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
    usePendingPermissionStore.getState().hydrateRemote('sat', [permission]);
    usePendingPermissionStore.getState().hydrate([makePermission()]);
    expect(usePendingPermissionStore.getState().byRequestId[permission.requestId]).toEqual(permission);

    await usePendingPermissionStore.getState().resolve(permission.agentId, permission.requestId, 'deny');

    expect(remote).toHaveBeenCalledWith('sat', 'agent', 'request', 'deny');
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(usePendingPermissionStore.getState().byRequestId['req-1']).toBeDefined();
  });

  it('refuses to send a request from another computer through the selected agent', async () => {
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission');
    await expect(usePendingPermissionStore.getState().resolve('remote||sat||agent', 'remote||other||request', 'allow'))
      .rejects.toThrow('different computer');
    expect(remote).not.toHaveBeenCalled();
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('clears the prompt and surfaces the reason when main refuses the decision', async () => {
    resolveSpy.mockResolvedValue({ status: 'rejected', reason: 'expired' });
    usePendingPermissionStore.getState().addPending(makePermission());

    const outcome = await usePendingPermissionStore.getState().resolve('agent-1', 'req-1', 'allow');

    expect(outcome).toEqual({ status: 'rejected', reason: 'expired' });
    // A refused decision means the request is gone or was never ours — either
    // way the dead prompt should not linger.
    expect(usePendingPermissionStore.getState().byRequestId['req-1']).toBeUndefined();
  });

  it('propagates a transport failure to the caller', async () => {
    resolveSpy.mockRejectedValue(new Error('ipc down'));
    usePendingPermissionStore.getState().addPending(makePermission());

    await expect(
      usePendingPermissionStore.getState().resolve('agent-1', 'req-1', 'allow'),
    ).rejects.toThrow('ipc down');

    // Still pending — nothing confirmed it was answered.
    expect(usePendingPermissionStore.getState().byRequestId['req-1']).toBeDefined();
  });

  it('refuses unreviewed truncated remote allow before IPC while allowing deny or reviewed digest (#5261)', async () => {
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockResolvedValue({ status: 'resolved' });
    const permission = makePermission({
      agentId: 'remote||sat||agent',
      requestId: 'remote||sat||trunc-1',
      toolInput: { command: 'preview...' },
      toolInputTruncated: { originalBytes: 2_000_000 },
    });
    usePendingPermissionStore.getState().hydrateRemote('sat', [permission]);

    await expect(
      usePendingPermissionStore.getState().resolve(permission.agentId, permission.requestId, 'allow'),
    ).rejects.toThrow('only a preview');
    await expect(
      usePendingPermissionStore.getState().resolve(permission.agentId, permission.requestId, 'allow', '   '),
    ).rejects.toThrow('only a preview');
    expect(remote).not.toHaveBeenCalled();
    expect(resolveSpy).not.toHaveBeenCalled();
    expect(usePendingPermissionStore.getState().byRequestId[permission.requestId]).toBeDefined();

    // Exact reviewed digest is forwarded to Annex.
    await expect(
      usePendingPermissionStore.getState().resolve(permission.agentId, permission.requestId, 'allow', 'sha256:exact'),
    ).resolves.toEqual({ status: 'resolved' });
    expect(remote).toHaveBeenCalledWith('sat', 'agent', 'trunc-1', 'allow', 'sha256:exact');

    // Deny without digest remains allowed on a truncated remote request.
    const denyPerm = makePermission({
      agentId: 'remote||sat||agent',
      requestId: 'remote||sat||trunc-2',
      toolInputTruncated: { originalBytes: 2_000_000 },
    });
    usePendingPermissionStore.getState().addPending(denyPerm);
    await expect(
      usePendingPermissionStore.getState().resolve(denyPerm.agentId, denyPerm.requestId, 'deny'),
    ).resolves.toEqual({ status: 'resolved' });
    expect(remote).toHaveBeenCalledWith('sat', 'agent', 'trunc-2', 'deny');
  });

  it('guards synchronously against same-tick duplicate resolve calls for the same request (#5261)', async () => {
    let finish!: (v: { status: 'resolved' }) => void;
    resolveSpy.mockImplementation(() => new Promise((r) => { finish = r; }));
    usePendingPermissionStore.getState().addPending(makePermission());

    const first = usePendingPermissionStore.getState().resolve('agent-1', 'req-1', 'allow');
    const second = usePendingPermissionStore.getState().resolve('agent-1', 'req-1', 'allow');

    expect(resolveSpy).toHaveBeenCalledTimes(1);
    await expect(second).resolves.toEqual({ status: 'rejected', reason: 'not_found' });
    finish({ status: 'resolved' });
    await expect(first).resolves.toEqual({ status: 'resolved' });
    expect(resolveSpy).toHaveBeenCalledTimes(1);
  });

  it('preserves in-flight deduplication and accepted-reply cleanup across same-content snapshot refreshes with createdAt drift (#5261)', async () => {
    let finish!: (v: { status: 'resolved' }) => void;
    const remote = vi.spyOn(window.clubhouse.annexClient, 'respondPermission').mockImplementation(
      () => new Promise((r) => { finish = r; }),
    );
    const v1 = makePermission({
      agentId: 'remote||sat||agent',
      requestId: 'remote||sat||refresh-1',
      toolName: 'Bash',
      toolInput: { command: 'echo ok' },
      createdAt: 1_000,
    });
    usePendingPermissionStore.getState().hydrateRemote('sat', [v1]);

    const first = usePendingPermissionStore.getState().resolve(v1.agentId, v1.requestId, 'allow');
    expect(remote).toHaveBeenCalledTimes(1);

    // Snapshot refresh replaces JS object and drifts receiver-derived createdAt while IPC is pending.
    usePendingPermissionStore.getState().hydrateRemote('sat', [{ ...v1, createdAt: 1_350 }]);

    // Second surface tapping the refreshed equivalent request must still hit the in-flight guard.
    const second = usePendingPermissionStore.getState().resolve(v1.agentId, v1.requestId, 'allow');
    await expect(second).resolves.toEqual({ status: 'rejected', reason: 'not_found' });
    expect(remote).toHaveBeenCalledTimes(1);

    // Accepted reply still cleans up the refreshed equivalent entry.
    finish({ status: 'resolved' });
    await expect(first).resolves.toEqual({ status: 'resolved' });
    expect(usePendingPermissionStore.getState().byRequestId[v1.requestId]).toBeUndefined();
  });

  it('does not delete a genuinely changed replacement when an older in-flight IPC completes (#5261)', async () => {
    let finishOld!: (v: { status: 'resolved' }) => void;
    resolveSpy.mockImplementationOnce(() => new Promise((r) => { finishOld = r; }));
    resolveSpy.mockResolvedValueOnce({ status: 'resolved' });

    const oldReq = makePermission({ requestId: 'req-replace', toolInput: { command: 'old-cmd' }, createdAt: 1_000 });
    usePendingPermissionStore.getState().addPending(oldReq);

    const oldCall = usePendingPermissionStore.getState().resolve('agent-1', 'req-replace', 'allow');
    expect(resolveSpy).toHaveBeenCalledTimes(1);

    // Genuinely changed replacement reuses req-replace while old IPC is still pending.
    const replacement = makePermission({ requestId: 'req-replace', toolInput: { command: 'new-cmd' }, createdAt: 2_000 });
    usePendingPermissionStore.getState().addPending(replacement);

    finishOld({ status: 'resolved' });
    await expect(oldCall).resolves.toEqual({ status: 'resolved' });

    // Replacement survives old completion and can be resolved on its own.
    expect(usePendingPermissionStore.getState().byRequestId['req-replace']).toEqual(replacement);
    await expect(usePendingPermissionStore.getState().resolve('agent-1', 'req-replace', 'allow')).resolves.toEqual({ status: 'resolved' });
    expect(resolveSpy).toHaveBeenCalledTimes(2);
    expect(usePendingPermissionStore.getState().byRequestId['req-replace']).toBeUndefined();
  });
});
