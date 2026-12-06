import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ScribeOverview } from '../../../shared/scribe-ui';
import { ScribeSettingsSection } from './ScribeSettingsSection';

function makeOverview(overrides: Partial<ScribeOverview> = {}): ScribeOverview {
  return {
    settings: {
      enabled: true,
      rawMaxBytes: 50 * 1024 * 1024,
      episodesMaxBytes: 20 * 1024 * 1024,
      defaultInactivityAlert: {
        enabled: false,
        kind: 'no_progress',
        thresholdMinutes: 30,
        notifyOnHostOffline: true,
      },
    },
    storage: {
      rawBytes: 12 * 1024 * 1024,
      rawMaxBytes: 50 * 1024 * 1024,
      rawSegmentCount: 14,
      episodesBytes: 3 * 1024 * 1024,
      episodesMaxBytes: 20 * 1024 * 1024,
      episodesSegmentCount: 4,
      findingsBytes: 8192,
      findingsCount: 2,
      openFindingsCount: 2,
      activeScribesCount: 1,
    },
    scribes: [
      {
        id: 's-open',
        title: 'Watch with finding',
        status: 'active',
        uiStatus: 'idle',
        brief: 'Watch for stalls',
        goals: [],
        targets: [{ kind: 'all_readable' }],
        targetLabels: ['All readable'],
        expiresAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
        inactivityAlerts: [],
        inactivityStatus: { rules: [], activeWaits: [], lastActivityAt: null, hostOffline: [] },
        lastPass: 1,
        latestEpisode: null,
        spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 1 },
        findings: [
          {
            id: 'f1',
            scribeId: 's-open',
            status: 'open',
            severity: 'warning',
            category: 'stall',
            confidence: 'hypothesis',
            sampleSize: 1,
            recurrenceCount: 1,
            title: 'Agent quiet',
            summary: 'No turn ended for 30m.',
            evidenceRefs: [{ agentId: 'a1' }],
            relatedFindingIds: [],
            corrections: [],
            suppressedCount: 0,
            createdAt: 1000,
            updatedAt: 1000,
          },
        ],
        openFindingsCount: 1,
        createdAt: 1000,
        updatedAt: 1000,
      },
      {
        id: 's-quiet',
        title: 'Clean watch',
        status: 'stopped',
        uiStatus: 'stopped',
        brief: 'Finished cleanly',
        goals: [],
        targets: [{ kind: 'all_readable' }],
        targetLabels: ['All readable'],
        inactivityAlerts: [],
        inactivityStatus: { rules: [], activeWaits: [], lastActivityAt: null, hostOffline: [] },
        lastPass: 2,
        latestEpisode: null,
        spend: { inputTokens: 1000, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: 200, reasoningTokens: null, turns: 2 },
        findings: [],
        openFindingsCount: 0,
        createdAt: 900,
        updatedAt: 900,
      },
    ],
    exampleBriefs: [
      {
        id: 'overnight-watch',
        title: 'Overnight / Long-Run Watch',
        brief: 'Watch active agents for stalls.',
        goals: ['Spot stalls'],
        defaultDurationMinutes: 24 * 60,
        wakePolicy: { mode: 'coalesce', coalesceSeconds: 180 },
        builtIn: true,
        updatedAt: 1000,
      },
      {
        id: 'custom-1',
        title: 'Custom CI Brief',
        brief: 'Watch CI cleanup agents.',
        defaultDurationMinutes: 240,
        wakePolicy: { mode: 'coalesce', coalesceSeconds: 120 },
        builtIn: false,
        updatedAt: 1000,
      },
    ],
    exampleBriefsError: null,
    targetOptions: {
      agents: [{ id: 'a1', name: 'builder', projectId: 'p1', projectName: 'webapp' }],
      projects: [{ id: 'p1', name: 'webapp' }],
      machines: [{ machineId: 'studio', name: 'Studio Mac', online: true }],
    },
    activeScribesCount: 1,
    openFindingsCount: 2,
    ...overrides,
  };
}

describe('ScribeSettingsSection (#4756)', () => {
  let overview: ScribeOverview;

  beforeEach(() => {
    overview = makeOverview();
    window.clubhouse.scribe.getOverview = vi.fn(async () => overview);
    window.clubhouse.scribe.updateSettings = vi.fn(async (patch) => {
      overview = {
        ...overview,
        settings: {
          ...overview.settings,
          ...patch,
          defaultInactivityAlert: {
            ...overview.settings.defaultInactivityAlert,
            ...(patch.defaultInactivityAlert ?? {}),
          },
        },
      };
      return overview.settings;
    });
    window.clubhouse.scribe.pruneStorage = vi.fn(async () => ({
      deletedRawCount: 2,
      deletedEpisodesCount: 1,
      remainingRawBytes: 10 * 1024 * 1024,
      remainingEpisodesBytes: 2 * 1024 * 1024,
    }));
    window.clubhouse.scribe.clearStorage = vi.fn(async () => ({
      deletedRawSegments: 14,
      deletedEpisodeSegments: 0,
      deletedOpenFindings: 0,
    }));
    window.clubhouse.scribe.start = vi.fn(async () => overview);
    window.clubhouse.scribe.createBrief = vi.fn(async (input) => ({
      id: 'brief-new',
      title: input.title,
      brief: input.brief,
      defaultDurationMinutes: input.defaultDurationMinutes ?? 240,
      wakePolicy: input.wakePolicy ?? { mode: 'coalesce', coalesceSeconds: 120 },
      builtIn: false,
      updatedAt: Date.now(),
    }));
    window.clubhouse.scribe.duplicateBrief = vi.fn(async () => ({
      id: 'brief-copy',
      title: 'Overnight / Long-Run Watch (Copy)',
      brief: 'Watch active agents for stalls.',
      defaultDurationMinutes: 24 * 60,
      wakePolicy: { mode: 'coalesce' as const, coalesceSeconds: 180 },
      builtIn: false,
      updatedAt: Date.now(),
    }));
    window.clubhouse.scribe.resetBriefs = vi.fn(async () => overview.exampleBriefs);
  });

  it('toggles enablement, updates expandable storage caps, and saves default inactivity settings', async () => {
    render(<ScribeSettingsSection />);
    const enableToggle = await screen.findByTestId('scribe-enabled');
    expect(enableToggle).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('scribe-raw-cap')).toHaveValue(50);
    expect(screen.getByTestId('scribe-episodes-cap')).toHaveValue(20);
    expect(screen.getByTestId('scribe-storage-usage-summary')).toHaveTextContent('Raw 12.0 MB (14 segments)');

    await act(async () => { fireEvent.click(enableToggle); });
    expect(window.clubhouse.scribe.updateSettings).toHaveBeenCalledWith({ enabled: false });

    fireEvent.change(screen.getByTestId('scribe-raw-cap'), { target: { value: '125' } });
    fireEvent.change(screen.getByTestId('scribe-episodes-cap'), { target: { value: '45' } });
    await act(async () => { fireEvent.click(screen.getByTestId('scribe-save-caps')); });
    expect(window.clubhouse.scribe.updateSettings).toHaveBeenCalledWith({
      rawMaxBytes: 125 * 1024 * 1024,
      episodesMaxBytes: 45 * 1024 * 1024,
    });

    await act(async () => { fireEvent.click(screen.getByTestId('scribe-default-inactivity-enabled')); });
    expect(window.clubhouse.scribe.updateSettings).toHaveBeenCalledWith({
      defaultInactivityAlert: { enabled: true },
    });
  });

  it('clears raw logs without deleting open findings unless explicitly confirmed', async () => {
    render(<ScribeSettingsSection />);
    await screen.findByTestId('scribe-clear-raw');

    // First clear: keep checkbox unchecked -> confirmDeleteOpenFindings must be false
    fireEvent.click(screen.getByTestId('scribe-clear-raw'));
    const checkbox = screen.getByTestId('scribe-clear-confirm-findings') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    await act(async () => { fireEvent.click(screen.getByTestId('scribe-clear-confirm')); });
    expect(window.clubhouse.scribe.clearStorage).toHaveBeenLastCalledWith({
      raw: true,
      episodes: false,
      confirmDeleteOpenFindings: false,
    });

    // Second clear: explicitly check box -> confirmDeleteOpenFindings becomes true
    fireEvent.click(screen.getByTestId('scribe-clear-episodes'));
    fireEvent.click(screen.getByTestId('scribe-clear-confirm-findings'));
    await act(async () => { fireEvent.click(screen.getByTestId('scribe-clear-confirm')); });
    expect(window.clubhouse.scribe.clearStorage).toHaveBeenLastCalledWith({
      raw: false,
      episodes: true,
      confirmDeleteOpenFindings: true,
    });
  });

  it('supports example briefs CRUD, open-findings filter, and starting a scribe with local/remote targets', async () => {
    render(<ScribeSettingsSection />);
    await screen.findByTestId('scribe-brief-list');

    // Duplicate a built-in brief
    await act(async () => { fireEvent.click(screen.getByTestId('scribe-brief-duplicate-overnight-watch')); });
    expect(window.clubhouse.scribe.duplicateBrief).toHaveBeenCalledWith('overnight-watch');

    // Create a new custom brief
    fireEvent.click(screen.getByTestId('scribe-brief-new'));
    fireEvent.change(screen.getByTestId('scribe-brief-editor-title'), { target: { value: 'Release Watch' } });
    fireEvent.change(screen.getByTestId('scribe-brief-editor-body'), { target: { value: 'Watch release pipeline agents.' } });
    await act(async () => { fireEvent.click(screen.getByTestId('scribe-brief-editor-save')); });
    expect(window.clubhouse.scribe.createBrief).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Release Watch',
      brief: 'Watch release pipeline agents.',
    }));

    // Filter scribes by open findings
    expect(screen.getByTestId('scribe-card-s-open')).toBeInTheDocument();
    expect(screen.getByTestId('scribe-card-s-quiet')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('scribe-filter-open-findings'));
    expect(screen.getByTestId('scribe-card-s-open')).toBeInTheDocument();
    expect(screen.queryByTestId('scribe-card-s-quiet')).toBeNull();

    // Open Start a scribe form, add a remote machine target, and submit
    fireEvent.click(screen.getByTestId('scribe-start-toggle'));
    fireEvent.change(screen.getByTestId('scribe-target-kind'), { target: { value: 'machine' } });
    fireEvent.click(screen.getByTestId('scribe-add-target'));
    fireEvent.change(screen.getByTestId('scribe-start-title'), { target: { value: 'Studio watch' } });
    fireEvent.change(screen.getByTestId('scribe-start-brief'), { target: { value: 'Watch Studio agents for stalls.' } });
    await act(async () => { fireEvent.click(screen.getByTestId('scribe-start-submit')); });

    await waitFor(() => expect(window.clubhouse.scribe.start).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Studio watch',
      brief: 'Watch Studio agents for stalls.',
      targets: [{ kind: 'all_readable' }, { kind: 'machine', machineId: 'studio' }],
    })));
  });
});
