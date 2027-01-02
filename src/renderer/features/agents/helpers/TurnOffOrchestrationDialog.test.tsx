import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Agent, DurableAgentConfig, HelperDisposeBlock } from '../../../../shared/types';
import { resolveOrchestrationPolicy, type TurnOffOrchestrationResult } from '../../../../shared/orchestration-policy';
import { useAgentStore } from '../../../stores/agentStore';
import { useProjectStore } from '../../../stores/projectStore';
import { TurnOffOrchestrationDialog, blockedSummary, type RemoteTurnOffTarget } from './TurnOffOrchestrationDialog';
import * as orchestrationHooks from './orchestration-hooks';

const HOME = path.join('/work', 'home-proj');
const OTHER = path.join('/work', 'other-proj');
const UNLISTED = path.join('/work', 'unlisted-proj');

const lead: Pick<Agent, 'id' | 'name' | 'projectId'> = {
  id: 'lead',
  name: 'epic-lead',
  projectId: 'p-home',
};

function makeConfig(id: string, name: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id, name, color: 'teal', createdAt: '2026-11-01T00:00:00Z', ...extra };
}

function offPolicy() {
  return resolveOrchestrationPolicy({ orchestrate: false });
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

async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(...args);
  });
  return view;
}

const initialLoadDurableAgents = useAgentStore.getState().loadDurableAgents;

beforeEach(() => {
  useProjectStore.setState({
    projects: [
      { id: 'p-home', name: 'home-proj', path: HOME },
      { id: 'p-other', name: 'other-proj', displayName: 'Other Display', path: OTHER },
    ],
  } as never);
  useAgentStore.setState({
    agents: {
      h1: { id: 'h1', projectId: 'p-home', name: 'impl-1', kind: 'durable', status: 'running', color: 'teal' },
      h2: { id: 'h2', projectId: 'p-home', name: 'impl-2', kind: 'durable', status: 'sleeping', color: 'teal' },
    },
    loadDurableAgents: vi.fn(async () => {}),
  } as never);
  window.clubhouse.agent.listDurable = vi.fn(async (p: string) => {
    if (p === HOME) {
      return [
        makeConfig('h1', 'impl-1'),
        makeConfig('h2', 'impl-2'),
        makeConfig('other', 'not-a-helper'),
      ];
    }
    if (p === OTHER) {
      return [makeConfig('x1', 'cross-helper')];
    }
    if (p === UNLISTED) {
      return [makeConfig('u1', 'unlisted-helper')];
    }
    return [];
  }) as never;
  window.clubhouse.agent.turnOffOrchestration = vi.fn(async () => ({
    ok: true,
    message: 'Cancelled',
    cancelled: true,
  }));
  window.clubhouse.annexClient.agentTurnOffOrchestration = vi.fn(async () => ({
    ok: true,
    message: 'Cancelled',
    cancelled: true,
  }));
});

afterEach(() => {
  cleanup();
  useAgentStore.setState({ agents: {}, loadDurableAgents: initialLoadDurableAgents } as never);
  useProjectStore.setState({ projects: [] });
  localStorage.clear();
});

describe('blockedSummary', () => {
  const atRisk = (name: string): HelperDisposeBlock => ({
    agentId: name,
    name,
    checks: { dirty: 2, unpushed: 0, unmerged: 0 },
  });
  const unchecked = (name: string): HelperDisposeBlock => ({
    agentId: name,
    name,
    checks: { dirty: 0, unpushed: 0, unmerged: null, error: 'couldn\'t check, git failed' },
  });
  const suffix = ', so nothing was deleted and orchestration is still on.';

  it('handles singular, pair, and count phrasing for at-risk and unchecked helpers', () => {
    expect(blockedSummary([atRisk('a')])).toBe(`a has work that deleting would lose${suffix}`);
    expect(blockedSummary([atRisk('a'), atRisk('b')])).toBe(`a and b have work that deleting would lose${suffix}`);
    expect(blockedSummary([atRisk('a'), atRisk('b'), atRisk('c')])).toBe(`3 helpers have work that deleting would lose${suffix}`);
    expect(blockedSummary([unchecked('x')])).toBe(`x couldn’t be checked${suffix}`);
    expect(blockedSummary([unchecked('x'), unchecked('y')])).toBe(`x and y couldn’t be checked${suffix}`);
    expect(blockedSummary([unchecked('x'), unchecked('y'), unchecked('z')])).toBe(`3 helpers couldn’t be checked${suffix}`);
    expect(blockedSummary([atRisk('a'), atRisk('b'), atRisk('c'), unchecked('x'), unchecked('y'), unchecked('z')])).toBe(
      `3 helpers have work that deleting would lose and 3 helpers couldn’t be checked${suffix}`,
    );
  });
});

describe('TurnOffOrchestrationDialog (local)', () => {
  it('lists local and cross-project helpers with state, displayName, and path fallback', async () => {
    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1', 'x1', 'u1']}
        helperProjects={[
          { projectPath: HOME, helperIds: ['h1'] },
          { projectPath: OTHER, helperIds: ['x1'] },
          { projectPath: UNLISTED, helperIds: ['u1'] },
        ]}
        onDone={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('turn-off-orchestration');
    expect(dialog).toHaveTextContent('Stop epic-lead orchestrating?');
    expect(dialog).toHaveTextContent('epic-lead has 3 helpers.');
    expect(dialog).toHaveTextContent('leaves them running or asleep as they are');
    expect(dialog).toHaveTextContent('Deleting stops them and deletes their folders');

    const list = await screen.findByTestId('turn-off-helpers');
    expect(list).toHaveTextContent('impl-1');
    expect(list).toHaveTextContent('running');
    expect(list).toHaveTextContent('cross-helper');
    expect(list).toHaveTextContent('unlisted-helper');
    expect(list).not.toHaveTextContent('not-a-helper');

    const projectTags = within(list).getAllByTestId('turn-off-helper-project');
    expect(projectTags.map((el) => el.textContent)).toEqual([
      ', in Other Display',
      `, in ${UNLISTED}`,
    ]);
  });

  it('uses singular wording for a single helper and tolerates listDurable failures', async () => {
    window.clubhouse.agent.listDurable = vi.fn(async () => {
      throw new Error('EACCES');
    }) as never;

    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1']}
        onDone={vi.fn()}
      />,
    );

    const dialog = screen.getByTestId('turn-off-orchestration');
    expect(dialog).toHaveTextContent('epic-lead has 1 helper.');
    expect(dialog).toHaveTextContent('so it can no longer start, message or delete it.');
    expect(dialog).toHaveTextContent('leaves it running or asleep as it is.');
    expect(dialog).toHaveTextContent('Deleting stops it and deletes its folder');
    expect(screen.queryByTestId('turn-off-helpers')).not.toBeInTheDocument();
  });

  it('cancels by notifying main and calling onDone without a policy, even if cancel rejects', async () => {
    const onDone = vi.fn();
    window.clubhouse.agent.turnOffOrchestration = vi.fn(async () => {
      throw new Error('already closed');
    });

    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1']}
        onDone={onDone}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-cancel'));
    });

    await waitFor(() => {
      expect(window.clubhouse.agent.turnOffOrchestration).toHaveBeenCalledWith(HOME, 'lead', 'cancel');
    });
    expect(onDone).toHaveBeenCalledWith();
  });

  it('shows working labels and blocks cancellation while keep or dispose is in flight', async () => {
    const onDone = vi.fn();
    const keepDeferred = deferred<TurnOffOrchestrationResult>();
    window.clubhouse.agent.turnOffOrchestration = vi.fn(() => keepDeferred.promise);

    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1']}
        onDone={onDone}
      />,
    );

    fireEvent.click(screen.getByTestId('turn-off-keep'));
    expect(screen.getByTestId('turn-off-keep')).toHaveTextContent('Keeping…');
    expect(screen.getByTestId('turn-off-keep')).toBeDisabled();
    expect(screen.getByTestId('turn-off-dispose')).toBeDisabled();
    expect(screen.getByTestId('turn-off-cancel')).toBeDisabled();

    // Pressing Escape while working must not cancel or close
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDone).not.toHaveBeenCalled();

    const policy = offPolicy();
    await act(async () => {
      keepDeferred.resolve({ ok: true, message: 'Kept', helperIds: ['h1'], policy });
      await keepDeferred.promise;
    });

    expect(onDone).toHaveBeenCalledWith(policy);
    expect(useAgentStore.getState().agents.h1).toBeDefined();
  });

  it('disposes helpers, removes disposed ids from agentStore, and reloads all affected projects', async () => {
    const onDone = vi.fn();
    const loadDurableAgents = vi.fn(async () => {});
    useAgentStore.setState({ loadDurableAgents } as never);
    const disposeDeferred = deferred<TurnOffOrchestrationResult>();
    window.clubhouse.agent.turnOffOrchestration = vi.fn(() => disposeDeferred.promise);

    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1', 'x1']}
        helperProjects={[
          { projectPath: HOME, helperIds: ['h1'] },
          { projectPath: OTHER, helperIds: ['x1'] },
        ]}
        onDone={onDone}
      />,
    );

    fireEvent.click(screen.getByTestId('turn-off-dispose'));
    expect(screen.getByTestId('turn-off-dispose')).toHaveTextContent('Deleting…');

    const policy = offPolicy();
    await act(async () => {
      disposeDeferred.resolve({ ok: true, message: 'Deleted', helperIds: ['h1', 'x1'], policy });
      await disposeDeferred.promise;
    });

    expect(window.clubhouse.agent.turnOffOrchestration).toHaveBeenCalledWith(HOME, 'lead', 'dispose', undefined);
    expect(useAgentStore.getState().agents.h1).toBeUndefined();
    expect(useAgentStore.getState().agents.h2).toBeDefined();
    expect(loadDurableAgents).toHaveBeenCalledWith('p-home', HOME);
    expect(loadDurableAgents).toHaveBeenCalledWith('p-other', OTHER);
    expect(onDone).toHaveBeenCalledWith(policy);
  });

  it('shows blocked work at risk, filters out ok/info lines, allows force delete, and allows keep', async () => {
    const onDone = vi.fn();
    const policy = offPolicy();
    window.clubhouse.agent.turnOffOrchestration = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        message: 'Blocked',
        blocked: [{ agentId: 'h1', name: 'impl-1', checks: { dirty: 2, unpushed: 1, unmerged: 3 } }],
      })
      .mockResolvedValueOnce({
        ok: true,
        message: 'Force deleted',
        helperIds: ['h1'],
        policy,
      });

    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1']}
        onDone={onDone}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-dispose'));
    });

    expect(screen.getByTestId('turn-off-blocked-summary')).toHaveTextContent(
      'impl-1 has work that deleting would lose, so nothing was deleted and orchestration is still on.',
    );
    const blockedList = screen.getByTestId('turn-off-blocked');
    expect(blockedList).toHaveTextContent('2 files not committed');
    expect(blockedList).toHaveTextContent('1 commit not pushed');
    expect(blockedList).not.toHaveTextContent('not merged');
    expect(screen.getByTestId('turn-off-blocked-note')).toHaveTextContent(
      'Delete anyway deletes this work along with the helpers’ folders.',
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-force'));
    });

    expect(window.clubhouse.agent.turnOffOrchestration).toHaveBeenLastCalledWith(HOME, 'lead', 'dispose', true);
    expect(onDone).toHaveBeenCalledWith(policy);
  });

  it('disallows force delete when any blocked helper could not be checked, while allowing Keep', async () => {
    const onDone = vi.fn();
    const policy = offPolicy();
    window.clubhouse.agent.turnOffOrchestration = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        message: 'Blocked',
        blocked: [
          { agentId: 'h1', name: 'impl-1', checks: { dirty: 1, unpushed: 0, unmerged: 0 } },
          { agentId: 'h2', name: 'impl-2', checks: { dirty: 0, unpushed: 0, unmerged: null, error: 'couldn\'t check, fatal: bad repo' } },
        ],
      })
      .mockResolvedValueOnce({
        ok: true,
        message: 'Kept',
        helperIds: ['h1', 'h2'],
        policy,
      });

    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1', 'h2']}
        onDone={onDone}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-dispose'));
    });

    expect(screen.queryByTestId('turn-off-force')).not.toBeInTheDocument();
    expect(screen.getByTestId('turn-off-blocked-note')).toHaveTextContent(
      'A helper that couldn’t be checked can’t be deleted.',
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-keep'));
    });
    expect(window.clubhouse.agent.turnOffOrchestration).toHaveBeenLastCalledWith(HOME, 'lead', 'keep', undefined);
    expect(onDone).toHaveBeenCalledWith(policy);
  });

  it('handles partial turn-off outcomes (single/multiple failures, raw vs plain reason, and message normalization)', async () => {
    const onDone = vi.fn();
    const policy = offPolicy();

    // Case 1: Multiple failed helpers -> "stay as they were"
    window.clubhouse.agent.turnOffOrchestration = vi.fn(async () => ({
      ok: false,
      message: 'Partial',
      helperIds: ['h1'],
      failed: [
        { agentId: 'h2', name: 'impl-2', reason: 'EBUSY' },
        { agentId: 'h3', name: 'impl-3', reason: 'it is still being created' },
      ],
      policy,
    }));

    const first = await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1', 'h2', 'h3']}
        onDone={onDone}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-dispose'));
    });
    expect(screen.getByTestId('turn-off-partial')).toHaveTextContent(
      'Orchestration is off, but impl-2 (an error, details in the log), impl-3 (it is still being created) couldn’t be settled and stay as they were.',
    );
    // Closing via Escape in partial phase passes the off policy and does NOT call cancel
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDone).toHaveBeenCalledWith(policy);
    expect(window.clubhouse.agent.turnOffOrchestration).toHaveBeenCalledTimes(1);
    first.unmount();

    // Case 2: No failed array, message does not start with "Orchestration is off"
    onDone.mockClear();
    window.clubhouse.agent.turnOffOrchestration = vi.fn(async () => ({
      ok: false,
      message: 'timeout waiting for worker',
      policy,
    }));

    const second = await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1']}
        onDone={onDone}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-keep'));
    });
    expect(screen.getByTestId('turn-off-partial')).toHaveTextContent(
      'Orchestration is off, but some helpers couldn’t be settled (timeout waiting for worker).',
    );
    fireEvent.click(screen.getByTestId('turn-off-close'));
    expect(onDone).toHaveBeenCalledWith(policy);
    second.unmount();

    // Case 3: No failed array, message already starts with "Orchestration is off"
    window.clubhouse.agent.turnOffOrchestration = vi.fn(async () => ({
      ok: false,
      message: 'Orchestration is off, but one helper stayed busy.',
      policy,
    }));
    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1']}
        onDone={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-keep'));
    });
    expect(screen.getByTestId('turn-off-partial').textContent).toBe(
      'Orchestration is off, but one helper stayed busy.',
    );
  });

  it('handles non-blocked failures with and without failed details, and thrown non-Error rejections', async () => {
    window.clubhouse.agent.turnOffOrchestration = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        message: 'Could not reach helper manager',
      })
      .mockRejectedValueOnce('socket closed.');

    const reloadSpy = vi.spyOn(orchestrationHooks, 'reloadProjectAgents').mockRejectedValueOnce(new Error('reload boom'));
    try {
      await renderSettled(
        <TurnOffOrchestrationDialog
          agent={lead}
          projectPath={HOME}
          helperIds={['h1']}
          onDone={vi.fn()}
        />,
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId('turn-off-keep'));
      });
      expect(screen.getByTestId('turn-off-error')).toHaveTextContent('Could not reach helper manager');

      await act(async () => {
        fireEvent.click(screen.getByTestId('turn-off-dispose'));
      });
      expect(screen.getByTestId('turn-off-error')).toHaveTextContent(
        'socket closed. Some helpers may already have been stopped or released.',
      );
      expect(reloadSpy).toHaveBeenCalledWith('p-home', HOME, []);
    } finally {
      reloadSpy.mockRestore();
    }
  });
});

describe('TurnOffOrchestrationDialog (remoteTarget)', () => {
  const remoteTarget: RemoteTurnOffTarget = {
    satelliteId: 'sat-1',
    projectId: 'rp-1',
    agentId: 'r-lead',
    helpers: [
      { projectId: 'rp-1', projectName: 'Same Remote', config: makeConfig('h1', 'remote-home-helper') },
      { projectId: 'rp-2', projectName: 'Other Remote', config: makeConfig('rx1', 'remote-cross-helper') },
    ],
  };

  it('renders remote helpers without calling local listDurable and ignores local rail state', async () => {
    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1', 'rx1']}
        remoteTarget={remoteTarget}
        onDone={vi.fn()}
      />,
    );

    expect(window.clubhouse.agent.listDurable).not.toHaveBeenCalled();
    const list = screen.getByTestId('turn-off-helpers');
    expect(list).toHaveTextContent('remote-home-helper');
    // Local rail has h1 running, but remote helper must ignore local rail and show sleeping
    expect(list).toHaveTextContent('sleeping');
    expect(list).not.toHaveTextContent('running');
    const tags = within(list).getAllByTestId('turn-off-helper-project');
    expect(tags).toHaveLength(1);
    expect(tags[0]).toHaveTextContent(', in Other Remote');
  });

  it('routes keep, dispose, force dispose, and cancel through annexClient without local rail reload', async () => {
    const onDone = vi.fn();
    const loadDurableAgents = vi.fn(async () => {});
    useAgentStore.setState({ loadDurableAgents } as never);
    const policy = offPolicy();
    const remoteTurnOff = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        message: 'Blocked',
        blocked: [{ agentId: 'h1', name: 'remote-home-helper', checks: { dirty: 1, unpushed: 0, unmerged: 0 } }],
      })
      .mockResolvedValueOnce({ ok: true, message: 'Deleted', helperIds: ['h1', 'rx1'], policy });
    window.clubhouse.annexClient.agentTurnOffOrchestration = remoteTurnOff;

    const first = await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1', 'rx1']}
        remoteTarget={remoteTarget}
        onDone={onDone}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-dispose'));
    });
    expect(remoteTurnOff).toHaveBeenCalledWith('sat-1', 'rp-1', 'r-lead', 'dispose', undefined);

    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-force'));
    });
    expect(remoteTurnOff).toHaveBeenLastCalledWith('sat-1', 'rp-1', 'r-lead', 'dispose', true);
    expect(window.clubhouse.agent.turnOffOrchestration).not.toHaveBeenCalled();
    expect(loadDurableAgents).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledWith(policy);
    first.unmount();

    // Cancel also routes to annexClient
    const cancelSpy = vi.fn(async () => ({ ok: true, message: 'Cancelled', cancelled: true }));
    window.clubhouse.annexClient.agentTurnOffOrchestration = cancelSpy;
    await renderSettled(
      <TurnOffOrchestrationDialog
        agent={lead}
        projectPath={HOME}
        helperIds={['h1']}
        remoteTarget={remoteTarget}
        onDone={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId('turn-off-cancel'));
    });
    await waitFor(() => {
      expect(cancelSpy).toHaveBeenCalledWith('sat-1', 'rp-1', 'r-lead', 'cancel');
    });
  });
});
