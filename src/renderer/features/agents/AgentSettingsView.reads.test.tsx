/**
 * What the settings view reads and when it renders (#4352): one config read per
 * revision, and no re-render for other agents or a streamed reply.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useChatStore, type ChatViewState } from '../../stores/chatStore';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { AgentSettingsView } from './AgentSettingsView';

// Children with reads of their own are left out, so every call counted here is the view's.
vi.mock('./helpers/AgentHelpersSettings', () => ({ AgentHelpersSettings: () => null }));
vi.mock('./AgentGrantsSettings', () => ({ AgentGrantsSettings: () => null }));
vi.mock('./CliConfigScopesSection', () => ({ CliConfigScopesSection: () => null }));
vi.mock('./AgentConfigRecoveryNotice', () => ({ AgentConfigRecoveryNotice: () => null }));
vi.mock('../actions/AgentActionsPage', () => ({ AgentActionsPage: () => null }));
vi.mock('../managed/ManagedGeneralSection', () => ({ ManagedGeneralSection: () => null }));
vi.mock('./McpJsonSection', () => ({ McpJsonSection: () => null }));
vi.mock('../../components/SettingsMonacoEditor', () => ({ SettingsMonacoEditor: () => null }));

/** Rendered once by every render of the view, so its calls count them. */
const { viewRendered, quickCommitted } = vi.hoisted(() => ({ viewRendered: vi.fn(), quickCommitted: vi.fn() }));
vi.mock('./SkillsSection', () => ({ SkillsSection: () => { viewRendered(); return null; } }));
// Observe a real consumer commit, not the Reload trigger's render of the old draft.
vi.mock('./settings/QuickDefaultsPage', async (importOriginal) => {
  const { QuickDefaultsPage } = await importOriginal<typeof import('./settings/QuickDefaultsPage')>();
  const { useLayoutEffect } = await import('react');
  return {
    QuickDefaultsPage: (props: Parameters<typeof QuickDefaultsPage>[0]) => {
      useLayoutEffect(() => { quickCommitted(props.quick.value); }, [props.quick.value]);
      return <QuickDefaultsPage {...props} />;
    },
  };
});

const agent: Agent = {
  id: 'agent-1', projectId: 'proj-1', name: 'bold-falcon', kind: 'durable', status: 'running', color: 'indigo',
  worktreePath: '/project/.clubhouse/agents/bold-falcon', model: 'sonnet',
};
const other: Agent = { ...agent, id: 'agent-2', name: 'quiet-otter', status: 'sleeping' };
const saved = {
  id: 'agent-1', model: 'sonnet', contextWindow: '500000', access: 'auto', runtimeMode: 'terminal', mcpIds: ['fs'],
  autoRouting: { enabled: true, level: 'hard', providerOrder: ['claude-code'] },
};
const chat = {
  agentId: 'agent-1', sessionId: 's1', level: 'ask', provider: 'claude-code', cliVersion: '1.0.0',
  driver: null, nativeSessionId: null, lastSeq: {}, items: [],
} as unknown as ChatViewState;

let managedChanged: Array<() => void> = [];

/** The panel above the view, which re-renders on any agent's change. */
function Panel() {
  const agents = useAgentStore((s) => s.agents);
  return <AgentSettingsView agent={agents[agent.id]} />;
}

const reads = () => vi.mocked(window.clubhouse.agent.getDurableConfig).mock.calls.length;

const independentReads = () => [
  vi.mocked(window.clubhouse.agent.getModelOptions),
  vi.mocked(window.clubhouse.agent.getContextWindowOptions),
  vi.mocked(window.clubhouse.app.getExperimentalSettings),
  vi.mocked(window.clubhouse.app.getDefaultAccess),
  vi.mocked(window.clubhouse.agentSettings.readInstructions),
  vi.mocked(window.clubhouse.agentSettings.readPermissions),
  vi.mocked(window.clubhouse.project.readMcpCatalog),
];

/** Join siblings even after rejection, including reads started by the resulting effects. */
async function joinReads(includeConfig = true) {
  const joined = new Set<unknown>();
  let failure: { error: unknown } | undefined;
  for (;;) {
    const mocks: Array<{ mock: { results: ReadonlyArray<{ type: string; value: unknown }> } }> = independentReads();
    if (includeConfig) mocks.push(vi.mocked(window.clubhouse.agent.getDurableConfig));
    const pending = mocks.flatMap((mock) => mock.mock.results
      .filter((result) => result.type === 'return' && !joined.has(result.value))
      .map((result) => result.value));
    if (pending.length === 0) break;
    pending.forEach((promise) => joined.add(promise));
    const results: PromiseSettledResult<unknown>[] = [];
    await act(async () => { results.push(...await Promise.allSettled(pending)); });
    for (const result of results) {
      if (result.status === 'rejected' && !failure) failure = { error: result.reason };
    }
  }
  if (failure) throw failure.error;
}

/** Fulfill only after the trigger and independent reads settle; then require a fresh quick-draft commit. */
async function readRevision(start: () => void, quickReload = true) {
  const mock = vi.mocked(window.clubhouse.agent.getDurableConfig);
  const original = mock.getMockImplementation();
  const before = reads();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let cleanupFailure: { error: unknown } | undefined;
  try {
    if (!original) throw new Error('Expected the config read implementation.');
    mock.mockImplementation((...args) => gate.then(() => original(...args)));
    start();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await joinReads(false);
    const commitsBeforeFulfillment = quickCommitted.mock.calls.length;
    const priorDraft = quickCommitted.mock.lastCall?.[0];
    await act(async () => { release(); await gate; });
    await joinReads();
    mock.mock.calls.slice(before).forEach((args) => expect(args).toEqual(['/project', agent.id]));
    const results = await Promise.all(mock.mock.results.slice(before).map((result) => {
      expect(result.type).toBe('return');
      return result.value;
    }));
    results.forEach((config) => expect(config?.id).toBe(agent.id));
    if (quickReload) {
      expect(quickCommitted.mock.calls.length).toBeGreaterThan(commitsBeforeFulfillment);
      expect(quickCommitted.mock.lastCall?.[0]).not.toBe(priorDraft);
    }
  } finally {
    try {
      release();
      await joinReads();
    } catch (error) {
      cleanupFailure = { error };
    }
    try {
      if (original) mock.mockImplementation(original);
    } catch (error) {
      cleanupFailure ??= { error };
    }
  }
  // A body exception bypasses this line, preserving even a thrown undefined/null.
  if (cleanupFailure) throw cleanupFailure.error;
}

async function mountReady() {
  await readRevision(() => { render(<Panel />); });
  await waitFor(() => {
    for (const read of independentReads().filter((read) => read !== window.clubhouse.agent.getContextWindowOptions)) {
      expect(read).toHaveBeenCalled();
    }
    expect(screen.getByLabelText('Instructions')).toHaveValue('Agent instructions');
    expect(screen.getByLabelText('Allowed tools, one per line', { selector: '#agent-settings-perm-allow' })).toHaveValue('');
    expect(within(screen.getByLabelText('Model', { selector: '#agent-settings-model' })).getByRole('option', { name: 'Sonnet' })).toBeInTheDocument();
    expect(within(screen.getByLabelText('View')).getByRole('option', { name: 'Chat' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Filesystem' })).toBeChecked();
    expect(screen.getByLabelText('Extra instructions')).toHaveValue('');
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  managedChanged = [];
  useChromeFlagStore.setState({ enabled: false });
  useAgentStore.setState({ agents: { [agent.id]: agent, [other.id]: other }, agentSettingsOpenFor: agent.id, agentIcons: {} });
  useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }], activeProjectId: 'proj-1' });
  useChatStore.setState({ agents: { [agent.id]: chat } });
  useOrchestratorStore.setState({
    availability: {}, enabled: ['claude-code'],
    allOrchestrators: [{
      id: 'claude-code', displayName: 'Claude Code', shortName: 'CC',
      capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
    } as never],
  });
  window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
  vi.spyOn(window.clubhouse.app, 'getDefaultAccess');
  window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue(saved);
  window.clubhouse.agent.getModelOptions = vi.fn().mockResolvedValue([{ id: 'default', label: 'Default' }, { id: 'sonnet', label: 'Sonnet' }]);
  window.clubhouse.agent.getContextWindowOptions = vi.fn().mockResolvedValue({ configurable: false, state: 'unsupported', label: 'Context', reason: 'No context setting.' });
  window.clubhouse.agentSettings.readInstructions = vi.fn().mockResolvedValue({ text: 'Agent instructions', token: 'a'.repeat(64) });
  window.clubhouse.agentSettings.readPermissions = vi.fn().mockResolvedValue({ allow: [] });
  window.clubhouse.project.readMcpCatalog = vi.fn().mockResolvedValue([{ id: 'fs', name: 'Filesystem', command: 'fs' }]);
  vi.spyOn(window.clubhouse.managed, 'onChanged').mockImplementation((callback) => {
    const listener = () => callback({} as never);
    managedChanged.push(listener);
    return () => { managedChanged = managedChanged.filter((l) => l !== listener); };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  useChromeFlagStore.setState({ enabled: true });
  useChatStore.setState({ agents: {} });
});

describe('AgentSettingsView config reads (#4352)', () => {
  it('reads the config once on mount and gives every group its part', async () => {
    await mountReady();
    expect(reads()).toBe(1);
    expect(screen.getByTestId('agent-settings-context-saved')).toHaveTextContent('500K on the next start');
    expect(screen.getByLabelText('Access', { selector: '#agent-settings-access' })).toHaveValue('auto');
    expect(screen.getByLabelText('View')).toHaveValue('terminal');
    expect(screen.getByLabelText('Model', { selector: '#agent-settings-model' })).toHaveValue('sonnet');
    expect(screen.getByRole('checkbox', { name: 'Filesystem' })).toBeChecked();
    expect(screen.getByLabelText('Auto provider routing', { selector: '#agent-settings-auto-routing-enabled' })).toBeChecked();
    expect(screen.getByLabelText('Preset level', { selector: '#agent-settings-auto-routing-level' })).toHaveValue('hard');
  });

  it('reads once more for a Reload, and once for a managed change', async () => {
    await mountReady();
    vi.mocked(window.clubhouse.agent.getDurableConfig).mockClear();

    await readRevision(() => { fireEvent.click(screen.getByTestId('agent-settings-reload')); });
    expect(reads()).toBe(1);

    vi.mocked(window.clubhouse.agent.getDurableConfig).mockClear()
      .mockResolvedValue({ ...saved, access: 'full_access', contextWindow: '300000' } as never);
    await readRevision(() => { act(() => managedChanged.forEach((listener) => listener())); }, false);
    expect(reads()).toBe(1);
    expect(screen.getByLabelText('Access', { selector: '#agent-settings-access' })).toHaveValue('full_access');
    expect(screen.getByTestId('agent-settings-context-saved')).toHaveTextContent('300K on the next start');
  });
});

describe('AgentSettingsView renders (#4352)', () => {
  it('does not re-render for another agent’s status change', async () => {
    await mountReady();
    viewRendered.mockClear();

    act(() => useAgentStore.setState((s) => ({ agents: { ...s.agents, [other.id]: { ...other, status: 'running' } } })));
    expect(viewRendered).not.toHaveBeenCalled();

    // Its own agent's change still shows.
    act(() => useAgentStore.setState((s) => ({ agents: { ...s.agents, [agent.id]: { ...agent, status: 'sleeping' } } })));
    expect(viewRendered).toHaveBeenCalled();
    expect(screen.queryByTestId('agent-settings-running')).not.toBeInTheDocument();
  });

  it('does not re-render for another project’s change', async () => {
    await mountReady();
    viewRendered.mockClear();

    act(() => useProjectStore.setState((s) => ({ projects: [...s.projects, { id: 'proj-2', name: 'docs', path: '/docs' }] })));
    act(() => useProjectStore.setState((s) => ({ projects: s.projects.map((p) => (p.id === 'proj-2' ? { ...p, name: 'notes' } : p)) })));
    expect(viewRendered).not.toHaveBeenCalled();
  });

  it('does not re-render while its agent streams a reply', async () => {
    await mountReady();
    viewRendered.mockClear();

    for (let seq = 1; seq <= 3; seq++) {
      act(() => useChatStore.setState({ agents: { [agent.id]: { ...chat, lastSeq: { s1: seq }, items: [] } } }));
    }
    expect(viewRendered).not.toHaveBeenCalled();

    // A field the view shows does.
    act(() => useChatStore.setState({ agents: { [agent.id]: { ...chat, level: 'plan' } } }));
    expect(viewRendered).toHaveBeenCalled();
    expect(screen.getByText(/Current session: Plan/)).toBeInTheDocument();
  });
});
