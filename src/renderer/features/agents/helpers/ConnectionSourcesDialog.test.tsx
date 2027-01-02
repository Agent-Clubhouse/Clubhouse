import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ConnectionDirection } from '../../../../shared/connection-grants';
import type { ConnectionPairSources, ConnectionSource, ConnectionSourceKind } from '../../../../shared/connection-sources';
import { ConnectionSourcesDialog, removalEffect, sourcesByKind } from './ConnectionSourcesDialog';

const REMOTE_MACHINE = Array(16).fill('aa').join(':');

function makePair(
  agentId: string,
  targetId: string,
  sources: ConnectionSource[],
  extra: Partial<ConnectionPairSources> = {},
): ConnectionPairSources {
  return { agentId, targetId, bound: true, sources, ...extra };
}

function makeGrant(
  fromId: string,
  toId: string,
  extra: Partial<ConnectionDirection> = {},
): ConnectionDirection {
  return {
    from: { agentId: fromId },
    to: { agentId: toId },
    disabledTools: [],
    updatedAt: '2026-11-01T00:00:00Z',
    ...extra,
  };
}

async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(...args);
  });
  return view;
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

beforeEach(() => {
  window.clubhouse.mcpBinding.getConnectionGuidance = vi.fn(async (agentId: string, targetId: string) => ({
    agentId,
    targetId,
    instructions: {},
    hasOverride: false,
    sources: [],
    unreadable: [],
    conflictingSources: false,
    needsSourceConfirmation: false,
    readOnly: false,
    revision: 'rev-1',
  }));
  window.clubhouse.mcpBinding.getConnectionToolCatalog = vi.fn(async () => ({
    state: 'available' as const,
    tools: [],
  }));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('removalEffect', () => {
  const names = { agent: 'alpha', other: 'beta' };

  it('returns the exact explanation for every connection source kind', () => {
    expect(removalEffect('tool_link', names)).toBe(
      'Removes the connection an agent made between alpha and beta. If nothing else connects them, it can\'t connect them again this session.',
    );
    expect(removalEffect('dispatcher_link', names)).toBe(
      'Removes the connection the Dispatcher made. It can\'t connect them again unless you make the connection yourself.',
    );
    expect(removalEffect('card_link', names)).toBe(
      'Removes the connection made in the Connections card between alpha and beta.',
    );
    expect(removalEffect('user_link', names)).toBe(
      'Removes the connection you made from alpha to beta.',
    );
    expect(removalEffect('dispatcher_auto', names)).toBe(
      'Turns off Connect to Dispatcher for beta. The Dispatcher can no longer message it or get its reports.',
    );
    expect(removalEffect('dispatcher_auto', { ...names, dispatcherEnd: 'alpha' })).toBe(
      'Turns off Connect to Dispatcher for alpha. The Dispatcher can no longer message it or get its reports.',
    );
    expect(removalEffect('canvas', names)).toBe(
      'Remove it on its canvas. This card doesn’t change canvas connections.',
    );
    expect(removalEffect('dispatcher_federation', names)).toBe(
      'Controller connections follow Annex Network membership. Their tools are fixed.',
    );
    expect(removalEffect('helper', names)).toBe(
      'A helper stays connected to its orchestrator while it exists. To end it, delete the helper from the Helpers card.',
    );
    expect(removalEffect('group_member', names)).toBe('This source can’t be removed here.');
    expect(removalEffect('other', names)).toBe('This source can’t be removed here.');
  });
});

describe('sourcesByKind', () => {
  it('returns an empty list for empty pairs', () => {
    expect(sourcesByKind([])).toEqual([]);
  });

  it('groups pairs by source kind and preserves the first source entry per kind', () => {
    const firstCanvas: ConnectionSource = { kind: 'canvas', sourceId: 'canvas-1' };
    const secondCanvas: ConnectionSource = { kind: 'canvas', sourceId: 'canvas-2' };
    const toolSource: ConnectionSource = { kind: 'tool_link', sourceId: 'orchestrator-connections' };
    const p1 = makePair('a', 'b', [firstCanvas, toolSource]);
    const p2 = makePair('b', 'a', [secondCanvas]);

    const grouped = sourcesByKind([p1, p2]);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toEqual({ kind: 'canvas', source: firstCanvas, pairs: [p1, p2] });
    expect(grouped[1]).toEqual({ kind: 'tool_link', source: toolSource, pairs: [p1] });
  });
});

describe('ConnectionSourcesDialog', () => {
  it('renders modal title, backdropTestId, close action, and empty/unresolved copy', async () => {
    const onClose = vi.fn();
    const { rerender } = await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={[]}
        backdropTestId="custom-backdrop"
        onClose={onClose}
        onRemoved={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('connection-sources-dialog');
    expect(dialog).toHaveTextContent('Alpha and Beta');
    expect(dialog).toHaveTextContent('Nothing connects them now.');
    expect(dialog).toHaveTextContent(
      'No saved or active direction is available for guidance inspection. No session was started.',
    );
    expect(screen.getByTestId('custom-backdrop')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('wire-instructions-cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      rerender(
        <ConnectionSourcesDialog
          agentId="a"
          otherId="b"
          agentName="Alpha"
          otherName="Beta"
          pairs={[makePair('a', 'b', [], { unresolved: true })]}
          onClose={onClose}
          onRemoved={vi.fn()}
        />,
      );
    });
    expect(screen.getByTestId('connection-sources-dialog')).toHaveTextContent(
      'Connected now, but no saved source lists it.',
    );
  });

  it('shows readError alert with a Try again button wired to onRetry', async () => {
    const onRetry = vi.fn();
    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={[]}
        readError="disk read timed out"
        onRetry={onRetry}
        onClose={vi.fn()}
        onRemoved={vi.fn()}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Couldn\'t refresh connection sources: disk read timed out.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders makers, one-direction qualifiers, suspended reasons, and unreadable source labels', async () => {
    const pairs: ConnectionPairSources[] = [
      makePair('a', 'b', [
        {
          kind: 'tool_link',
          sourceId: 'network-agent-connections',
          makers: [
            { agentId: 'm1', machineId: 'mac-1', name: 'Coordinator' },
            { agentId: 'm2', machineId: 'mac-2' },
          ],
        },
        {
          kind: 'dispatcher_link',
          sourceId: 'dispatcher-connections',
          suspended: 'Alpha is not connected to the Dispatcher.',
        },
      ]),
      makePair('b', 'a', [
        { kind: 'canvas', sourceId: 'canvas-wires' },
      ]),
    ];

    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={pairs}
        unreadable={['canvas-wires', 'connections-card', 'unknown-store']}
        onClose={vi.fn()}
        onRemoved={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('connection-sources-dialog');
    expect(dialog).toHaveTextContent('Connected in both directions.');
    expect(screen.getByTestId('connection-source-tool_link')).toHaveTextContent(
      'Made by Coordinator (mac-1), m2 (mac-2), one direction',
    );
    expect(screen.getByTestId('connection-source-dispatcher_link')).toHaveTextContent(
      'Not connected now: Alpha is not connected to the Dispatcher.',
    );
    expect(screen.getByTestId('connection-source-unreadable')).toHaveTextContent(
      'Couldn’t check: Canvas connection, Made in Connections, Other. It may hold this connection too.',
    );
  });

  it('removes a non-confirmed source immediately and filters suspended remaining sources', async () => {
    const onRemoved = vi.fn();
    const removeConnectionSource = vi.fn(async () => ({
      ok: true as const,
      stillConnected: true,
      remaining: [
        { kind: 'canvas' as const, sourceId: 'canvas-wires' },
        { kind: 'dispatcher_link' as const, sourceId: 'dispatcher-connections', suspended: 'off' },
      ],
    }));
    window.clubhouse.mcpBinding.removeConnectionSource = removeConnectionSource;

    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={[makePair('a', 'b', [{ kind: 'card_link', sourceId: 'connections-card' }])]}
        onClose={vi.fn()}
        onRemoved={onRemoved}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('connection-source-remove-card_link'));
    });

    expect(removeConnectionSource).toHaveBeenCalledWith('a', 'b', 'card_link');
    const status = await screen.findByTestId('connection-source-result');
    expect(status).toHaveAttribute('role', 'status');
    expect(status).toHaveTextContent('Removed. Still connected through: Canvas connection.');
    expect(status).not.toHaveTextContent('Made by the Dispatcher');
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('handles notSaved warning, ok:false error, and thrown exception during removal', async () => {
    const onRemoved = vi.fn();
    window.clubhouse.mcpBinding.removeConnectionSource = vi.fn(async () => ({
      ok: true as const,
      stillConnected: false,
      remaining: [],
      notSaved: true,
    }));

    const { rerender } = await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={[
          makePair('a', 'b', [{ kind: 'user_link', sourceId: 'user-connections' }]),
          makePair('b', 'a', [{ kind: 'user_link', sourceId: 'user-connections' }]),
        ]}
        onClose={vi.fn()}
        onRemoved={onRemoved}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('connection-source-remove-user_link'));
    });
    const warn = await screen.findByTestId('connection-source-result');
    expect(warn).toHaveAttribute('role', 'alert');
    expect(warn).toHaveTextContent(
      'Removed. They aren’t connected now. Clubhouse couldn’t save the removal yet, so it may come back after a restart.',
    );
    expect(window.clubhouse.mcpBinding.removeConnectionSource).toHaveBeenCalledTimes(2);
    expect(onRemoved).toHaveBeenCalledTimes(1);

    // Returning ok: false stops the loop after the first failure and still calls onRemoved
    const failingMock = vi.fn(async () => ({ ok: false as const, error: 'Source locked by another window' }));
    window.clubhouse.mcpBinding.removeConnectionSource = failingMock;
    await act(async () => {
      fireEvent.click(screen.getByTestId('connection-source-remove-user_link'));
    });
    expect(failingMock).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('connection-source-result')).toHaveTextContent('Source locked by another window');
    expect(screen.getByTestId('connection-source-result')).toHaveAttribute('role', 'alert');
    expect(onRemoved).toHaveBeenCalledTimes(2);

    // Throwing rejects without calling onRemoved
    window.clubhouse.mcpBinding.removeConnectionSource = vi.fn(async () => {
      throw new Error('IPC disconnected');
    });
    await act(async () => {
      rerender(
        <ConnectionSourcesDialog
          agentId="a"
          otherId="b"
          agentName="Alpha"
          otherName="Beta"
          pairs={[makePair('a', 'b', [{ kind: 'user_link', sourceId: 'user-connections' }])]}
          onClose={vi.fn()}
          onRemoved={onRemoved}
        />,
      );
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('connection-source-remove-user_link'));
    });
    expect(screen.getByTestId('connection-source-result')).toHaveTextContent(
      'Couldn’t remove it, so nothing changed. Try again.',
    );
    expect(onRemoved).toHaveBeenCalledTimes(2);
  });

  it('requires confirmation for dispatcher_auto and dispatcher_link, supports cancel, and removes dispatcher_auto once', async () => {
    const removeConnectionSource = vi.fn(async () => ({
      ok: true as const,
      stillConnected: false,
      remaining: [],
    }));
    window.clubhouse.mcpBinding.removeConnectionSource = removeConnectionSource;

    const pairs = [
      makePair('a', 'b', [
        { kind: 'dispatcher_auto', sourceId: 'dispatcher-wires' },
        { kind: 'dispatcher_link', sourceId: 'dispatcher-connections' },
      ]),
      makePair('b', 'a', [
        { kind: 'dispatcher_auto', sourceId: 'dispatcher-wires' },
        { kind: 'dispatcher_link', sourceId: 'dispatcher-connections' },
      ]),
    ];

    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={pairs}
        onClose={vi.fn()}
        onRemoved={vi.fn()}
      />,
    );

    // dispatcher_auto confirm & cancel
    fireEvent.click(screen.getByTestId('connection-source-remove-dispatcher_auto'));
    expect(screen.getByTestId('connection-source-confirm-dispatcher_auto')).toHaveTextContent('Turn it off');
    fireEvent.click(screen.getByTestId('connection-source-cancel-dispatcher_auto'));
    expect(screen.queryByTestId('connection-source-confirm-dispatcher_auto')).not.toBeInTheDocument();
    expect(removeConnectionSource).not.toHaveBeenCalled();

    // Confirm dispatcher_auto -> calls once even across two pairs
    fireEvent.click(screen.getByTestId('connection-source-remove-dispatcher_auto'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('connection-source-confirm-dispatcher_auto'));
    });
    expect(removeConnectionSource).toHaveBeenCalledTimes(1);
    expect(removeConnectionSource).toHaveBeenCalledWith('a', 'b', 'dispatcher_auto');

    // Confirm dispatcher_link -> calls for both pairs
    removeConnectionSource.mockClear();
    fireEvent.click(screen.getByTestId('connection-source-remove-dispatcher_link'));
    expect(screen.getByTestId('connection-source-confirm-dispatcher_link')).toHaveTextContent('Remove it');
    await act(async () => {
      fireEvent.click(screen.getByTestId('connection-source-confirm-dispatcher_link'));
    });
    expect(removeConnectionSource).toHaveBeenCalledTimes(2);
    expect(removeConnectionSource).toHaveBeenNthCalledWith(1, 'a', 'b', 'dispatcher_link');
    expect(removeConnectionSource).toHaveBeenNthCalledWith(2, 'b', 'a', 'dispatcher_link');
  });

  it('uses removeRemoteSource for remote card_link, user_link, and tool_link removals', async () => {
    const removeRemoteSource = vi.fn(async () => {});
    const onRemoved = vi.fn();
    window.clubhouse.mcpBinding.removeRemoteSource = removeRemoteSource;
    const remoteAddress = `b@${REMOTE_MACHINE}`;

    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId={remoteAddress}
        agentName="Alpha"
        otherName="Beta"
        remote={{ agentId: 'a', address: remoteAddress }}
        pairs={[
          makePair('a', remoteAddress, [
            { kind: 'tool_link', sourceId: 'network-agent-connections' },
          ]),
        ]}
        onClose={vi.fn()}
        onRemoved={onRemoved}
      />,
    );

    // Remote connections do not mount the local guidance editor or offline fallback note
    expect(screen.queryByTestId('connection-guidance-editor')).not.toBeInTheDocument();
    expect(screen.getByTestId('connection-sources-dialog')).not.toHaveTextContent(
      'No saved or active direction is available for guidance inspection.',
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('connection-source-remove-tool_link'));
    });

    expect(removeRemoteSource).toHaveBeenCalledWith('a', remoteAddress, 'tool_link');
    expect(screen.getByTestId('connection-source-result')).toHaveTextContent(
      'Removed this source. Other sources stay connected.',
    );
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('toggles local tools optimistically, rolls back on error, and toggles local wake', async () => {
    const onRemoved = vi.fn();
    const firstWrite = deferred<void>();
    const secondWrite = deferred<void>();
    const setDisabledTools = vi.fn()
      .mockImplementationOnce(() => firstWrite.promise)
      .mockImplementationOnce(() => secondWrite.promise);
    const setLocalWake = vi.fn(async () => {
      throw new Error('wake failed');
    });
    window.clubhouse.mcpBinding.setDisabledTools = setDisabledTools as never;
    window.clubhouse.mcpBinding.setLocalWake = setLocalWake;

    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={[makePair('a', 'b', [{ kind: 'canvas', sourceId: 'canvas-wires' }])]}
        grants={[makeGrant('a', 'b', { disabledTools: ['clear_agent'], enabledTools: [] })]}
        liveTools={new Map([['a>b', ['read_output']]])}
        onClose={vi.fn()}
        onRemoved={onRemoved}
      />,
    );

    const outgoing = screen.getByTestId('connection-direction-a-b');
    const clearSwitch = within(outgoing).getByTestId('connection-tool-a-b-clear_agent');
    const compactSwitch = within(outgoing).getByTestId('connection-tool-a-b-compact_agent');
    const readSwitch = within(outgoing).getByTestId('connection-tool-a-b-read_output');

    // Grants take precedence over liveTools
    expect(clearSwitch).toHaveAttribute('aria-checked', 'false');
    expect(readSwitch).toHaveAttribute('aria-checked', 'true');

    // Rapid double toggle: second switch builds on optimistic state of first
    fireEvent.click(clearSwitch);
    expect(clearSwitch).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(compactSwitch);
    expect(compactSwitch).toHaveAttribute('aria-checked', 'false');

    await waitFor(() => expect(setDisabledTools).toHaveBeenCalledTimes(2));
    expect(setDisabledTools).toHaveBeenNthCalledWith(1, 'a', 'b', []);
    expect(setDisabledTools).toHaveBeenNthCalledWith(2, 'a', 'b', ['compact_agent']);

    await act(async () => {
      firstWrite.resolve();
      await firstWrite.promise;
    });

    // Second write rejects -> reverts compactSwitch back to true and shows alert
    await act(async () => {
      secondWrite.reject(new Error('disk full'));
    });
    await waitFor(() => {
      expect(within(outgoing).getByRole('alert')).toHaveTextContent(
        'Couldn’t save that, so it wasn’t changed. Try again.',
      );
    });
    expect(compactSwitch).toHaveAttribute('aria-checked', 'true');

    // Local wake toggle rolls back on error
    const wakeSwitch = within(outgoing).getByTestId('connection-tool-a-b-wake_agent');
    expect(wakeSwitch).toHaveAttribute('aria-checked', 'false');
    await act(async () => {
      fireEvent.click(wakeSwitch);
    });
    expect(setLocalWake).toHaveBeenCalledWith('a', 'b', true);
    await waitFor(() => {
      expect(wakeSwitch).toHaveAttribute('aria-checked', 'false');
    });
  });

  it('toggles remote tools and wake via setToolsAcrossMachines with correct outgoing flag', async () => {
    const setToolsAcrossMachines = vi.fn(async () => {});
    const onRemoved = vi.fn();
    window.clubhouse.mcpBinding.setToolsAcrossMachines = setToolsAcrossMachines;
    const remoteAddress = `b@${REMOTE_MACHINE}`;

    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId={remoteAddress}
        agentName="Alpha"
        otherName="Beta"
        remote={{ agentId: 'a', address: remoteAddress }}
        pairs={[
          makePair('a', remoteAddress, [{ kind: 'user_link', sourceId: 'network-connections' }]),
          makePair(remoteAddress, 'a', [{ kind: 'user_link', sourceId: 'network-connections' }]),
        ]}
        grants={[
          makeGrant('a', 'b', { to: { agentId: 'b', machineId: REMOTE_MACHINE }, disabledTools: ['wake_agent'] }),
          makeGrant('b', 'a', { from: { agentId: 'b', machineId: REMOTE_MACHINE }, disabledTools: [] }),
        ]}
        onClose={vi.fn()}
        onRemoved={onRemoved}
      />,
    );

    const outWake = screen.getByTestId(`connection-tool-a-${remoteAddress}-wake_agent`);
    const inSend = screen.getByTestId(`connection-tool-${remoteAddress}-a-send_message`);
    expect(outWake).toHaveAttribute('aria-checked', 'false');
    expect(inSend).toHaveAttribute('aria-checked', 'true');

    await act(async () => {
      fireEvent.click(outWake);
    });
    expect(setToolsAcrossMachines).toHaveBeenCalledWith('a', remoteAddress, true, []);

    await act(async () => {
      fireEvent.click(inSend);
    });
    expect(setToolsAcrossMachines).toHaveBeenCalledWith('a', remoteAddress, false, ['send_message']);
    expect(onRemoved).toHaveBeenCalledTimes(2);
  });

  it('offers Make two-way on disconnected local direction and shows error on failure', async () => {
    const onRemoved = vi.fn();
    const makeTwoWay = vi.fn()
      .mockRejectedValueOnce(new Error('denied'))
      .mockResolvedValueOnce(undefined);
    window.clubhouse.mcpBinding.makeTwoWay = makeTwoWay;

    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={[makePair('a', 'b', [{ kind: 'canvas', sourceId: 'canvas-wires' }])]}
        onClose={vi.fn()}
        onRemoved={onRemoved}
      />,
    );

    const incoming = screen.getByTestId('connection-direction-b-a');
    expect(incoming).toHaveTextContent('Not connected this way.');
    const btn = within(incoming).getByTestId('connection-make-two-way-b-a');

    await act(async () => {
      fireEvent.click(btn);
    });
    expect(within(incoming).getByRole('alert')).toHaveTextContent(
      'Couldn’t save that, so it wasn’t changed. Try again.',
    );
    expect(onRemoved).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(btn);
    });
    expect(makeTwoWay).toHaveBeenCalledWith('b', 'a');
    expect(onRemoved).toHaveBeenCalledTimes(1);
  });

  it('hides Wake it with explanatory note for familyLink and dispatcherEnd, except dispatcher_federation', async () => {
    const { rerender } = await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        familyLink
        pairs={[makePair('a', 'b', [{ kind: 'helper', sourceId: 'helper-wires' }])]}
        onClose={vi.fn()}
        onRemoved={vi.fn()}
      />,
    );

    expect(screen.getByTestId('connection-sources-dialog')).toHaveTextContent(
      'This connection has no Wake it switch. The Dispatcher and helpers use their own wake tools.',
    );
    expect(screen.queryByTestId('connection-tool-a-b-wake_agent')).not.toBeInTheDocument();

    await act(async () => {
      rerender(
        <ConnectionSourcesDialog
          agentId="a"
          otherId="b"
          agentName="Alpha"
          otherName="Beta"
          dispatcherEnd="Alpha"
          pairs={[makePair('a', 'b', [{ kind: 'dispatcher_federation', sourceId: 'dispatcher-federation' }])]}
          onClose={vi.fn()}
          onRemoved={vi.fn()}
        />,
      );
    });

    const wake = screen.getByTestId('connection-tool-a-b-wake_agent');
    expect(wake).toBeDisabled();
  });

  it('renders inspection-only pairs as read-only without Make two-way or general switch help', async () => {
    const pairs: ConnectionPairSources[] = [
      makePair('a', 'b', [{ kind: 'dispatcher_auto', sourceId: 'dispatcher-wires' }], {
        bound: false,
        inspection: { targetKind: 'agent', agentName: 'Alpha', targetName: 'Beta' },
      }),
    ];

    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={pairs}
        onClose={vi.fn()}
        onRemoved={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('connection-sources-dialog');
    expect(dialog).not.toHaveTextContent('On describes the connection switch.');
    expect(dialog).toHaveTextContent(
      'Configured in one direction, but not connected now. Saved sources and guidance can be inspected without starting a session.',
    );
    expect(screen.getByTestId('connection-direction-a-b')).toHaveTextContent(
      'Configured, but not connected. Saved metadata is read-only.',
    );
    // Reverse direction cannot Make two-way when forward is inspection-only
    expect(screen.queryByTestId('connection-make-two-way-b-a')).not.toBeInTheDocument();
  });

  it('omits direction columns for non-agent targets and passes only forward direction to guidance', async () => {
    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="browser-1"
        agentName="Alpha"
        otherName="Browser"
        targetKind="browser"
        pairs={[
          makePair('a', 'browser-1', [{ kind: 'canvas', sourceId: 'canvas-wires' }]),
          makePair('browser-1', 'a', [{ kind: 'canvas', sourceId: 'canvas-wires' }]),
        ]}
        onClose={vi.fn()}
        onRemoved={vi.fn()}
      />,
    );

    expect(screen.queryByTestId('connection-directions')).not.toBeInTheDocument();
    const guidance = screen.getByTestId('connection-guidance-editor');
    const dirButtons = within(within(guidance).getByRole('group', { name: 'Guidance direction' })).getAllByRole('button');
    expect(dirButtons).toHaveLength(1);
    expect(dirButtons[0]).toHaveTextContent('Alpha to Browser');
  });

  it('omits remove buttons for non-removable source kinds', async () => {
    const nonRemovable: ConnectionSourceKind[] = ['canvas', 'helper', 'dispatcher_federation', 'group_member', 'other'];
    await renderSettled(
      <ConnectionSourcesDialog
        agentId="a"
        otherId="b"
        agentName="Alpha"
        otherName="Beta"
        pairs={[makePair('a', 'b', nonRemovable.map((kind) => ({ kind, sourceId: kind })))]}
        onClose={vi.fn()}
        onRemoved={vi.fn()}
      />,
    );

    for (const kind of nonRemovable) {
      expect(screen.getByTestId(`connection-source-${kind}`)).toBeInTheDocument();
      expect(screen.queryByTestId(`connection-source-remove-${kind}`)).not.toBeInTheDocument();
    }
  });
});
