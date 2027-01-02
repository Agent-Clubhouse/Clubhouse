import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { explainRejection, usePermissionDecision } from './queuePermissionReview';
import { usePendingPermissionStore } from '../../stores/pendingPermissionStore';
import { tel } from '../../telemetry';
import type {
  PendingPermissionInfo,
  PermissionResolveOutcome,
  PermissionResolveRejection,
} from '../../../shared/permission-types';

function makePermission(overrides?: Partial<PendingPermissionInfo>): PendingPermissionInfo {
  return {
    requestId: 'req-1',
    agentId: 'agent-1',
    toolName: 'Bash',
    toolInput: { command: 'npm test' },
    createdAt: 1_700_000_000_000,
    timeoutMs: 110_000,
    ...overrides,
  };
}

function makeRemotePermission(overrides?: Partial<PendingPermissionInfo>): PendingPermissionInfo {
  return makePermission({
    agentId: 'remote||sat-1||agent-1',
    requestId: 'remote||sat-1||req-1',
    toolName: 'Bash',
    toolInput: { command: 'preview-cmd' },
    toolInputTruncated: { originalBytes: 2_000_000 },
    ...overrides,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('explainRejection', () => {
  it.each<[PermissionResolveRejection, string]>([
    ['expired', 'That request timed out before the decision was sent — the agent will ask again.'],
    ['not_found', 'That request was already answered.'],
    ['agent_mismatch', 'That request belongs to a different agent and was not applied.'],
    ['unknown_agent', 'This agent is no longer running.'],
    ['invalid_decision', 'The decision could not be sent.'],
  ])('returns the expected message for %s', (reason, expected) => {
    expect(explainRejection(reason)).toBe(expected);
  });
});

describe('usePermissionDecision', () => {
  let resolveLocalSpy: ReturnType<typeof vi.spyOn>;
  let respondRemoteSpy: ReturnType<typeof vi.spyOn>;
  let chatPageSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    usePendingPermissionStore.setState({ byRequestId: {}, selectedTarget: null });
    resolveLocalSpy = vi
      .spyOn(window.clubhouse.agent, 'resolvePendingPermission')
      .mockResolvedValue({ status: 'resolved' });
    respondRemoteSpy = vi
      .spyOn(window.clubhouse.annexClient, 'respondPermission')
      .mockResolvedValue({ status: 'resolved' });
    chatPageSpy = vi
      .spyOn(window.clubhouse.annexClient, 'chatPage')
      .mockResolvedValue({});
  });

  function seed(permission: PendingPermissionInfo): void {
    usePendingPermissionStore.getState().addPending(permission);
  }

  describe('local permission resolution and lifecycle', () => {
    it('returns idle defaults and ignores decide when permission is undefined', async () => {
      const { result } = renderHook(() => usePermissionDecision('agent-1', undefined));

      expect(result.current.busy).toBe(false);
      expect(result.current.displayedError).toBeNull();
      expect(result.current.needsFullReview).toBe(false);
      expect(result.current.reviewed).toBeNull();
      expect(result.current.expanded).toBe(false);

      await act(async () => {
        await result.current.decide('allow');
        await result.current.decide('deny');
      });

      expect(resolveLocalSpy).not.toHaveBeenCalled();
      expect(respondRemoteSpy).not.toHaveBeenCalled();
      expect(result.current.displayedError).toBeNull();
    });

    it('resolves a local permission with allow and toggles busy around IPC', async () => {
      const gate = deferred<PermissionResolveOutcome>();
      resolveLocalSpy.mockReturnValueOnce(gate.promise);
      const perm = makePermission();
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision('agent-1', perm));

      let pendingDecision!: Promise<void>;
      act(() => {
        pendingDecision = result.current.decide('allow');
      });

      expect(result.current.busy).toBe(true);
      expect(resolveLocalSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'allow');

      await act(async () => {
        gate.resolve({ status: 'resolved' });
        await pendingDecision;
      });

      expect(result.current.busy).toBe(false);
      expect(result.current.displayedError).toBeNull();
      expect(usePendingPermissionStore.getState().byRequestId['req-1']).toBeUndefined();
      expect(chatPageSpy).not.toHaveBeenCalled();
      expect(respondRemoteSpy).not.toHaveBeenCalled();
    });

    it('resolves a local permission with deny', async () => {
      const perm = makePermission();
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision('agent-1', perm));

      await act(async () => {
        await result.current.decide('deny');
      });

      expect(resolveLocalSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'deny');
      expect(usePendingPermissionStore.getState().byRequestId['req-1']).toBeUndefined();
    });

    it('does not require remote full review for a local permission even if toolInputTruncated is set', async () => {
      const perm = makePermission({ toolInputTruncated: { originalBytes: 1_500_000 } });
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision('agent-1', perm));

      expect(result.current.needsFullReview).toBe(false);
      expect(chatPageSpy).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(resolveLocalSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'allow');
    });
  });

  describe('click-time revalidation and security checks', () => {
    it('rejects when the request disappeared from the store before click (expired or already answered)', async () => {
      const perm = makePermission();
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision('agent-1', perm));

      act(() => {
        usePendingPermissionStore.getState().removePending(perm.requestId);
      });

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(resolveLocalSpy).not.toHaveBeenCalled();
      expect(result.current.displayedError).toBe('That request was already answered.');
    });

    it('rejects when the live store entry belongs to a different agent', async () => {
      const perm = makePermission({ requestId: 'req-shared', agentId: 'agent-1' });
      seed({ ...perm, agentId: 'agent-2' });

      const { result } = renderHook(() => usePermissionDecision('agent-1', perm));

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(resolveLocalSpy).not.toHaveBeenCalled();
      expect(result.current.displayedError).toBe('That request belongs to a different agent and was not applied.');
    });

    it('rejects cross-computer route mismatches (local agent with remote request, remote agent with local request, and cross-satellite)', async () => {
      const cases: Array<{ agentId: string; requestId: string }> = [
        { agentId: 'agent-1', requestId: 'remote||sat-1||req-1' },
        { agentId: 'remote||sat-1||agent-1', requestId: 'req-1' },
        { agentId: 'remote||sat-1||agent-1', requestId: 'remote||sat-2||req-1' },
      ];

      for (const { agentId, requestId } of cases) {
        usePendingPermissionStore.setState({ byRequestId: {} });
        const perm = makePermission({ agentId, requestId });
        seed(perm);

        const { result, unmount } = renderHook(() => usePermissionDecision(agentId, perm));

        await act(async () => {
          await result.current.decide('allow');
        });

        expect(resolveLocalSpy).not.toHaveBeenCalled();
        expect(respondRemoteSpy).not.toHaveBeenCalled();
        expect(result.current.displayedError).toBe('That request belongs to a different computer.');
        unmount();
      }
    });

    it('rejects chat-linked requests when requireUnlinked is true, and allows them when false', async () => {
      const linked = makePermission({ chatRequestId: 'chat-req-9' });
      seed(linked);

      const { result: unlinkedHook } = renderHook(() =>
        usePermissionDecision('agent-1', linked, { requireUnlinked: true }),
      );

      await act(async () => {
        await unlinkedHook.current.decide('allow');
      });

      expect(resolveLocalSpy).not.toHaveBeenCalled();
      expect(unlinkedHook.current.displayedError).toBe(
        'This request is linked to chat. Answer it from the chat prompt instead.',
      );

      const { result: defaultHook } = renderHook(() => usePermissionDecision('agent-1', linked));

      await act(async () => {
        await defaultHook.current.decide('allow');
      });

      expect(resolveLocalSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'allow');
      expect(defaultHook.current.displayedError).toBeNull();
    });

    it('rejects when live request content changes in the store before the rendered prop updates', async () => {
      const original = makePermission({ toolInput: { command: 'echo safe' } });
      seed(original);

      const { result } = renderHook(() => usePermissionDecision('agent-1', original));

      act(() => {
        usePendingPermissionStore.getState().addPending({
          ...original,
          toolInput: { command: 'rm -rf /tmp/changed' },
        });
      });

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(resolveLocalSpy).not.toHaveBeenCalled();
      expect(result.current.displayedError).toBe(
        'This request changed before your decision was sent. Review the updated request before continuing.',
      );
    });

    it('rejects when chatRequestId is added to the live entry before click (logical ID changes)', async () => {
      const original = makePermission();
      seed(original);

      const { result } = renderHook(() => usePermissionDecision('agent-1', original));

      act(() => {
        usePendingPermissionStore.getState().addPending({
          ...original,
          chatRequestId: 'chat-late-1',
        });
      });

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(resolveLocalSpy).not.toHaveBeenCalled();
      expect(result.current.displayedError).toContain('changed before your decision was sent');
    });

    it('allows resolution when only receiver timing fields (createdAt, timeoutMs) drifted in the live store', async () => {
      const original = makePermission({ createdAt: 1_000, timeoutMs: 110_000 });
      seed(original);

      const { result } = renderHook(() => usePermissionDecision('agent-1', original));

      act(() => {
        usePendingPermissionStore.getState().addPending({
          ...original,
          createdAt: 1_750,
          timeoutMs: 109_250,
        });
      });

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(resolveLocalSpy).toHaveBeenCalledWith('agent-1', 'req-1', 'allow');
      expect(result.current.displayedError).toBeNull();
    });
  });

  describe('concurrency, deduplication, refusals, and error recovery', () => {
    it('suppresses concurrent same-tick decide calls and duplicate calls while busy', async () => {
      const gate = deferred<PermissionResolveOutcome>();
      resolveLocalSpy.mockReturnValueOnce(gate.promise);
      const perm = makePermission();
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision('agent-1', perm));

      let p1!: Promise<void>;
      let p2!: Promise<void>;
      act(() => {
        p1 = result.current.decide('allow');
        p2 = result.current.decide('deny');
      });

      // Also blocked after busy state has re-rendered.
      let p3!: Promise<void>;
      act(() => {
        p3 = result.current.decide('allow');
      });

      expect(resolveLocalSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        gate.resolve({ status: 'resolved' });
        await Promise.all([p1, p2, p3]);
      });

      expect(result.current.busy).toBe(false);
    });

    it('surfaces every store rejection reason and keeps the error visible when permission clears to undefined', async () => {
      resolveLocalSpy.mockResolvedValueOnce({ status: 'rejected', reason: 'expired' });
      const perm = makePermission();
      seed(perm);

      const { result, rerender } = renderHook(
        ({ p }: { p: PendingPermissionInfo | undefined }) => usePermissionDecision('agent-1', p),
        { initialProps: { p: perm as PendingPermissionInfo | undefined } },
      );

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(result.current.displayedError).toBe(explainRejection('expired'));

      // Clearing permission to undefined preserves the refusal explanation.
      rerender({ p: undefined });
      expect(result.current.displayedError).toBe(explainRejection('expired'));

      // A new genuinely different permission resets error and busy cleanly.
      const next = makePermission({ requestId: 'req-2', toolName: 'Read', toolInput: { file_path: 'a.ts' } });
      seed(next);
      rerender({ p: next });
      expect(result.current.displayedError).toBeNull();
      expect(result.current.busy).toBe(false);
    });

    it('reports local transport exceptions to telemetry, shows generic message, and allows retry', async () => {
      const telSpy = vi.spyOn(tel, 'exception').mockImplementation(() => {});
      const boom = new Error('raw ipc stack detail');
      resolveLocalSpy
        .mockRejectedValueOnce(boom)
        .mockResolvedValueOnce({ status: 'resolved' });
      const perm = makePermission();
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision('agent-1', perm));

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(telSpy).toHaveBeenCalledWith(boom, { handled: true });
      expect(result.current.displayedError).toBe('Could not reach the agent to send that decision.');
      expect(result.current.busy).toBe(false);

      // Retry after transient failure clears the error and succeeds.
      await act(async () => {
        await result.current.decide('allow');
      });

      expect(resolveLocalSpy).toHaveBeenCalledTimes(2);
      expect(result.current.displayedError).toBeNull();
      expect(usePendingPermissionStore.getState().byRequestId['req-1']).toBeUndefined();
    });

    it('surfaces Error.message for remote agent failures and falls back for non-Error throws', async () => {
      const telSpy = vi.spyOn(tel, 'exception').mockImplementation(() => {});
      const perm = makeRemotePermission({ toolInputTruncated: undefined });
      seed(perm);

      respondRemoteSpy
        .mockRejectedValueOnce(new Error('Satellite refused preview approval'))
        .mockRejectedValueOnce('plain-string-error');

      const { result } = renderHook(() => usePermissionDecision(perm.agentId, perm));

      await act(async () => {
        await result.current.decide('allow');
      });
      expect(telSpy).toHaveBeenCalledTimes(1);
      expect(result.current.displayedError).toBe('Satellite refused preview approval');

      await act(async () => {
        await result.current.decide('allow');
      });
      expect(telSpy).toHaveBeenCalledTimes(2);
      expect(result.current.displayedError).toBe('Could not reach the agent to send that decision.');
    });
  });

  describe('remote truncated full-preview review and digest verification', () => {
    it('does not fetch full preview for non-truncated remote permissions and resolves without digest', async () => {
      const perm = makeRemotePermission({ toolInputTruncated: undefined });
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision(perm.agentId, perm));

      expect(result.current.needsFullReview).toBe(false);
      expect(chatPageSpy).not.toHaveBeenCalled();

      await act(async () => {
        await result.current.decide('allow');
      });

      expect(respondRemoteSpy).toHaveBeenCalledWith('sat-1', 'agent-1', 'req-1', 'allow');
    });

    it('fetches complete preview, blocks allow until reviewed, allows deny before review, and passes digest after review', async () => {
      const fetchGate = deferred<unknown>();
      chatPageSpy.mockReturnValueOnce(fetchGate.promise);
      const perm = makeRemotePermission();
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision(perm.agentId, perm));

      expect(result.current.needsFullReview).toBe(true);
      expect(result.current.reviewed).toBeNull();
      expect(chatPageSpy).toHaveBeenCalledWith('sat-1', 'agent-1', { permissionRequestId: 'req-1' });

      // Approving before the full preview arrives is blocked locally.
      await act(async () => {
        await result.current.decide('allow');
      });
      expect(respondRemoteSpy).not.toHaveBeenCalled();
      expect(result.current.displayedError).toBe(
        'This remote request is only a preview. Review the complete request before approving.',
      );

      // Complete preview arrives.
      await act(async () => {
        fetchGate.resolve({
          request: {
            ...perm,
            agentId: 'agent-1',
            requestId: 'req-1',
            toolInput: { command: 'full-remote-command' },
          },
          digest: 'sha256:verified-1',
        });
        await Promise.resolve();
      });

      await waitFor(() => expect(result.current.reviewed).not.toBeNull());
      expect(result.current.reviewed?.input).toEqual({ command: 'full-remote-command' });
      expect(result.current.reviewed?.digest).toBe('sha256:verified-1');
      expect(result.current.reviewed?.originalBytes).toBe(2_000_000);

      // Expand/collapse toggle works cleanly.
      act(() => {
        result.current.setExpanded(true);
      });
      expect(result.current.expanded).toBe(true);
      act(() => {
        result.current.setExpanded(false);
      });
      expect(result.current.expanded).toBe(false);

      // Approving now forwards the verified digest and clears the earlier preview error.
      await act(async () => {
        await result.current.decide('allow');
      });
      expect(respondRemoteSpy).toHaveBeenCalledWith('sat-1', 'agent-1', 'req-1', 'allow', 'sha256:verified-1');
      expect(result.current.displayedError).toBeNull();
    });

    it('allows denying a truncated remote request even when full preview has not loaded or failed', async () => {
      chatPageSpy.mockRejectedValueOnce(new Error('network timeout'));
      const perm = makeRemotePermission();
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision(perm.agentId, perm));

      await waitFor(() => {
        expect(result.current.displayedError).toBe(
          'Could not load the complete request. Reopen the agent to try again.',
        );
      });
      expect(result.current.reviewed).toBeNull();

      await act(async () => {
        await result.current.decide('deny');
      });

      expect(respondRemoteSpy).toHaveBeenCalledWith('sat-1', 'agent-1', 'req-1', 'deny');
    });

    it('forwards the verified digest on deny when full preview has already loaded', async () => {
      const perm = makeRemotePermission();
      seed(perm);
      chatPageSpy.mockResolvedValueOnce({
        request: {
          agentId: 'agent-1',
          requestId: 'req-1',
          toolName: 'Bash',
          toolInput: undefined,
          createdAt: perm.createdAt,
          timeoutMs: perm.timeoutMs,
        },
        digest: 'sha256:deny-digest',
      });

      const { result } = renderHook(() => usePermissionDecision(perm.agentId, perm));

      await waitFor(() => expect(result.current.reviewed).not.toBeNull());
      // Missing toolInput defaults to an empty object.
      expect(result.current.reviewed?.input).toEqual({});

      await act(async () => {
        await result.current.decide('deny');
      });

      expect(respondRemoteSpy).toHaveBeenCalledWith('sat-1', 'agent-1', 'req-1', 'deny', 'sha256:deny-digest');
    });

    it('accepts full preview when response omits toolName (undefined), but rejects malformed or mismatched payloads', async () => {
      const perm = makeRemotePermission();
      seed(perm);

      // Omitted toolName is accepted.
      chatPageSpy.mockResolvedValueOnce({
        request: { agentId: 'agent-1', requestId: 'req-1', toolInput: { command: 'ok' } },
        digest: 'sha256:no-toolname',
      });
      const { result: okHook, unmount: unmountOk } = renderHook(() => usePermissionDecision(perm.agentId, perm));
      await waitFor(() => expect(okHook.current.reviewed?.digest).toBe('sha256:no-toolname'));
      unmountOk();

      // Every invalid response shape produces reviewError and keeps reviewed null.
      const invalidPayloads: unknown[] = [
        { digest: 'sha256:missing-request' },
        { request: { agentId: 'agent-1', requestId: 'wrong-req', toolName: 'Bash' }, digest: 'sha256:x' },
        { request: { agentId: 'wrong-agent', requestId: 'req-1', toolName: 'Bash' }, digest: 'sha256:x' },
        { request: { agentId: 'agent-1', requestId: 'req-1', toolName: 'Edit' }, digest: 'sha256:x' },
        { request: { agentId: 'agent-1', requestId: 'req-1', toolName: 'Bash' }, digest: '   ' },
        { request: { agentId: 'agent-1', requestId: 'req-1', toolName: 'Bash' }, digest: 12345 },
      ];

      for (const payload of invalidPayloads) {
        chatPageSpy.mockResolvedValueOnce(payload);
        const { result, unmount } = renderHook(() => usePermissionDecision(perm.agentId, perm));
        await waitFor(() => {
          expect(result.current.displayedError).toBe(
            'Could not load the complete request. Reopen the agent to try again.',
          );
        });
        expect(result.current.reviewed).toBeNull();
        unmount();
      }
    });

    it('rejects full preview if the live store entry vanished or mutated while chatPage was in flight', async () => {
      const gate = deferred<unknown>();
      chatPageSpy.mockReturnValueOnce(gate.promise);
      const perm = makeRemotePermission();
      seed(perm);

      const { result } = renderHook(() => usePermissionDecision(perm.agentId, perm));

      // Mutate the live store entry before the preview response returns.
      act(() => {
        usePendingPermissionStore.getState().addPending({
          ...perm,
          toolInput: { command: 'mutated-preview' },
        });
      });

      await act(async () => {
        gate.resolve({
          request: { ...perm, agentId: 'agent-1', requestId: 'req-1', toolInput: { command: 'stale-full' } },
          digest: 'sha256:stale',
        });
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(result.current.displayedError).toBe(
          'Could not load the complete request. Reopen the agent to try again.',
        );
      });
      expect(result.current.reviewed).toBeNull();
    });

    it('skips chatPage for malformed or cross-satellite namespaced IDs', () => {
      const malformedCases = [
        makeRemotePermission({ agentId: 'remote||missing-agent-sep', requestId: 'remote||sat-1||req-1' }),
        makeRemotePermission({ agentId: 'remote||sat-1||agent-1', requestId: 'remote||sat-2||req-1' }),
        makeRemotePermission({ agentId: 'remote||sat-1||agent-1', requestId: 'plain-local-id' }),
      ];

      for (const perm of malformedCases) {
        usePendingPermissionStore.setState({ byRequestId: {} });
        seed(perm);
        const { result, unmount } = renderHook(() => usePermissionDecision(perm.agentId, perm));
        expect(chatPageSpy).not.toHaveBeenCalled();
        expect(result.current.reviewed).toBeNull();
        unmount();
      }
    });

    it('retains reviewed preview and expanded state across same-content snapshot refreshes with createdAt drift', async () => {
      const perm = makeRemotePermission({ createdAt: 1_000, timeoutMs: 110_000 });
      seed(perm);
      chatPageSpy.mockResolvedValueOnce({
        request: { ...perm, agentId: 'agent-1', requestId: 'req-1', toolInput: { command: 'full-stable' } },
        digest: 'sha256:stable',
      });

      const { result, rerender } = renderHook(
        ({ p }: { p: PendingPermissionInfo }) => usePermissionDecision(p.agentId, p),
        { initialProps: { p: perm } },
      );

      await waitFor(() => expect(result.current.reviewed?.digest).toBe('sha256:stable'));
      act(() => {
        result.current.setExpanded(true);
      });

      // Snapshot refresh creates a new object with drifted createdAt/timeoutMs.
      const refreshed = { ...perm, createdAt: 2_500, timeoutMs: 108_500 };
      act(() => {
        usePendingPermissionStore.getState().hydrateRemote('sat-1', [refreshed]);
      });
      rerender({ p: refreshed });

      expect(chatPageSpy).toHaveBeenCalledTimes(1);
      expect(result.current.reviewed?.digest).toBe('sha256:stable');
      expect(result.current.expanded).toBe(true);
    });

    it('fences stale preview responses and resets state when switching agents or requests', async () => {
      const firstFetch = deferred<unknown>();
      const secondFetch = deferred<unknown>();
      chatPageSpy
        .mockReturnValueOnce(firstFetch.promise)
        .mockReturnValueOnce(secondFetch.promise);

      const agent1Perm = makeRemotePermission({
        agentId: 'remote||sat-1||agent-1',
        requestId: 'remote||sat-1||req-a',
      });
      const agent2Perm = makeRemotePermission({
        agentId: 'remote||sat-1||agent-2',
        requestId: 'remote||sat-1||req-b',
        toolInput: { command: 'agent-2-preview' },
      });
      seed(agent1Perm);
      seed(agent2Perm);

      const { result, rerender } = renderHook(
        ({ agentId, perm }: { agentId: string; perm: PendingPermissionInfo }) =>
          usePermissionDecision(agentId, perm),
        { initialProps: { agentId: agent1Perm.agentId, perm: agent1Perm } },
      );

      expect(chatPageSpy).toHaveBeenCalledTimes(1);

      // Switch to agent-2 before agent-1's preview resolves.
      rerender({ agentId: agent2Perm.agentId, perm: agent2Perm });
      expect(chatPageSpy).toHaveBeenCalledTimes(2);
      expect(result.current.reviewed).toBeNull();
      expect(result.current.expanded).toBe(false);

      // agent-2's preview resolves first.
      await act(async () => {
        secondFetch.resolve({
          request: { ...agent2Perm, agentId: 'agent-2', requestId: 'req-b', toolInput: { command: 'agent-2-full' } },
          digest: 'sha256:agent-2',
        });
        await Promise.resolve();
      });
      await waitFor(() => expect(result.current.reviewed?.digest).toBe('sha256:agent-2'));

      // Stale agent-1 preview resolves late — must NOT overwrite agent-2's review.
      await act(async () => {
        firstFetch.resolve({
          request: { ...agent1Perm, agentId: 'agent-1', requestId: 'req-a', toolInput: { command: 'stale-agent-1' } },
          digest: 'sha256:stale-agent-1',
        });
        await Promise.resolve();
      });

      expect(result.current.reviewed?.digest).toBe('sha256:agent-2');
      expect(result.current.reviewed?.input).toEqual({ command: 'agent-2-full' });
      expect(result.current.displayedError).toBeNull();
    });

    it('ignores late chatPage settlements after unmount without throwing', async () => {
      const gate = deferred<unknown>();
      chatPageSpy.mockReturnValueOnce(gate.promise);
      const perm = makeRemotePermission();
      seed(perm);

      const { unmount } = renderHook(() => usePermissionDecision(perm.agentId, perm));
      unmount();

      await act(async () => {
        gate.reject(new Error('late failure after unmount'));
        await Promise.resolve();
      });

      expect(chatPageSpy).toHaveBeenCalledTimes(1);
    });
  });
});
