import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { deferred as typedDeferred, deferredVoid as deferred } from '../../../../test/deferred';
import { useAgentStore } from '../../stores/agentStore';
import { AgentBranches, overlaps, runLimited } from './ProjectChanges';

const branch = (paths: string[]) => ({ available: true, files: paths.map((path) => ({ path, status: 'modified' as const, additions: 1, deletions: 0, binary: false })), ahead: 1, uncommitted: 0 });

describe('overlaps', () => {
  it('flags files two agent branches both change', () => {
    const out = overlaps(
      { a: branch(['src/AgentRow.tsx', 'src/a.ts']), b: branch(['src/AgentRow.tsx']), c: branch(['src/c.ts']) },
      { a: 'gallant-swift', b: 'bold-falcon', c: 'radiant-bobcat' },
    );
    expect(out.a).toEqual([{ path: 'src/AgentRow.tsx', others: ['bold-falcon'] }]);
    expect(out.b).toEqual([{ path: 'src/AgentRow.tsx', others: ['gallant-swift'] }]);
    expect(out.c).toBeUndefined();
  });

  it('ignores branches not read yet', () => {
    expect(overlaps({ a: null, b: branch(['x']) }, {})).toEqual({});
  });
});

describe('runLimited', () => {
  it('keeps at most the limit in flight and completes all jobs', async () => {
    const gates = Array.from({ length: 8 }, deferred);
    const startedSignals = Array.from({ length: 8 }, deferred);
    const finishedSignals = Array.from({ length: 8 }, deferred);
    let running = 0;
    let peak = 0;
    let started = 0;
    let completed = 0;

    const jobs = gates.map((gate, index) => async () => {
      running++;
      started++;
      peak = Math.max(peak, running);
      startedSignals[index].resolve();
      await gate.promise;
      running--;
      completed++;
      finishedSignals[index].resolve();
    });

    let settled = false;
    const done = runLimited(jobs, 3).then(() => { settled = true; });

    try {
      await Promise.all(startedSignals.slice(0, 3).map((s) => s.promise));
      await Promise.resolve();
      expect(running).toBe(3);
      expect(started).toBe(3);
      expect(peak).toBe(3);
      expect(completed).toBe(0);
      expect(settled).toBe(false);

      for (let i = 0; i < 5; i++) {
        gates[i].resolve();
        await Promise.all([finishedSignals[i].promise, startedSignals[i + 3].promise]);
        await Promise.resolve();
        expect(running).toBe(3);
        expect(started).toBe(i + 4);
        expect(completed).toBe(i + 1);
        expect(peak).toBe(3);
        expect(settled).toBe(false);
      }

      gates[5].resolve();
      gates[6].resolve();
      await Promise.all([finishedSignals[5].promise, finishedSignals[6].promise]);
      await Promise.resolve();
      expect(running).toBe(1);
      expect(completed).toBe(7);
      expect(settled).toBe(false);

      gates[7].resolve();
      await done;

      expect(settled).toBe(true);
      expect(running).toBe(0);
      expect(started).toBe(8);
      expect(completed).toBe(8);
      expect(peak).toBe(3);
    } finally {
      for (const gate of gates) gate.resolve();
    }
  });
});

describe('AgentBranches', () => {
  const agent = (id: string, name: string) => ({ id, name, projectId: 'p1', kind: 'durable', status: 'running', color: 'teal', worktreePath: `/w/${id}` });
  const project = { id: 'p1', name: 'proj', path: '/w' } as never;

  beforeEach(() => {
    window.clubhouse.git.branchChanges = vi.fn(async () => branch(['src/AgentRow.tsx']));
    useAgentStore.setState({ agents: { a: agent('a', 'gallant-swift'), b: agent('b', 'bold-falcon') } as never, agentDetailedStatus: {} });
  });

  it('says the agents are loading, not that there are no branches, until they arrive (#4460)', () => {
    useAgentStore.setState({ agents: {}, loadingAgentLists: { p1: true } });
    render(<AgentBranches project={project} refreshKey={0} />);
    expect(screen.getByText('Loading agents…')).toBeInTheDocument();
    act(() => { useAgentStore.setState({ loadingAgentLists: {} }); });
    expect(screen.getByText(/there are no agent branches to compare/)).toBeInTheDocument();
  });

  it('flags a file two agents touch, and stops once one of them is gone', async () => {
    render(<AgentBranches project={project} refreshKey={0} />);
    const noteFor = (id: string) => screen.getAllByTestId('project-agent-branch').find((r) => r.getAttribute('data-agent-id') === id)!;
    await waitFor(() => expect(noteFor('a')).toHaveTextContent('AgentRow.tsx also changed by bold-falcon'));
    expect(noteFor('b')).toHaveTextContent('AgentRow.tsx also changed by gallant-swift');
    act(() => { useAgentStore.setState({ agents: { a: agent('a', 'gallant-swift') } as never }); });
    await waitFor(() => expect(screen.getAllByTestId('project-agent-branch')).toHaveLength(1));
    expect(screen.getByTestId('project-agent-branch-note')).not.toHaveTextContent('also changed by');
  });

  it('re-reads the branches when an agent finishes a turn', async () => {
    let currentBranch = branch(['src/AgentRow.tsx']);
    const branchChanges = vi.fn(async () => currentBranch);
    window.clubhouse.git.branchChanges = branchChanges;

    render(<AgentBranches project={project} refreshKey={0} />);
    const rowFor = (id: string) => screen.getAllByTestId('project-agent-branch').find((r) => r.getAttribute('data-agent-id') === id)!;
    const dotFor = (id: string) => rowFor(id).querySelector('[data-dot]')!;

    await waitFor(() => {
      expect(branchChanges).toHaveBeenCalledTimes(2);
      expect(rowFor('a')).toHaveTextContent('AgentRow.tsx also changed by bold-falcon');
      expect(rowFor('b')).toHaveTextContent('AgentRow.tsx also changed by gallant-swift');
    });
    expect(dotFor('a')).toHaveAttribute('data-dot', 'idle');

    // A real completed turn (idle without mid-turn Thinking) refreshes branches.
    currentBranch = branch(['src/turn-1.ts']);
    await act(async () => {
      useAgentStore.setState({ agentDetailedStatus: { a: { state: 'idle', message: 'Idle', timestamp: 5 } } });
    });
    await waitFor(() => {
      expect(branchChanges).toHaveBeenCalledTimes(4);
      expect(rowFor('a')).toHaveTextContent('turn-1.ts also changed by bold-falcon');
      expect(rowFor('b')).toHaveTextContent('turn-1.ts also changed by gallant-swift');
    });
    expect(dotFor('a')).toHaveAttribute('data-dot', 'idle');

    // Between tool calls (idle + Thinking) updates the status dot without refreshing branches.
    currentBranch = branch(['src/unexpected.ts']);
    await act(async () => {
      useAgentStore.setState({ agentDetailedStatus: { a: { state: 'idle', message: 'Thinking', timestamp: 6 } } });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(dotFor('a')).toHaveAttribute('data-dot', 'working');
    expect(branchChanges).toHaveBeenCalledTimes(4);
    expect(rowFor('a')).toHaveTextContent('turn-1.ts also changed by bold-falcon');
    expect(rowFor('b')).toHaveTextContent('turn-1.ts also changed by gallant-swift');

    // A subsequent real completed turn refreshes again after idle + Thinking.
    currentBranch = branch(['src/turn-2.ts']);
    await act(async () => {
      useAgentStore.setState({ agentDetailedStatus: { a: { state: 'idle', message: 'Idle', timestamp: 7 } } });
    });
    await waitFor(() => {
      expect(branchChanges).toHaveBeenCalledTimes(6);
      expect(rowFor('a')).toHaveTextContent('turn-2.ts also changed by bold-falcon');
      expect(rowFor('b')).toHaveTextContent('turn-2.ts also changed by gallant-swift');
    });
    expect(dotFor('a')).toHaveAttribute('data-dot', 'idle');
  });
});

describe('AgentBranches says only what it has read', () => {
  const agent = { id: 'a', name: 'gallant-swift', projectId: 'p1', kind: 'durable', status: 'running', color: 'teal', worktreePath: '/w/a' };
  const project = { id: 'p1', name: 'proj', path: '/w' } as never;
  const row = () => screen.getByTestId('project-agent-branch');
  beforeEach(() => { useAgentStore.setState({ agents: { a: agent } as never, agentDetailedStatus: {}, loadingAgentLists: {} }); });

  it('shows no file count while a branch is being read, then a confirmed empty branch has nothing to review', async () => {
    const read = typedDeferred<ReturnType<typeof branch>>();
    window.clubhouse.git.branchChanges = vi.fn(() => read.promise);
    render(<AgentBranches project={project} refreshKey={0} />);
    expect(row()).toHaveTextContent('Reading…');
    expect(row()).not.toHaveTextContent(/\d+ files?|No changes/);
    expect(screen.getByTestId('project-agent-review')).toBeEnabled();
    await act(async () => { read.resolve({ ...branch([]), ahead: 0 }); });
    expect(row()).toHaveTextContent('No changes');
    expect(screen.getByTestId('project-agent-review')).toBeDisabled();
    expect(screen.getByTestId('project-agent-review')).toHaveAttribute('title', 'gallant-swift’s branch has no changes to review');
  });

  it('keeps Review for a branch whose commits leave no file changed', async () => {
    window.clubhouse.git.branchChanges = vi.fn(async () => branch([]));
    render(<AgentBranches project={project} refreshKey={0} />);
    await waitFor(() => expect(row()).toHaveTextContent('0 files'));
    expect(screen.getByTestId('project-agent-review')).toBeEnabled();
  });

  it('says a failed read failed, not that the folder has no repository or no files', async () => {
    window.clubhouse.git.branchChanges = vi.fn(async () => { throw new Error('timeout'); });
    render(<AgentBranches project={project} refreshKey={0} />);
    await waitFor(() => expect(row()).toHaveTextContent('couldn’t read this branch'));
    expect(row()).not.toHaveTextContent(/not a git repository|0 files/);
  });
});
