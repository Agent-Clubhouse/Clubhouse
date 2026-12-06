import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ScribeCardItem } from '../../../shared/scribe-ui';
import { ScribeCard } from './ScribeCard';

const NOW = Date.UTC(2026, 11, 5, 18, 0, 0);

function makeScribe(overrides: Partial<ScribeCardItem> = {}): ScribeCardItem {
  return {
    id: 'scribe-1',
    title: 'Overnight Watch',
    status: 'active',
    uiStatus: 'idle',
    brief: 'Watch active agents for stalls and unanswered questions.',
    goals: ['Spot stalls early', 'Track queue latency'],
    targets: [{ kind: 'agent', agentId: 'a1' }, { kind: 'machine', machineId: 'studio' }],
    targetLabels: ['webapp-lead', 'Computer Studio'],
    expiresAt: new Date(NOW + 3 * 60 * 60_000).toISOString(),
    wakePolicy: { mode: 'coalesce', coalesceSeconds: 120 },
    inactivityAlerts: [{ id: 'r1', kind: 'no_progress', thresholdMinutes: 30, notifyOnHostOffline: true }],
    inactivityStatus: {
      rules: [{ id: 'r1', kind: 'no_progress', thresholdMinutes: 30, notifyOnHostOffline: true }],
      activeWaits: [],
      lastActivityAt: NOW - 10 * 60_000,
      hostOffline: [],
    },
    lastPass: 4,
    lastPassAt: NOW - 10 * 60_000,
    latestEpisode: {
      id: 'ep-4',
      pass: 4,
      ts: NOW - 10 * 60_000,
      summary: 'Watched agents completed 3 turns with no blockers.',
    },
    spend: {
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      turns: 4,
    },
    findings: [
      {
        id: 'fnd-1',
        scribeId: 'scribe-1',
        status: 'open',
        severity: 'warning',
        category: 'stall',
        confidence: 'confirmed',
        sampleSize: 3,
        recurrenceCount: 2,
        title: 'Repeated test gate stall',
        summary: 'Agent retried the same failing command three times without changing inputs.',
        evidenceRefs: [{ agentId: 'webapp-lead', model: 'codex-mini', excerpt: 'exit code 75 repeated' }],
        relatedFindingIds: [],
        corrections: [],
        suppressedCount: 0,
        createdAt: NOW - 30 * 60_000,
        updatedAt: NOW - 5 * 60_000,
      },
      {
        id: 'fnd-2',
        scribeId: 'scribe-1',
        status: 'open',
        severity: 'info',
        category: 'drift',
        confidence: 'hypothesis',
        sampleSize: 1,
        recurrenceCount: 1,
        title: 'Possible instruction ambiguity',
        summary: 'Single pass showed hesitation around branch naming.',
        evidenceRefs: [{ agentId: 'webapp-lead' }],
        relatedFindingIds: [],
        corrections: [],
        suppressedCount: 0,
        createdAt: NOW - 20 * 60_000,
        updatedAt: NOW - 20 * 60_000,
      },
    ],
    openFindingsCount: 2,
    createdAt: NOW - 60 * 60_000,
    updatedAt: NOW - 5 * 60_000,
    createdBy: 'user',
    ...overrides,
  };
}

describe('ScribeCard (#4756)', () => {
  it('renders target, brief, goals, status, latest episode, expiry, spend unknown (never 0), and findings', () => {
    const onUpdate = vi.fn(async () => {});
    const onExtend = vi.fn(async () => {});
    const onStop = vi.fn(async () => {});
    const onUpdateFinding = vi.fn(async () => {});

    render(
      <ScribeCard
        scribe={makeScribe()}
        nowMs={NOW}
        onUpdate={onUpdate}
        onExtend={onExtend}
        onStop={onStop}
        onUpdateFinding={onUpdateFinding}
      />,
    );

    expect(screen.getByTestId('scribe-status-scribe-1')).toHaveTextContent('Idle');
    expect(screen.getByTestId('scribe-passes-scribe-1')).toHaveTextContent('4 passes');
    expect(screen.getByTestId('scribe-targets-scribe-1')).toHaveTextContent('webapp-lead, Computer Studio');
    expect(screen.getByTestId('scribe-brief-scribe-1')).toHaveTextContent('Watch active agents for stalls');
    expect(screen.getByTestId('scribe-goals-scribe-1')).toHaveTextContent('Spot stalls early');
    expect(screen.getByTestId('scribe-latest-episode-scribe-1')).toHaveTextContent('Watched agents completed 3 turns');
    expect(screen.getByTestId('scribe-expiry-scribe-1')).toHaveTextContent('3h left');

    // Absent spend figures render as unknown, NEVER 0
    expect(screen.getByTestId('scribe-spend-input-scribe-1')).toHaveTextContent('Input unknown');
    expect(screen.getByTestId('scribe-spend-output-scribe-1')).toHaveTextContent('Output unknown');
    expect(screen.getByTestId('scribe-spend-cached-scribe-1')).toHaveTextContent('Cached unknown');
    expect(screen.getByTestId('scribe-spend-reasoning-scribe-1')).toHaveTextContent('Reasoning unknown');

    // Findings badges, sample size n, recurrence, evidence
    const f1 = screen.getByTestId('scribe-finding-fnd-1');
    expect(within(f1).getByTestId('scribe-finding-confidence-fnd-1')).toHaveTextContent('Confirmed');
    expect(f1).toHaveTextContent('n = 3');
    expect(f1).toHaveTextContent('2 occurrences');
    expect(within(f1).getByTestId('scribe-finding-evidence-fnd-1')).toHaveTextContent('1 evidence ref · webapp-lead · codex-mini · exit code 75 repeated');

    const f2 = screen.getByTestId('scribe-finding-fnd-2');
    expect(within(f2).getByTestId('scribe-finding-confidence-fnd-2')).toHaveTextContent('Hypothesis');
    expect(f2).toHaveTextContent('n = 1');
  });

  it('shows distinct host_offline state when a watched remote computer disconnects', () => {
    const scribe = makeScribe({
      inactivityStatus: {
        rules: [{ id: 'r1', kind: 'no_progress', thresholdMinutes: 30, notifyOnHostOffline: true }],
        activeWaits: [],
        lastActivityAt: NOW - 15 * 60_000,
        hostOffline: [{ machineId: 'studio', deviceName: 'Studio Mac', since: NOW - 5 * 60_000 }],
      },
    });
    render(
      <ScribeCard
        scribe={scribe}
        nowMs={NOW}
        onUpdate={vi.fn(async () => {})}
        onExtend={vi.fn(async () => {})}
        onStop={vi.fn(async () => {})}
        onUpdateFinding={vi.fn(async () => {})}
      />,
    );

    expect(screen.getByTestId('scribe-host-offline-scribe-1')).toHaveTextContent('Host offline (Studio Mac)');
    expect(screen.getByTestId('scribe-host-offline-scribe-1')).toHaveTextContent('host_offline');
  });

  it('supports inline brief/goals edit, Extend, Stop now, and Close/Dismiss finding actions', async () => {
    const onUpdate = vi.fn(async () => {});
    const onExtend = vi.fn(async () => {});
    const onStop = vi.fn(async () => {});
    const onUpdateFinding = vi.fn(async () => {});

    render(
      <ScribeCard
        scribe={makeScribe()}
        nowMs={NOW}
        onUpdate={onUpdate}
        onExtend={onExtend}
        onStop={onStop}
        onUpdateFinding={onUpdateFinding}
      />,
    );

    // Edit brief and goals
    fireEvent.click(screen.getByTestId('scribe-edit-brief-scribe-1'));
    fireEvent.change(screen.getByTestId('scribe-brief-input-scribe-1'), { target: { value: 'Updated brief text' } });
    fireEvent.change(screen.getByTestId('scribe-goals-input-scribe-1'), { target: { value: 'Goal A\nGoal B' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('scribe-brief-save-scribe-1'));
    });
    expect(onUpdate).toHaveBeenCalledWith('scribe-1', {
      title: 'Overnight Watch',
      brief: 'Updated brief text',
      goals: ['Goal A', 'Goal B'],
    });

    // Extend
    fireEvent.change(screen.getByTestId('scribe-extend-select-scribe-1'), { target: { value: '60' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('scribe-extend-scribe-1'));
    });
    expect(onExtend).toHaveBeenCalledWith('scribe-1', 60);

    // Stop now
    await act(async () => {
      fireEvent.click(screen.getByTestId('scribe-stop-scribe-1'));
    });
    expect(onStop).toHaveBeenCalledWith('scribe-1');

    // Close and Dismiss findings
    await act(async () => {
      fireEvent.click(screen.getByTestId('scribe-finding-close-fnd-1'));
    });
    expect(onUpdateFinding).toHaveBeenCalledWith('fnd-1', 'closed');

    await act(async () => {
      fireEvent.click(screen.getByTestId('scribe-finding-dismiss-fnd-2'));
    });
    expect(onUpdateFinding).toHaveBeenCalledWith('fnd-2', 'dismissed');
  });

  it('hides Extend, Stop now, and Edit controls for expired or stopped scribes', () => {
    render(
      <ScribeCard
        scribe={makeScribe({ status: 'expired', uiStatus: 'expired' })}
        nowMs={NOW}
        onUpdate={vi.fn(async () => {})}
        onExtend={vi.fn(async () => {})}
        onStop={vi.fn(async () => {})}
        onUpdateFinding={vi.fn(async () => {})}
      />,
    );

    expect(screen.getByTestId('scribe-status-scribe-1')).toHaveTextContent('Expired');
    expect(screen.queryByTestId('scribe-extend-scribe-1')).toBeNull();
    expect(screen.queryByTestId('scribe-stop-scribe-1')).toBeNull();
    expect(screen.queryByTestId('scribe-edit-brief-scribe-1')).toBeNull();
  });
});
