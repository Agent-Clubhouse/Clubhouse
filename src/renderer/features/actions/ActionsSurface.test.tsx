import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionDryRunReport, ActionInput, ActionOwnerUsage, ActionRun, ActionView } from '../../../shared/actions';
import type { RemoteActionReceipt, RemoteActionsCatalog, RemoteActionView } from '../../../shared/remote-actions';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteActionsSurface, useActionsApi, useActionsHost, type ActionsApi } from './ActionsSurface';

const sampleInput: ActionInput = {
  name: 'Morning ping',
  trigger: { kind: 'schedule', preset: 'daily', cron: '0 9 * * *', missed: 'skip' },
  steps: [{ kind: 'notify', text: 'Good morning' }],
};

function makeRemoteAction(overrides: Partial<RemoteActionView> = {}): RemoteActionView {
  return {
    id: 'act-1',
    name: 'Host digest',
    revision: 'a'.repeat(64),
    trigger: { kind: 'schedule', preset: 'daily', cron: '0 9 * * *', missed: 'skip' },
    steps: [{ kind: 'notify', text: 'Digest' }],
    owner: { kind: 'user' },
    overlap: 'skip',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    running: false,
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<RemoteActionsCatalog> = {}): RemoteActionsCatalog {
  return {
    actions: [makeRemoteAction()],
    usage: [{ owner: { kind: 'user' }, actions: [{ id: 'act-1', name: 'Host digest' }], runs24h: 2, runs7d: 5, failures24h: 0, failures7d: 1 }],
    context: {
      projects: [{ id: 'p1', name: 'Alpha' }],
      agents: [{ id: 'ag1', name: 'Builder', projectId: 'p1' }],
      groupProjects: [{ id: 'gp1', name: 'Release' }],
      devices: [],
      orchestrators: [],
      dispatcherName: 'Central',
    },
    ...overrides,
  };
}

function seedSatellite(host: string, overrides: Record<string, unknown> = {}) {
  useAnnexClientStore.setState({
    satellites: [
      { id: 'sat-1', fingerprint: host, alias: 'Studio Mac', state: 'connected', connectionGeneration: 1, ...overrides },
    ],
  } as never);
}

function bumpGeneration(host: string) {
  act(() => {
    useAnnexClientStore.setState((state) => ({
      satellites: state.satellites.map((s) =>
        s.fingerprint === host ? { ...s, connectionGeneration: (s.connectionGeneration ?? 0) + 1 } : s,
      ),
    }));
  });
}

describe('ActionsSurface — local hooks outside RemoteActionsSurface', () => {
  it('returns null from useActionsHost and delegates every local ActionsApi method to window.clubhouse.actions', async () => {
    const mockAction = makeRemoteAction();
    const dryRunReport: ActionDryRunReport = {
      actionId: 'act-1',
      enabled: true,
      trigger: { kind: 'schedule', wouldFire: true, detail: 'Ready' },
      steps: [],
    };
    const runs: ActionRun[] = [];
    const usage: ActionOwnerUsage[] = [];
    const unsubscribe = vi.fn();

    window.clubhouse.actions.list = vi.fn(async () => [mockAction]);
    window.clubhouse.actions.create = vi.fn(async () => mockAction);
    window.clubhouse.actions.update = vi.fn(async () => mockAction);
    window.clubhouse.actions.setEnabled = vi.fn(async () => ({ ...mockAction, enabled: false }));
    window.clubhouse.actions.delete = vi.fn(async () => undefined);
    window.clubhouse.actions.runNow = vi.fn(async () => ({ runId: 'run-42' }));
    window.clubhouse.actions.dryRun = vi.fn(async () => dryRunReport);
    window.clubhouse.actions.dryRunDraft = vi.fn(async () => dryRunReport);
    window.clubhouse.actions.history = vi.fn(async () => runs);
    window.clubhouse.actions.usage = vi.fn(async () => usage);
    window.clubhouse.actions.onChanged = vi.fn(() => unsubscribe);

    const { result } = renderHook(() => ({ api: useActionsApi(), host: useActionsHost() }));
    expect(result.current.host).toBeNull();

    const api = result.current.api;
    expect(await api.list()).toEqual([mockAction]);
    await api.create(sampleInput);
    expect(window.clubhouse.actions.create).toHaveBeenLastCalledWith(sampleInput);
    await api.create(sampleInput, 'gp-9');
    expect(window.clubhouse.actions.create).toHaveBeenLastCalledWith(sampleInput, 'gp-9');
    await api.update('act-1', sampleInput);
    expect(window.clubhouse.actions.update).toHaveBeenCalledWith('act-1', sampleInput);
    await api.setEnabled('act-1', false);
    expect(window.clubhouse.actions.setEnabled).toHaveBeenCalledWith('act-1', false);
    await api.delete('act-1');
    expect(window.clubhouse.actions.delete).toHaveBeenCalledWith('act-1');
    expect(await api.runNow('act-1')).toEqual({ runId: 'run-42' });
    expect(await api.dryRun?.('act-1')).toEqual(dryRunReport);
    expect(await api.dryRunDraft?.(sampleInput, 'act-1', 'gp-9')).toEqual(dryRunReport);
    expect(window.clubhouse.actions.dryRunDraft).toHaveBeenCalledWith(sampleInput, 'act-1', 'gp-9');
    expect(await api.history('act-1')).toBe(runs);
    expect(await api.usage()).toBe(usage);

    const cb = vi.fn();
    const off = api.onChanged(cb);
    expect(window.clubhouse.actions.onChanged).toHaveBeenCalledWith(cb);
    off();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('ActionsSurface — RemoteActionsSurface', () => {
  let host: string;

  beforeEach(() => {
    host = `host-${crypto.randomUUID()}`;
    seedSatellite(host);
    window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => makeCatalog());
    window.clubhouse.annexClient.actionsAdmission = vi.fn(async () => ({
      operation: crypto.randomUUID(),
      admission: 'signed-admission-token',
    }));
    window.clubhouse.annexClient.actionsSubmit = vi.fn(async (_h, intent) => ({
      operation: intent.operation,
      state: 'completed' as const,
      runId: 'run-remote-1',
      action: makeRemoteAction(),
    }));
    window.clubhouse.annexClient.actionsHistory = vi.fn(async () => []);
    window.clubhouse.annexClient.actionsOutcome = vi.fn();
  });

  function mountSurface() {
    let capturedApi!: ActionsApi;
    let capturedHost: ReturnType<typeof useActionsHost> = null;

    function Probe() {
      capturedApi = useActionsApi();
      capturedHost = useActionsHost();
      return <div data-testid="probe-ready">{capturedHost?.options?.dispatcherName ?? 'no-options'}</div>;
    }

    const view = render(
      <RemoteActionsSurface host={host} label="Studio Mac">
        <Probe />
      </RemoteActionsSurface>,
    );

    return {
      ...view,
      getApi: () => capturedApi,
      getHost: () => capturedHost,
    };
  }

  it('renders host banner, loads catalog/review/usage/history, and exposes host options until connection retires', async () => {
    const { getApi, getHost } = mountSurface();

    expect(screen.getByText('Managing Actions on Studio Mac. Targets are resolved by that computer.')).toBeInTheDocument();
    expect(getHost()?.host).toBe(host);
    expect(getHost()?.options).toBeUndefined();
    expect(screen.queryByRole('alert')).toBeNull();

    let reviewed!: { lifetime: string; actions: ActionView[] };
    await act(async () => {
      reviewed = await getApi().review!();
    });
    expect(reviewed.actions).toHaveLength(1);
    expect(reviewed.lifetime).toBe(getHost()?.lifetime);
    expect(screen.getByTestId('probe-ready')).toHaveTextContent('Central');

    let usage: ActionOwnerUsage[] = [];
    await act(async () => {
      usage = await getApi().usage();
    });
    expect(usage).toHaveLength(1);
    await getApi().history('act-1');
    expect(window.clubhouse.annexClient.actionsHistory).toHaveBeenCalledWith(host, 'act-1');

    // Retiring the connection generation hides stale options and displays the alert
    bumpGeneration(host);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'The host connection changed. Previously shown Actions and drafts need a fresh host-state review before they can be applied.',
    );
    expect(screen.getByTestId('probe-ready')).toHaveTextContent('no-options');
  });

  it('executes create, update, setEnabled, delete, and runNow with admission and notifies onChanged listeners', async () => {
    const { getApi } = mountSurface();
    const listener = vi.fn();
    const off = getApi().onChanged(listener);

    let review!: { lifetime: string; actions: ActionView[] };
    await act(async () => {
      review = await getApi().review!();
    });
    const original = review.actions[0];

    await act(async () => {
      await getApi().create(sampleInput, 'gp-1', review.lifetime);
    });
    expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenLastCalledWith(
      host,
      expect.objectContaining({ change: { type: 'create', input: sampleInput, groupProjectId: 'gp-1' } }),
    );

    await act(async () => {
      await getApi().create(sampleInput, undefined, review.lifetime);
    });
    const createWithoutGroup = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[1][1].change;
    expect(createWithoutGroup).toEqual({ type: 'create', input: sampleInput });

    await act(async () => {
      await getApi().update('act-1', sampleInput, original);
      await getApi().setEnabled('act-1', false, original);
      const run = await getApi().runNow('act-1', original);
      expect(run).toEqual({ runId: 'run-remote-1' });
      await getApi().delete('act-1', original);
    });

    const submittedTypes = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls.map((c) => c[1].change.type);
    expect(submittedTypes).toEqual(['create', 'create', 'update', 'enable', 'run', 'delete']);
    expect(listener).toHaveBeenCalledTimes(6);

    off();
    listener.mockClear();
    await act(async () => {
      await getApi().runNow('act-1', original);
    });
    expect(listener).not.toHaveBeenCalled();
  });

  it('rejects mutations when original is unviewed, missing revision, or reviewedLifetime is stale', async () => {
    const { getApi } = mountSurface();
    await act(async () => { await getApi().list(); });

    const unviewed = makeRemoteAction();
    await expect(getApi().update('act-1', sampleInput, unviewed)).rejects.toThrow(
      'Host connection changed. Review current host state before applying this draft.',
    );
    await expect(getApi().delete('act-1', undefined)).rejects.toThrow(
      'Host connection changed. Review current host state before applying this draft.',
    );
    await expect(getApi().create(sampleInput, undefined, undefined)).rejects.toThrow(
      'Host connection changed. Review current host state before applying this draft.',
    );
    await expect(getApi().create(sampleInput, undefined, 'stale-lifetime')).rejects.toThrow(
      'Host connection changed. Review current host state before applying this draft.',
    );
    expect(window.clubhouse.annexClient.actionsAdmission).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.actionsSubmit).not.toHaveBeenCalled();
  });

  it('fails closed on invalid admission payloads without submitting or setting pending state', async () => {
    const { getApi } = mountSurface();
    let review!: { lifetime: string; actions: ActionView[] };
    await act(async () => { review = await getApi().review!(); });

    const badAdmissions = [
      null,
      { operation: 'not-a-uuid', admission: 'ok' },
      { operation: crypto.randomUUID(), admission: '' },
      { operation: crypto.randomUUID(), admission: 'x'.repeat(2049) },
    ];
    for (const bad of badAdmissions) {
      vi.mocked(window.clubhouse.annexClient.actionsAdmission).mockResolvedValueOnce(bad as never);
      await expect(getApi().create(sampleInput, undefined, review.lifetime)).rejects.toThrow(
        'Host admission is unavailable or the selected computer changed. Review current host state again.',
      );
    }
    expect(window.clubhouse.annexClient.actionsSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Check original outcome on Studio Mac' })).toBeNull();
  });

  it('surfaces confirmed host rejections cleanly without leaving an unconfirmed pending operation', async () => {
    const { getApi } = mountSurface();
    let review!: { lifetime: string; actions: ActionView[] };
    await act(async () => { review = await getApi().review!(); });

    vi.mocked(window.clubhouse.annexClient.actionsSubmit)
      .mockImplementationOnce(async (_h, intent) => ({ operation: intent.operation, state: 'rejected', error: 'bad_req', detail: 'Invalid cron line' }))
      .mockImplementationOnce(async (_h, intent) => ({ operation: intent.operation, state: 'rejected', error: 'quota_refused' }))
      .mockImplementationOnce(async (_h, intent) => ({ operation: intent.operation, state: 'rejected' }));

    for (const expectedMessage of ['Invalid cron line', 'quota_refused', 'action_change_refused']) {
      let caught: unknown;
      await act(async () => {
        try {
          await getApi().create(sampleInput, undefined, review.lifetime);
        } catch (err) {
          caught = err;
        }
      });
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).message).toBe(expectedMessage);
    }

    expect(screen.queryByRole('button', { name: 'Check original outcome on Studio Mac' })).toBeNull();
  });

  it('handles unconfirmed submit receipts, blocks subsequent writes, and checks pending/refused/completed/error outcomes', async () => {
    const { getApi } = mountSurface();
    let review!: { lifetime: string; actions: ActionView[] };
    await act(async () => { review = await getApi().review!(); });
    const original = review.actions[0];

    // Receipt returns state: 'pending' -> treated as unconfirmed
    vi.mocked(window.clubhouse.annexClient.actionsSubmit).mockImplementationOnce(async (_h, intent) => ({
      operation: intent.operation,
      state: 'pending',
    }));

    let caught: unknown;
    await act(async () => {
      try {
        await getApi().runNow('act-1', original);
      } catch (err) {
        caught = err;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('Host outcome is unconfirmed.');

    expect(screen.getByRole('status')).toHaveTextContent(
      'The host outcome is unconfirmed. Check its status before making another change.',
    );
    const checkBtn = screen.getByRole('button', { name: 'Check original outcome on Studio Mac' });

    // Any new mutation is blocked while the previous outcome is pending
    await expect(getApi().runNow('act-1', original)).rejects.toThrow(
      'Check the previous host outcome before another change.',
    );

    const op = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[0][1].operation;

    // 1. Outcome still pending
    vi.mocked(window.clubhouse.annexClient.actionsOutcome).mockResolvedValueOnce({ operation: op, state: 'pending' });
    fireEvent.click(checkBtn);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('The host is still processing this change.'));
    expect(screen.getByRole('button', { name: 'Check original outcome on Studio Mac' })).toBeInTheDocument();

    // 2. Outcome check network error
    vi.mocked(window.clubhouse.annexClient.actionsOutcome).mockRejectedValueOnce(new Error('timeout'));
    fireEvent.click(checkBtn);
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent(
        'The original outcome is still unknown. Refresh and inspect this host before starting a new change.',
      ),
    );

    // 3. Outcome rejected -> clears pending and announces refusal reason
    const listener = vi.fn();
    getApi().onChanged(listener);
    vi.mocked(window.clubhouse.annexClient.actionsOutcome).mockResolvedValueOnce({
      operation: op,
      state: 'rejected',
      error: 'revision_mismatch',
    });
    fireEvent.click(checkBtn);
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('The host refused the change: revision_mismatch'),
    );
    expect(screen.queryByRole('button', { name: 'Check original outcome on Studio Mac' })).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('supports reviewing host state after an unknown outcome, including unavailable host, empty list, cancel, and accept', async () => {
    const { getApi } = mountSurface();
    let review!: { lifetime: string; actions: ActionView[] };
    await act(async () => { review = await getApi().review!(); });
    const original = review.actions[0];

    vi.mocked(window.clubhouse.annexClient.actionsSubmit).mockRejectedValueOnce(new Error('socket reset'));
    let caught: unknown;
    await act(async () => {
      try {
        await getApi().runNow('act-1', original);
      } catch (err) {
        caught = err;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('socket reset');

    const reviewBtn = screen.getByRole('button', { name: 'Review current host state for a new change' });

    // Host unavailable during review refresh
    vi.mocked(window.clubhouse.annexClient.actionsCatalog).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(reviewBtn);
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('This host is unavailable. The previous outcome remains unknown.'),
    );
    expect(screen.queryByRole('dialog')).toBeNull();

    // Host returns empty catalog -> dialog shows "No saved Actions on this host." and allows keeping unresolved
    vi.mocked(window.clubhouse.annexClient.actionsCatalog).mockResolvedValueOnce(makeCatalog({ actions: [] }));
    fireEvent.click(reviewBtn);
    const emptyDialog = await screen.findByRole('dialog', { name: 'Review host Actions after unknown outcome' });
    expect(within(emptyDialog).getByText('No saved Actions on this host.')).toBeInTheDocument();
    fireEvent.click(within(emptyDialog).getByRole('button', { name: 'Keep original outcome unresolved' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Check original outcome on Studio Mac' })).toBeInTheDocument();

    // Host returns On/Off actions -> accept review clears pending and permits a new change
    vi.mocked(window.clubhouse.annexClient.actionsCatalog).mockResolvedValueOnce(
      makeCatalog({
        actions: [
          makeRemoteAction({ id: 'a-on', name: 'Enabled flow', enabled: true }),
          makeRemoteAction({ id: 'a-off', name: 'Paused flow', enabled: false }),
        ],
      }),
    );
    fireEvent.click(reviewBtn);
    const populatedDialog = await screen.findByRole('dialog', { name: 'Review host Actions after unknown outcome' });
    expect(within(populatedDialog).getByText('Enabled flow · On')).toBeInTheDocument();
    expect(within(populatedDialog).getByText('Paused flow · Off')).toBeInTheDocument();

    fireEvent.click(within(populatedDialog).getByRole('button', { name: 'Use this host review for a new change' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check original outcome on Studio Mac' })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Current host state loaded. The previous outcome remains unknown; a new click starts a separate change.',
    );
  });

  it('rejects an in-flight list read if the host connection changes before the catalog resolves', async () => {
    let resolveCatalog!: (value: RemoteActionsCatalog) => void;
    vi.mocked(window.clubhouse.annexClient.actionsCatalog).mockImplementationOnce(
      () => new Promise<RemoteActionsCatalog>((resolve) => { resolveCatalog = resolve; }),
    );
    const { getApi } = mountSurface();

    const readPromise = getApi().list();
    bumpGeneration(host);
    resolveCatalog(makeCatalog());

    await expect(readPromise).rejects.toThrow('Host connection changed. Read its current state again.');
  });

  it('rejects concurrent mutation while another submit is active', async () => {
    let finishSubmit!: (receipt: RemoteActionReceipt) => void;
    vi.mocked(window.clubhouse.annexClient.actionsSubmit).mockImplementationOnce(
      () => new Promise<RemoteActionReceipt>((resolve) => { finishSubmit = resolve; }),
    );
    const { getApi } = mountSurface();
    let review!: { lifetime: string; actions: ActionView[] };
    await act(async () => { review = await getApi().review!(); });
    const original = review.actions[0];

    const first = getApi().runNow('act-1', original);
    await waitFor(() => expect(finishSubmit).toBeTypeOf('function'));
    await expect(getApi().runNow('act-1', original)).rejects.toThrow(
      'Check the previous host outcome before another change.',
    );

    const op = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[0][1].operation;
    await act(async () => {
      finishSubmit({ operation: op, state: 'completed', runId: 'r-done' });
      await first;
    });
    expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1);
  });
});
