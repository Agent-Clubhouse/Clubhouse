import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useUIStore } from '../../stores/uiStore';
import { DispatcherScribeCard } from './DispatcherScribeCard';

describe('DispatcherScribeCard (#4756)', () => {
  beforeEach(() => {
    useUIStore.setState({
      explorerTab: 'agents',
      settingsContext: 'app',
      settingsSubPage: 'display',
      dispatcherOpen: true,
    });
  });

  it('shows active scribe count, open findings count, and navigates to Settings > Dispatcher', async () => {
    window.clubhouse.scribe.getOverview = vi.fn(async () => ({
      settings: {
        enabled: true,
        rawMaxBytes: 50 * 1024 * 1024,
        episodesMaxBytes: 20 * 1024 * 1024,
        defaultInactivityAlert: { enabled: false, kind: 'no_progress' as const, thresholdMinutes: 30, notifyOnHostOffline: true },
      },
      storage: {
        rawBytes: 0,
        rawMaxBytes: 50 * 1024 * 1024,
        rawSegmentCount: 0,
        episodesBytes: 0,
        episodesMaxBytes: 20 * 1024 * 1024,
        episodesSegmentCount: 0,
        findingsBytes: 0,
        findingsCount: 3,
        openFindingsCount: 3,
        activeScribesCount: 2,
      },
      scribes: [
        {
          id: 's1',
          title: 'Overnight Watch',
          status: 'active' as const,
          uiStatus: 'running' as const,
          brief: 'Watch agents',
          goals: [],
          targets: [{ kind: 'all_readable' as const }],
          targetLabels: ['All readable'],
          inactivityAlerts: [],
          inactivityStatus: { rules: [], activeWaits: [], lastActivityAt: null, hostOffline: [] },
          lastPass: 2,
          latestEpisode: null,
          spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 2 },
          findings: [],
          openFindingsCount: 2,
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 's2',
          title: 'Playbook Builder',
          status: 'active' as const,
          uiStatus: 'idle' as const,
          brief: 'Build playbook',
          goals: [],
          targets: [{ kind: 'all_readable' as const }],
          targetLabels: ['All readable'],
          inactivityAlerts: [],
          inactivityStatus: { rules: [], activeWaits: [], lastActivityAt: null, hostOffline: [] },
          lastPass: 1,
          latestEpisode: null,
          spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 1 },
          findings: [],
          openFindingsCount: 1,
          createdAt: 900,
          updatedAt: 900,
        },
      ],
      exampleBriefs: [],
      exampleBriefsError: null,
      targetOptions: { agents: [], projects: [], machines: [] },
      activeScribesCount: 2,
      openFindingsCount: 3,
    }));

    render(<DispatcherScribeCard open onToggle={() => {}} />);

    expect(await screen.findByTestId('details-card-scribe-summary')).toHaveTextContent('2 active, 3 open findings');
    expect(screen.getByTestId('dispatcher-scribe-active-count')).toHaveTextContent('2');
    expect(screen.getByTestId('dispatcher-scribe-open-findings-count')).toHaveTextContent('3 open');
    expect(screen.getByTestId('dispatcher-scribe-active-list')).toHaveTextContent('Overnight Watch');

    await act(async () => {
      fireEvent.click(screen.getByTestId('dispatcher-scribe-open-settings'));
    });

    const ui = useUIStore.getState();
    expect(ui.settingsContext).toBe('app');
    expect(ui.settingsSubPage).toBe('dispatcher');
    expect(ui.explorerTab).toBe('settings');
    expect(ui.dispatcherOpen).toBe(false);
  });

  it('shows turned off and marks still-active scribes as Paused when Scribe is disabled', async () => {
    window.clubhouse.scribe.getOverview = vi.fn(async () => ({
      settings: {
        enabled: false,
        rawMaxBytes: 50 * 1024 * 1024,
        episodesMaxBytes: 20 * 1024 * 1024,
        defaultInactivityAlert: { enabled: false, kind: 'no_progress' as const, thresholdMinutes: 30, notifyOnHostOffline: true },
      },
      storage: {
        rawBytes: 0,
        rawMaxBytes: 50 * 1024 * 1024,
        rawSegmentCount: 0,
        episodesBytes: 0,
        episodesMaxBytes: 20 * 1024 * 1024,
        episodesSegmentCount: 0,
        findingsBytes: 0,
        findingsCount: 1,
        openFindingsCount: 1,
        activeScribesCount: 1,
      },
      scribes: [
        {
          id: 's1',
          title: 'Overnight Watch',
          status: 'active' as const,
          uiStatus: 'idle' as const,
          brief: 'Watch agents',
          goals: [],
          targets: [{ kind: 'all_readable' as const }],
          targetLabels: ['All readable'],
          inactivityAlerts: [],
          inactivityStatus: { rules: [], activeWaits: [], lastActivityAt: null, hostOffline: [] },
          lastPass: 2,
          latestEpisode: null,
          spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 2 },
          findings: [],
          openFindingsCount: 1,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
      exampleBriefs: [],
      exampleBriefsError: null,
      targetOptions: { agents: [], projects: [], machines: [] },
      activeScribesCount: 1,
      openFindingsCount: 1,
    }));

    render(<DispatcherScribeCard open onToggle={() => {}} />);

    expect(await screen.findByTestId('details-card-scribe-summary')).toHaveTextContent('turned off, 1 open finding');
    expect(screen.getByTestId('dispatcher-scribe-active-list')).toHaveTextContent('Paused');
    expect(screen.getByText(/Scribe is turned off/)).toBeInTheDocument();
  });
});
