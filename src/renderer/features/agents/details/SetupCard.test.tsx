import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import type {
  ManagedAgentSetup,
  ManagedAgentStatus,
  ManagedPartKind,
  ManagedPartSummary,
  ManagedTemplate,
} from '../../../../shared/managed-agents-types';
import { useAgentStore } from '../../../stores/agentStore';
import { useChatIdleSettingsStore } from '../../../stores/chatIdleSettingsStore';
import { PENDING_RESTART_NOTE, RESTART_FAILURE_NOTICE, resetPendingRestarts } from '../../managed/restart';
import { useAgentSettingsPages } from '../agentSettingsPages';
import { useAgentDetailsStore } from './detailsStore';
import { SETUP_WAITING_NOTE, SetupCard, partNames, setupSummary } from './SetupCard';
import type { useAutoSleep } from './useAutoSleep';

const m = () => window.clubhouse.managed;

const sampleAgent: Agent = {
  id: 'agent-1',
  projectId: 'proj-1',
  name: 'ada',
  kind: 'durable',
  status: 'running',
  color: 'indigo',
  orchestrator: 'claude-code',
};

function makeSetup(overrides: Partial<ManagedAgentSetup> = {}): ManagedAgentSetup {
  return {
    version: 1,
    blocks: ['b1', 'b2'],
    skills: ['s1'],
    mcps: ['m1'],
    ...overrides,
  };
}

function makePart(id: string, kind: ManagedPartKind, name: string): ManagedPartSummary {
  return {
    id,
    kind,
    name,
    description: '',
    builtin: false,
    revision: 1,
    updatedAt: '2026-12-20T00:00:00.000Z',
    usedBy: [],
    templates: [],
    preview: '',
  };
}

function makeTemplate(overrides: Partial<ManagedTemplate> & { usedBy?: number } = {}): ManagedTemplate & { usedBy: number } {
  return {
    id: 'tpl-1',
    name: 'Release lead',
    description: '',
    builtin: false,
    setup: { blocks: [], skills: [], mcps: [] },
    settings: {},
    usedBy: 1,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<ManagedAgentStatus> = {}): ManagedAgentStatus {
  return {
    managed: true,
    running: true,
    waiting: false,
    changes: [],
    cliChanged: false,
    ...overrides,
  };
}

function makeAutoSleep(overrides: Partial<ReturnType<typeof useAutoSleep>> = {}): ReturnType<typeof useAutoSleep> {
  return {
    config: null,
    loaded: true,
    update: vi.fn(async () => {}),
    runsIn: 'Chat',
    showAutoSleep: true,
    idle: 'inherit',
    chatFlag: true,
    nextRuntime: null,
    summary: 'Sleeps after 30 min',
    onChange: vi.fn(async () => {}),
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetPendingRestarts();
  useAgentDetailsStore.setState({ open: true, settingsOpen: true, focus: null });
  useAgentSettingsPages.getState().reset();
  useAgentSettingsPages.getState().setRequestedPage(null);
  useAgentStore.setState({ agents: { [sampleAgent.id]: sampleAgent }, agentSettingsOpenFor: null });
  useChatIdleSettingsStore.setState({ idleTimeoutMinutes: 30 } as never);
  window.clubhouse.settings.get = vi.fn(async () => ({ idleTimeoutMinutes: 30 })) as never;
});

afterEach(() => {
  cleanup();
  resetPendingRestarts();
  localStorage.clear();
  useAgentDetailsStore.setState({ open: false, settingsOpen: false, focus: null });
  useAgentSettingsPages.getState().reset();
  useAgentStore.setState({ agents: {}, agentSettingsOpenFor: null });
});

describe('setupSummary', () => {
  it('formats Managed with optional template name and singular/plural waiting counts', () => {
    expect(setupSummary(null, 0)).toBe('Managed');
    expect(setupSummary('Release lead', 0)).toBe('Managed · Release lead');
    expect(setupSummary(null, 1)).toBe('Managed · 1 change waiting');
    expect(setupSummary('Release lead', 3)).toBe('Managed · Release lead · 3 changes waiting');
  });
});

describe('partNames', () => {
  it('returns empty counts when parts are not loaded yet', () => {
    expect(partNames(['a', 'b'], null)).toEqual({ names: [], missing: 0 });
  });

  it('preserves setup order and counts ids missing from the library', () => {
    const parts = [makePart('b', 'skill', 'Beta'), makePart('a', 'skill', 'Alpha')];
    expect(partNames(['a', 'gone', 'b', 'also-gone'], parts)).toEqual({
      names: ['Alpha', 'Beta'],
      missing: 2,
    });
    expect(partNames([], parts)).toEqual({ names: [], missing: 0 });
  });
});

describe('SetupCard', () => {
  it('renders ready state, collapses/expands via the header toggle, and shows summary with template and autoSleep', async () => {
    useAgentDetailsStore.setState({ settingsOpen: false });
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [makeTemplate()] });
    vi.spyOn(m(), 'listParts').mockImplementation(async (kind) => ({
      ok: true,
      value: kind === 'skill'
        ? [makePart('s1', 'skill', 'Code review')]
        : kind === 'mcp'
          ? [makePart('m1', 'mcp', 'GitHub')]
          : [],
    }));
    vi.spyOn(m(), 'status').mockResolvedValue({ ok: true, value: makeStatus() });

    render(
      <SetupCard
        agent={sampleAgent}
        projectPath="/repo/app"
        setup={makeSetup({ templateId: 'tpl-1', blocks: ['b1'], skills: ['s1'], mcps: ['m1'] })}
        runsOn="Claude Code · Opus"
        context="200k"
        autoSleep={makeAutoSleep()}
      />,
    );

    const toggle = screen.getByTestId('details-card-settings-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() => {
      expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Managed · Release lead · Sleeps after 30 min');
    });
    expect(screen.queryByTestId('details-setup-managed')).not.toBeInTheDocument();

    // Expand card
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(useAgentDetailsStore.getState().settingsOpen).toBe(true);
    expect(screen.getByTestId('details-setup-managed')).toHaveTextContent('By Clubhouse');
    expect(screen.getByTestId('details-setup-template')).toHaveTextContent('Release lead');
    expect(screen.getByTestId('details-setup-instructions')).toHaveTextContent('1 block');
    await waitFor(() => expect(screen.getByTestId('details-setup-skills')).toHaveTextContent('Code review'));
    expect(screen.getByTestId('details-setup-mcp')).toHaveTextContent('GitHub');
    expect(screen.getByTestId('details-setup-runs-on')).toHaveTextContent('Claude Code · Opus');
    expect(screen.getByTestId('details-setup-context')).toHaveTextContent('200k');
    expect(screen.getByTestId('details-setting-auto-sleep')).toBeInTheDocument();
    expect(screen.queryByTestId('details-setup-restart')).not.toBeInTheDocument();
  });

  it('shows Loading before library parts resolve, then renders missing part counts and empty None labels', async () => {
    let resolveSkills!: (v: { ok: true; value: ManagedPartSummary[] }) => void;
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listParts').mockImplementation((kind) => {
      if (kind === 'skill') return new Promise((r) => { resolveSkills = r; });
      return Promise.resolve({ ok: true, value: [] });
    });
    vi.spyOn(m(), 'status').mockResolvedValue({ ok: true, value: makeStatus() });

    render(
      <SetupCard
        agent={sampleAgent}
        projectPath="/repo/app"
        setup={makeSetup({ blocks: [], skills: ['s1', 'missing-skill'], mcps: [] })}
        runsOn="Codex"
      />,
    );

    expect(screen.getByTestId('details-setup-template')).toHaveTextContent('None');
    expect(screen.getByTestId('details-setup-instructions')).toHaveTextContent('0 blocks');
    expect(screen.getByTestId('details-setup-skills')).toHaveTextContent('Loading');
    expect(screen.getByTestId('details-setup-mcp')).toHaveTextContent('None');
    expect(screen.queryByTestId('details-setup-context')).not.toBeInTheDocument();

    await act(async () => {
      resolveSkills({ ok: true, value: [makePart('s1', 'skill', 'Lint')] });
    });

    await waitFor(() => {
      expect(screen.getByTestId('details-setup-skills')).toHaveTextContent('Lint, 1 no longer in the library');
    });
  });

  it('renders helper Built from line with added/removed parts and template/setup attribution notes', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({
      ok: true,
      value: [makeTemplate({ id: 'tpl-helper', name: 'Helper', updatedBy: 'Dispatcher', updatedAt: new Date().toISOString() })],
    });
    vi.spyOn(m(), 'listParts').mockImplementation(async (kind) => ({
      ok: true,
      value: kind === 'mcp'
        ? [makePart('m-pw', 'mcp', 'Playwright')]
        : kind === 'skill'
          ? [makePart('s-rev', 'skill', 'code-review')]
          : [],
    }));
    vi.spyOn(m(), 'status').mockResolvedValue({ ok: true, value: makeStatus() });

    const { rerender } = render(
      <SetupCard
        agent={sampleAgent}
        projectPath="/repo/app"
        setup={makeSetup({
          templateId: 'tpl-helper',
          helperChanges: { added: ['m-pw'], removed: ['s-rev'] },
          updatedBy: 'Dispatcher',
          updatedAt: new Date().toISOString(),
        })}
        runsOn="Claude Code"
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('details-setup-built-from')).toHaveTextContent('Helper template, plus Playwright, minus code-review');
    });
    expect(screen.queryByTestId('details-setup-template')).not.toBeInTheDocument();
    expect(screen.getByTestId('details-setup-changed')).toHaveTextContent(/Changed by Dispatcher/);

    // Without helperChanges, shows Template row with template attribution
    rerender(
      <SetupCard
        agent={sampleAgent}
        projectPath="/repo/app"
        setup={makeSetup({ templateId: 'tpl-helper', helperChanges: { added: [], removed: [] } })}
        runsOn="Claude Code"
      />,
    );
    expect(screen.getByTestId('details-setup-template')).toHaveTextContent('Helper');
    expect(screen.getByTestId('details-setup-template-changed')).toHaveTextContent(/Template changed by Dispatcher/);
  });

  it('shows waiting changes, status live region, and triggers idle/fresh restarts', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'isWorking').mockResolvedValue({ ok: true, value: false });
    const statusSpy = vi.spyOn(m(), 'status').mockResolvedValue({
      ok: true,
      value: makeStatus({ waiting: true, running: true, cliChanged: true, changes: ['Coding standards was edited', 'CLI changed'] }),
    });
    const restartSpy = vi.spyOn(m(), 'restart').mockResolvedValue({ ok: true, value: { resumed: false } });

    const { rerender } = render(
      <SetupCard agent={sampleAgent} projectPath="/repo/app" setup={makeSetup()} runsOn="Claude Code" />,
    );

    await waitFor(() => expect(screen.getByTestId('details-setup-waiting')).toBeInTheDocument());
    expect(screen.getByTestId('details-setup-waiting')).toHaveTextContent('Coding standards was edited');
    expect(screen.getByTestId('details-setup-waiting')).toHaveTextContent('CLI changed');
    expect(screen.getByTestId('details-setup-note')).toHaveTextContent(SETUP_WAITING_NOTE);
    expect(screen.getByTestId('details-setup-live')).toHaveAttribute('role', 'status');
    expect(screen.getByTestId('details-setup-live')).toHaveTextContent(SETUP_WAITING_NOTE);
    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Managed · 2 changes waiting');

    // Clicking Restart passes fresh: true because cliChanged is true
    fireEvent.click(screen.getByTestId('details-setup-restart'));
    await waitFor(() => expect(restartSpy).toHaveBeenCalledWith('/repo/app', 'agent-1', { fresh: true }));

    // Empty changes list while waiting falls back to "Setup changed" and 1 change waiting in summary
    statusSpy.mockResolvedValue({
      ok: true,
      value: makeStatus({ waiting: true, running: true, cliChanged: false, changes: [] }),
    });
    rerender(<SetupCard agent={{ ...sampleAgent, id: 'agent-2' }} projectPath="/repo/app" setup={makeSetup()} runsOn="Claude Code" />);
    await waitFor(() => expect(screen.getByTestId('details-setup-waiting')).toHaveTextContent('Setup changed'));
    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Managed · 1 change waiting');
  });

  it('prompts when restarting a mid-turn agent, shows pending restart note, and renders restart errors in role=alert', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'status').mockResolvedValue({
      ok: true,
      value: makeStatus({ waiting: true, running: true, changes: ['Skills updated'] }),
    });
    vi.spyOn(m(), 'isWorking').mockResolvedValue({ ok: true, value: true });

    let finishRestart!: (v: { ok: false; code: 'failed'; message: string }) => void;
    vi.spyOn(m(), 'restart').mockImplementation(() => new Promise((r) => { finishRestart = r; }));

    await act(async () => {
      render(<SetupCard agent={sampleAgent} projectPath="/repo/app" setup={makeSetup()} runsOn="Claude Code" />);
    });

    fireEvent.click(await screen.findByTestId('details-setup-restart'));
    const confirm = await screen.findByTestId('managed-restart-confirm');
    expect(confirm).toHaveTextContent('Restart ada?');

    fireEvent.click(screen.getByTestId('managed-restart-when-turn-ends'));
    await waitFor(() => expect(screen.getByTestId('details-setup-note')).toHaveTextContent(PENDING_RESTART_NOTE));
    expect(screen.getByTestId('details-setup-live')).toHaveTextContent(PENDING_RESTART_NOTE);

    await act(async () => {
      finishRestart({ ok: false, code: 'failed', message: 'Process failed to stop' });
    });

    const err = await screen.findByTestId('details-setup-error');
    expect(err).toHaveAttribute('role', 'alert');
    expect(err).toHaveTextContent(RESTART_FAILURE_NOTICE);
  });

  it('opens agent settings to instructions or settings when action buttons are clicked', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(m(), 'status').mockResolvedValue({ ok: true, value: makeStatus() });

    await act(async () => {
      render(<SetupCard agent={sampleAgent} projectPath="/repo/app" setup={makeSetup()} runsOn="Claude Code" />);
    });

    fireEvent.click(screen.getByTestId('details-setup-open-builder'));
    expect(useAgentSettingsPages.getState().requestedPage).toEqual({ agentId: 'agent-1', page: 'instructions' });
    expect(useAgentStore.getState().agentSettingsOpenFor).toBe('agent-1');

    fireEvent.click(screen.getByTestId('details-setup-open-settings'));
    expect(useAgentSettingsPages.getState().requestedPage).toEqual({ agentId: 'agent-1', page: 'settings' });
    expect(useAgentStore.getState().agentSettingsOpenFor).toBe('agent-1');
  });
});
