import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within, cleanup } from '@testing-library/react';
import type { Agent } from '../../../../shared/types';
import { createChatViewState, type ChatViewState } from '../../../stores/chatStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useChatIdleSettingsStore } from '../../../stores/chatIdleSettingsStore';
import { useOrchestratorStore } from '../../../stores/orchestratorStore';
import { useProjectStore } from '../../../stores/projectStore';
import { useAgentSettingsPages } from '../agentSettingsPages';
import { AgentDetails } from './AgentDetails';
import { SettingsCard } from './SettingsCard';
import { resetChatFlag } from '../chat/chat-flag';
import {
  accessText, instructionsLabel, isRowLocked, LOCKED_HINT, modelLabel, recordAccess, settingsSummary,
} from './SettingsCard';
import { useAgentDetailsStore } from './detailsStore';

const agent: Agent = {
  id: 'a1', projectId: 'p1', name: 'faithful-urchin', kind: 'durable', status: 'running', color: 'teal',
  orchestrator: 'claude-code', worktreePath: '/work/proj/.clubhouse/agents/faithful-urchin',
};

function chatState(over: Partial<ChatViewState> = {}): ChatViewState {
  return {
    ...createChatViewState('a1'),
    provider: 'claude-code', cliVersion: '2.1.0', model: 'claude-opus-5-5', effort: 'high', effortReported: true,
    level: 'full_access', models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }],
    ...over,
  };
}

let saved: Record<string, unknown>;

beforeEach(() => {
  saved = { idleSleep: 30 };
  localStorage.clear();
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'proj', path: '/work/proj' }] as never });
  useAgentDetailsStore.setState({ open: true, settingsOpen: false, focus: null });
  useChatIdleSettingsStore.setState({ idleTimeoutMinutes: 60 } as never);
  useOrchestratorStore.setState({
    allOrchestrators: [
      { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC', capabilities: { permissions: true } },
      { id: 'codex-cli', displayName: 'Codex', shortName: 'CX', capabilities: { permissions: false } },
    ] as never,
  });
  window.clubhouse.settings.get = vi.fn(async () => ({ idleTimeoutMinutes: 60 })) as never;
  window.clubhouse.git.branchChanges = vi.fn(async () => ({ available: false, files: [] }));
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'a1', ...saved })) as never;
  window.clubhouse.agent.updateDurableConfig = vi.fn(async (_p: string, _id: string, updates: Record<string, unknown>) => {
    Object.assign(saved, updates);
  }) as never;
  window.clubhouse.project.readDefaultMcps = vi.fn(async () => ['github', 'linear']) as never;
  window.clubhouse.project.readLaunchWrapper = vi.fn(async () => ({ binary: 'wrap' })) as never;
  window.clubhouse.agentSettings.readMcpConfig = vi.fn(async () => [{ name: 'playwright' }]) as never;
  window.clubhouse.agentSettings.readInstructions = vi.fn(async () => ({ text: 'one\ntwo\nthree\n', token: 'a'.repeat(64) })) as never;
});

afterEach(() => {

  cleanup();
  useProjectStore.setState({ projects: [] });
});

async function openSettings() {
  await act(async () => { fireEvent.click(screen.getByTestId('details-card-settings-toggle')); });
  return within(screen.getByTestId('details-card-settings'));
}

describe('settings helpers', () => {
  it('locks only rows that change while asleep, and only while running', () => {
    expect(isRowLocked('sleeping', true)).toBe(true);
    expect(isRowLocked('sleeping', false)).toBe(false);
    expect(isRowLocked('always', true)).toBe(false);
    expect(isRowLocked('never', true)).toBe(false);
  });

  it('builds the summary from what is known', () => {
    expect(settingsSummary({ runsIn: 'Chat', model: 'Opus 5.5', access: 'Full access', autoSleep: 'Sleeps after 30 min' }))
      .toBe('Chat · Opus 5.5 · Full access · Sleeps after 30 min');
    expect(settingsSummary({ runsIn: 'CLI', model: 'Default model', access: 'Ask first', autoSleep: null }))
      .toBe('CLI · Default model · Ask first');
  });

  it('names models, access and instructions in sentence case', () => {
    expect(modelLabel('default')).toBe('Default model');
    expect(modelLabel(undefined)).toBe('Default model');
    // A live session that hasn't resolved its model yet (#2293) reads the same as the composer chip.
    expect(modelLabel(null, { models: [{ id: 'claude-sonnet-5.5', label: 'Sonnet 5.5' }] })).toBe('Default model');
    expect(modelLabel('sonnet', { models: [] })).toBe('sonnet');
    expect(modelLabel('claude-opus-5-5', { models: [{ id: 'claude-opus-5-5', label: 'Opus 5.5' }] })).toBe('Opus 5.5');
    expect(accessText('ask', 'ask', true)).toBe('Ask first');
    expect(accessText('ask', null, true)).toBe('Ask first');
    expect(accessText('full_access', null, true)).toBe('Full access');
    expect(accessText('ask', null, false)).toBe('Set by the CLI');
    // A composer change applies to this session only, so both show.
    expect(accessText('ask', 'auto', true)).toBe('Auto now, starts at Ask first');
    expect(accessText('auto', 'full_access', false)).toBe('Full access now, starts at Auto');
    // A legacy record that is on at an unknown level.
    expect(accessText(null, null, true)).toBe('Auto or Full access');
    expect(accessText(null, 'auto', true)).toBe('Auto');
    expect(accessText(null, 'ask', true)).toBe('Ask first now, starts at Auto or Full access');
  });

  it('reads the level a record starts at', () => {
    expect(recordAccess({ access: 'plan', freeAgentMode: false })).toBe('plan');
    expect(recordAccess({ freeAgentMode: true })).toBeNull();
    expect(recordAccess({})).toBe('ask');
    expect(recordAccess(null)).toBe('ask');
    expect(instructionsLabel(true, 'whatever Clubhouse wrote')).toBe('Dispatcher');
    expect(instructionsLabel(false, 'a\nb\n')).toBe('Custom, 2 lines');
    expect(instructionsLabel(false, 'a')).toBe('Custom, 1 line');
    expect(instructionsLabel(false, '  \n')).toBeNull();
  });
});

describe('Managed Settings card auto-sleep (#3283)', () => {
  afterEach(() => {
    cleanup(); vi.restoreAllMocks(); resetChatFlag(); });

  it.each(['running', 'sleeping'] as const)('keeps one Settings card with editable auto-sleep for a managed %s agent', async (status) => {
    const projectPath = 'managed-project';
    resetChatFlag();
    vi.spyOn(window.clubhouse.app, 'getExperimentalSettings').mockResolvedValue({ chat: true });
    vi.spyOn(window.clubhouse.chat, 'getAgentRuntime').mockResolvedValue({ chat: true, live: false, chatAvailable: true });
    saved = { idleSleep: 30, runtimeMode: 'chat' };
    vi.spyOn(window.clubhouse.managed, 'getSetup').mockResolvedValue({ ok: true, value: { version: 1, blocks: [], skills: [], mcps: [] } });
    vi.spyOn(window.clubhouse.managed, 'listTemplates').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(window.clubhouse.managed, 'listParts').mockResolvedValue({ ok: true, value: [] });
    vi.spyOn(window.clubhouse.managed, 'status').mockResolvedValue({
      ok: true, value: { managed: true, running: status === 'running', waiting: false, changes: [], cliChanged: false },
    });
    await renderSettled(<SettingsCard agent={{ ...agent, status }} chat={status === 'running' ? chatState() : undefined} projectPath={projectPath} provider="Claude Code" />);
    await waitFor(() => expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent(/^Managed/));
    expect(screen.getAllByRole('region', { name: 'Settings' })).toHaveLength(1);
    expect(screen.queryByRole('region', { name: 'Setup' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Sleeps after 30 min'));
    const card = (await openSettings());
    const select = card.getByTestId('details-auto-sleep');
    expect(select).not.toBeDisabled();
    expect(within(select).getByRole('option', { name: /App default/ })).toBeInTheDocument();
    await act(async () => { fireEvent.change(select, { target: { value: 'never' } }); });
    await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith(projectPath, 'a1', { idleSleep: 'never' }));
    await waitFor(() => expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Never sleeps'));
  });
});

describe('Settings card (#2280)', () => {
  it('is the first card, collapsed, with a summary of the current values', async () => {
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    const cards = screen.getAllByTestId(/^details-card-[a-z]+$/);
    expect(cards[0]).toHaveAttribute('data-testid', 'details-card-settings');
    expect(cards[0]).not.toHaveAttribute('data-open');
    await waitFor(() => expect(screen.getByTestId('details-card-settings-summary'))
      .toHaveTextContent('Chat · Opus 5.5 · Full access · Sleeps after 30 min'));
  });

  it('remembers whether it is open in the details store', async () => {
    const { unmount } = await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    (await openSettings());
    expect(useAgentDetailsStore.getState().settingsOpen).toBe(true);
    expect(localStorage.getItem('clubhouse.agentDetails.settingsOpen')).toBe('1');
    unmount();
    await renderSettled(<AgentDetails agent={{ ...agent, id: 'a2' }} chat={chatState()} />);
    expect(screen.getByTestId('details-card-settings')).toHaveAttribute('data-open', 'true');
  });

  it('lists the chat agent\'s settings, read-only while running except auto-sleep', async () => {
    saved = { idleSleep: 30, mcpIds: ['github'], persona: 'project-manager' };
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    const card = (await openSettings());
    expect(card.getByTestId('details-setting-cli')).toHaveTextContent('Claude Code 2.1.0');
    expect(card.getByTestId('details-setting-runs-in')).toHaveTextContent('Chat');
    expect(card.getByTestId('details-setting-model')).toHaveTextContent('Opus 5.5');
    expect(card.getByTestId('details-setting-effort')).toHaveTextContent('High');
    expect(card.getByTestId('details-setting-access')).toHaveTextContent('Full access');
    expect(card.queryByTestId('details-setting-clubhouse-mode')).not.toBeInTheDocument();
    // github from the wrapper (the agent's own pick) plus playwright from .mcp.json.
    await waitFor(() => expect(card.getByTestId('details-setting-mcp')).toHaveTextContent('2 configured'));
    expect(window.clubhouse.project.readDefaultMcps).not.toHaveBeenCalled();
    // A legacy persona no longer names the instructions (#2901): the file's own text decides.
    await waitFor(() => expect(card.getByTestId('details-setting-instructions')).toHaveTextContent('Custom, 3 lines'));

    // Spawn settings are locked while it runs, with one hint tied to them.
    const hint = card.getByTestId('details-settings-locked-hint');
    expect(hint).toHaveTextContent(LOCKED_HINT);
    for (const id of ['cli', 'runs-in', 'model', 'access']) {
      const row = card.getByTestId(`details-setting-${id}`);
      expect(row).toHaveAttribute('data-locked', 'true');
      expect(row).toHaveAttribute('aria-describedby', hint.id);
    }
    // Read-only summaries and live-editable auto-sleep aren't "locked".
    for (const id of ['effort', 'mcp', 'instructions', 'auto-sleep']) {
      expect(card.getByTestId(`details-setting-${id}`)).not.toHaveAttribute('data-locked');
    }
    expect(card.queryByRole('combobox', { name: /model/i })).not.toBeInTheDocument();
  });

  it('keeps auto-sleep editable while running and applies it live', async () => {
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    const card = (await openSettings());
    const select = card.getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select).not.toBeDisabled());
    expect(select.value).toBe('30');
    await act(async () => { fireEvent.change(select, { target: { value: 'never' } }); });
    await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenLastCalledWith('/work/proj', 'a1', { idleSleep: 'never' }));
    await waitFor(() => expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Never sleeps'));
  });

  it('rolls auto-sleep and the summary back when the save fails', async () => {
    window.clubhouse.agent.updateDurableConfig = vi.fn(async () => { throw new Error('disk full'); }) as never;
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    const card = (await openSettings());
    const select = card.getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select).not.toBeDisabled());
    await act(async () => { fireEvent.change(select, { target: { value: '240' } }); });
    await waitFor(() => expect(card.getByTestId('details-auto-sleep-source')).toHaveTextContent('Couldn’t save'));
    expect(select.value).toBe('30');
    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Sleeps after 30 min');
  });

  it('shows a terminal agent on a CLI without permissions, falling back to the project MCP defaults', async () => {
    saved = { model: 'gpt-5.5', freeAgentMode: true };
    const codex: Agent = { ...agent, orchestrator: 'codex-cli' };
    await renderSettled(<AgentDetails agent={codex} />);
    await waitFor(() => expect(screen.getByTestId('details-card-settings-summary'))
      .toHaveTextContent('Terminal · gpt-5.5 · Set by the CLI'));
    const card = (await openSettings());
    expect(card.getByTestId('details-setting-cli')).toHaveTextContent('Codex');
    expect(card.queryByTestId('details-setting-effort')).not.toBeInTheDocument();
    // Only chat agents idle-sleep.
    expect(card.queryByTestId('details-setting-auto-sleep')).not.toBeInTheDocument();
    // No pick of its own: the project defaults, plus .mcp.json.
    await waitFor(() => expect(card.getByTestId('details-setting-mcp')).toHaveTextContent('3 configured'));
    await waitFor(() => expect(card.getByTestId('details-setting-instructions')).toHaveTextContent('Custom, 3 lines'));
    expect(window.clubhouse.project.readDefaultMcps).toHaveBeenCalledWith('/work/proj');
  });

  it('shows the saved level for a terminal Claude agent', async () => {
    saved = { access: 'auto', freeAgentMode: true };
    await renderSettled(<AgentDetails agent={agent} />);
    const card = (await openSettings());
    await waitFor(() => expect(card.getByTestId('details-setting-access')).toHaveTextContent(/^AccessAuto$/));
  });

  it('shows both levels when the composer changed the session\'s level', async () => {
    saved = { idleSleep: 30, access: 'ask' };
    await renderSettled(<AgentDetails agent={agent} chat={chatState({ level: 'auto' })} />);
    const card = (await openSettings());
    await waitFor(() => expect(card.getByTestId('details-setting-access')).toHaveTextContent('Auto now, starts at Ask first'));
    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Chat · Opus 5.5 · Auto ·');
  });

  it('shows one level when the session runs at the saved one', async () => {
    saved = { idleSleep: 30, access: 'full_access', freeAgentMode: true };
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    const card = (await openSettings());
    await waitFor(() => expect(card.getByTestId('details-setting-access')).toHaveTextContent(/^AccessFull access$/));
  });

  it('saves a level from the Access picker while asleep', async () => {
    saved = { access: 'ask' };
    await renderSettled(<AgentDetails agent={{ ...agent, status: 'sleeping' }} />);
    const card = (await openSettings());
    const select = await card.findByTestId('details-access-select') as HTMLSelectElement;
    expect(select.value).toBe('ask');
    expect(card.queryByText(/free/i)).not.toBeInTheDocument();
    await act(async () => { fireEvent.change(select, { target: { value: 'full_access' } }); });
    await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith('/work/proj', 'a1', { access: 'full_access' }));
  });

  it('restores a refused Access save from Details and keeps it retryable (#4259)', async () => {
    saved = { access: 'ask' };
    window.clubhouse.agent.updateDurableConfig = vi.fn().mockRejectedValueOnce(new Error('synthetic refusal'))
      .mockImplementation(async (_path, _id, patch) => { Object.assign(saved, patch); });
    await renderSettled(<AgentDetails agent={{ ...agent, status: 'sleeping' }} />);
    const card = (await openSettings());
    const picker = await card.findByTestId('details-access-select');
    await act(async () => { fireEvent.change(picker, { target: { value: 'auto' } }); });
    await card.findByTestId('details-setting-access-error');
    expect(picker).toHaveValue('ask');
    await act(async () => { fireEvent.change(picker, { target: { value: 'auto' } }); });
    await waitFor(() => expect(card.queryByTestId('details-setting-access-error')).not.toBeInTheDocument());
    expect(picker).toHaveValue('auto');
  });

  it('has no hint and no locked rows when the agent isn\'t running', async () => {
    await renderSettled(<AgentDetails agent={{ ...agent, status: 'sleeping' }} />);
    const card = (await openSettings());
    await waitFor(() => expect(card.getByTestId('details-setting-mcp')).not.toHaveTextContent('Loading'));
    expect(card.queryByTestId('details-settings-locked-hint')).not.toBeInTheDocument();
    expect(card.getByTestId('details-setting-model')).not.toHaveAttribute('data-locked');
  });

  it('opens the full settings on General from "All settings"', async () => {
    const openAgentSettings = vi.fn();
    await act(async () => { useAgentStore.setState({ openAgentSettings } as never); });
    act(() => { useAgentSettingsPages.getState().setPage('mcp'); });
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    await act(async () => { fireEvent.click((await openSettings()).getByTestId('details-all-settings')); });
    expect(openAgentSettings).toHaveBeenCalledWith('a1');
    expect(useAgentSettingsPages.getState().page).toBe('general');
  });
});

describe('Settings card edge cases', () => {
  it('counts only .mcp.json servers when the project has no launch wrapper', async () => {
    window.clubhouse.project.readLaunchWrapper = vi.fn(async () => undefined) as never;
    await renderSettled(<AgentDetails agent={agent} />);
    const card = (await openSettings());
    await waitFor(() => expect(card.getByTestId('details-setting-mcp')).toHaveTextContent('1 configured'));
    expect(window.clubhouse.project.readDefaultMcps).not.toHaveBeenCalled();
  });

  it('says it couldn\'t read rather than loading forever', async () => {
    window.clubhouse.agentSettings.readMcpConfig = vi.fn(async () => { throw new Error('nope'); }) as never;
    window.clubhouse.agentSettings.readInstructions = vi.fn(async () => { throw new Error('nope'); }) as never;
    await renderSettled(<AgentDetails agent={agent} />);
    const card = (await openSettings());
    await waitFor(() => expect(card.getByTestId('details-setting-mcp')).toHaveTextContent('Couldn’t read'));
    await waitFor(() => expect(card.getByTestId('details-setting-instructions')).toHaveTextContent('Couldn’t read'));
  });

  it('reads nothing for a quick agent and offers no All settings', async () => {
    const quick: Agent = { ...agent, kind: 'quick' };
    await renderSettled(<AgentDetails agent={quick} />);
    const card = (await openSettings());
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
    expect(card.queryByTestId('details-all-settings')).not.toBeInTheDocument();
    expect(card.queryByTestId('details-setting-mcp')).not.toBeInTheDocument();
    expect(card.getByTestId('details-setting-model')).toBeInTheDocument();
  });

  it('a quick agent from a template shows the template, and what this run added or left out (#2928)', async () => {
    const m = window.clubhouse.managed;
    vi.spyOn(m, 'listTemplates').mockResolvedValue({ ok: true, value: [{ id: 'tpl', name: 'Release', description: '', builtin: false, setup: { blocks: [], skills: [], mcps: [] }, settings: {}, usedBy: 0 }] } as never);
    vi.spyOn(m, 'listParts').mockImplementation(async (kind: string) => ({ ok: true, value: kind === 'block' ? [{ id: 'p-a', name: 'Extra', kind: 'block' }, { id: 'p-b', name: 'Tone', kind: 'block' }] : [] }) as never);
    const quick: Agent = { ...agent, kind: 'quick', managedTemplateId: 'tpl', managedQuickChanges: { added: ['p-a'], removed: ['p-b'] } };
    const { unmount } = await renderSettled(<AgentDetails agent={quick} />);
    (await openSettings());
    await waitFor(() => expect(screen.getByTestId('details-setting-template')).toHaveTextContent('Release template, plus Extra, minus ToneFor this run only'));
    unmount();
    await renderSettled(<AgentDetails agent={{ ...quick, managedQuickChanges: undefined }} />);
    await waitFor(() => expect(screen.getByTestId('details-setting-template')).toHaveTextContent('Release'));
    expect(screen.getByTestId('details-setting-template')).not.toHaveTextContent('For this run only');
  });

  it('reads no config for an agent on another machine and leaves out local-only rows', async () => {
    const remote: Agent = { ...agent, projectId: 'remote||sat-1||p1' };
    await renderSettled(<AgentDetails agent={remote} chat={chatState()} />);
    const card = (await openSettings());
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
    expect(card.queryByTestId('details-setting-auto-sleep')).not.toBeInTheDocument();
    expect(card.queryByTestId('details-setting-clubhouse-mode')).not.toBeInTheDocument();
    // Access for another machine's agent comes only from an admitted host read (RemoteSettingsCard tests), never this local chat state.
    expect(card.queryByTestId('details-setting-access')).not.toBeInTheDocument();
    expect(card.queryByText('Full access')).not.toBeInTheDocument();
  });

  it('shows the CLI\'s own access for a chat driver without levels', async () => {
    const codex: Agent = { ...agent, orchestrator: 'codex-cli' };
    await renderSettled(<AgentDetails agent={codex} chat={chatState({ provider: 'codex-cli', level: null, model: 'gpt-5.5', models: [], effortReported: false })} />);
    await waitFor(() => expect(screen.getByTestId('details-card-settings-summary'))
      .toHaveTextContent('Chat · gpt-5.5 · Set by the CLI · Sleeps after 30 min'));
    expect((await openSettings()).queryByTestId('details-setting-effort')).not.toBeInTheDocument();
  });

  it('keeps an auto-sleep change when the config couldn\'t be read', async () => {
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => { throw new Error('locked'); }) as never;
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    const card = (await openSettings());
    const select = card.getByTestId('details-auto-sleep') as HTMLSelectElement;
    await waitFor(() => expect(select).not.toBeDisabled());
    await act(async () => { fireEvent.change(select, { target: { value: '15' } }); });
    await waitFor(() => expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith('/work/proj', 'a1', { idleSleep: 15 }));
    await waitFor(() => expect(select).not.toBeDisabled());
    expect(select.value).toBe('15');
  });

  it('never shows the previous agent\'s config after switching agents', async () => {
    const pending: Record<string, (v: unknown) => void> = {};
    window.clubhouse.agent.getDurableConfig = vi.fn((_p: string, id: string) => new Promise((r) => { pending[id] = r; })) as never;
    const { rerender } = await renderSettled(<AgentDetails agent={agent} />);
    await act(async () => { rerender(<AgentDetails agent={{ ...agent, id: 'a2' }} />); });
    await waitFor(() => expect(pending.a2).toBeDefined());
    await act(async () => { pending.a1({ id: 'a1', model: 'from-a1' }); });
    expect(screen.getByTestId('details-card-settings-summary')).not.toHaveTextContent('from-a1');
    await act(async () => { pending.a2({ id: 'a2', model: 'from-a2' }); });
    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('from-a2');
  });
});

describe('Settings card for legacy configuration (#2901)', () => {
  afterEach(() => {
    cleanup();
    useAgentSettingsPages.getState().reset();
  });

  it('has no Clubhouse mode row, and offers the switch to an agent with a persona', async () => {
    saved = { idleSleep: 30, persona: 'qa' };
    const open = vi.fn();
    const real = useAgentStore.getState().openAgentSettings;
    await act(async () => { useAgentStore.setState({ openAgentSettings: open }); });
    try {
      await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
      const card = (await openSettings());
      expect(await card.findByTestId('details-settings-legacy')).toHaveTextContent('faithful-urchin uses the Quality Assurance persona.');
      expect(card.queryByTestId('details-setting-clubhouse-mode')).not.toBeInTheDocument();
      useAgentSettingsPages.getState().setPage('helpers');
      await act(async () => { fireEvent.click(card.getByRole('button', { name: 'Switch to managed…' })); });
      expect(open).toHaveBeenCalledWith('a1');
      expect(useAgentSettingsPages.getState().page).toBe('general');
    } finally {
      await act(async () => { useAgentStore.setState({ openAgentSettings: real }); });
    }
  });

  it('says why the automatic switch failed beside the switch offer, for an agent that used Clubhouse Mode too (D59)', async () => {
    const status = vi.spyOn(window.clubhouse.managed, 'status').mockResolvedValue({ ok: true, value: { managed: false, running: false, waiting: false, changes: [], cliChanged: false, migrationFailed: 'It was changing state at the time.' } } as never);
    try {
      await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
      const card = (await openSettings());
      expect(await card.findByTestId('details-settings-migration-failed')).toHaveTextContent("Clubhouse couldn't switch it when it updated. It was changing state at the time.");
      expect(card.getByTestId('details-settings-legacy')).not.toHaveTextContent('uses');
      expect(card.getByRole('button', { name: 'Switch to managed…' })).toBeTruthy();
    } finally {
      status.mockRestore();
    }
  });

  it('names the persona, and says nothing for a plain agent, whatever an old Clubhouse Mode field says', async () => {
    saved = { idleSleep: 30, persona: 'qa' };
    const { unmount } = await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    expect(await (await openSettings()).findByTestId('details-settings-legacy')).toHaveTextContent('faithful-urchin uses the Quality Assurance persona.');
    unmount();

    saved = { idleSleep: 30, clubhouseModeOverride: false };
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    // The card stays open from before.
    const card = within(screen.getByTestId('details-card-settings'));
    await waitFor(() => expect(card.getByTestId('details-setting-instructions')).toHaveTextContent('Custom, 3 lines'));
    expect(card.queryByTestId('details-settings-legacy')).not.toBeInTheDocument();
  });
});

describe('Session card after #2280', () => {
  it('keeps live stats only', async () => {
    await renderSettled(<AgentDetails agent={agent} chat={chatState()} />);
    await act(async () => { fireEvent.click(screen.getByTestId('details-card-session-toggle')); });
    const session = within(screen.getByTestId('details-card-session'));
    expect(session.queryByTestId('details-auto-sleep')).not.toBeInTheDocument();
    expect(session.queryByText('Model')).not.toBeInTheDocument();
    expect(session.queryByText('Level')).not.toBeInTheDocument();
    expect(session.getByText('Runs on')).toBeInTheDocument();
    expect(session.getByText('Usage')).toBeInTheDocument();
  });
});

describe('Settings card context row (#2660)', () => {
  const read = () => window.clubhouse.agent.getContextWindowOptions as ReturnType<typeof vi.fn>;
  beforeEach(() => {
    window.clubhouse.agent.getContextWindowOptions = vi.fn(async () => ({ configurable: false, state: 'unsupported', label: 'Context', reason: 'No context setting.' })) as never;
  });

  it('asks for nothing while the card is closed or the agent awake', async () => {
    await act(async () => { useAgentDetailsStore.setState({ settingsOpen: false }); });
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'a1', model: 'opus' })) as never;
    const { rerender } = await renderSettled(<SettingsCard agent={{ ...agent, status: 'sleeping' }} projectPath="/p" provider="Claude Code" />);
    await act(async () => {});
    expect(read()).not.toHaveBeenCalled();
    await act(async () => {
      useAgentDetailsStore.setState({ settingsOpen: true });
      rerender(<SettingsCard agent={{ ...agent, status: 'running' }} projectPath="/p" provider="Claude Code" />);
    });
    await act(async () => {});
    expect(read()).not.toHaveBeenCalled();
  });

  it('asks once open and asleep, for this CLI and model', async () => {
    await act(async () => { useAgentDetailsStore.setState({ settingsOpen: true }); });
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'a1', model: 'opus' })) as never;
    await renderSettled(<SettingsCard agent={{ ...agent, status: 'sleeping' }} projectPath="/p" provider="Claude Code" />);
    await waitFor(() => expect(read()).toHaveBeenCalledWith('/p', 'claude-code', 'opus'));
    expect(read()).toHaveBeenCalledTimes(1);
  });

  it('keeps what a running session reports apart from the saved next start', async () => {
    await act(async () => { useAgentDetailsStore.setState({ settingsOpen: true }); });
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'a1', contextWindow: '500000' })) as never;
    const chat = { ...createChatViewState('a1'), contextLimits: { effectiveTokens: 300000, compactAtTokens: 267000, reservedTokens: 33000 } };
    await renderSettled(<SettingsCard agent={{ ...agent, status: 'running' }} chat={chat} projectPath="/p" provider="Claude Code" />);
    // One Context row beside Model and Effort (#2790): what runs now, then what waits for the next start.
    await waitFor(() => expect(screen.getByTestId('details-setting-context').textContent).toContain('300K, compacts at 267K, 33K in reserve. Next start: 500K'));
    expect(screen.queryByTestId('details-setting-context-now')).toBeNull();
    expect(screen.queryByTestId('details-setting-context-saved')).toBeNull();
    expect(read()).not.toHaveBeenCalled();
  });

  it('shows only what runs now when nothing is waiting, and no row when neither is known (#2790)', async () => {
    await act(async () => { useAgentDetailsStore.setState({ settingsOpen: true }); });
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'a1' })) as never;
    const chat = { ...createChatViewState('a1'), contextLimits: { effectiveTokens: 200000, compactAtTokens: null, reservedTokens: null } };
    const { rerender } = await renderSettled(<SettingsCard agent={{ ...agent, status: 'running' }} chat={chat} projectPath="/p" provider="Claude Code" />);
    await waitFor(() => expect(screen.getByTestId('details-setting-context').textContent).toContain('200K'));
    expect(screen.getByTestId('details-setting-context').textContent).not.toContain('Next start');
    await act(async () => { rerender(<SettingsCard agent={{ ...agent, status: 'running' }} chat={createChatViewState('a1')} projectPath="/p" provider="Claude Code" />); });
    await act(async () => {});
    expect(screen.queryByTestId('details-setting-context')).toBeNull();
  });

  it('says when a model changed in the session differs from the saved one the next start uses (#2790)', async () => {
    await act(async () => { useAgentDetailsStore.setState({ settingsOpen: true }); });
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'a1', model: 'sonnet' })) as never;
    const chat = { ...createChatViewState('a1'), model: 'opus', startModel: 'sonnet' };
    await renderSettled(<SettingsCard agent={{ ...agent, status: 'running' }} chat={chat} projectPath="/p" provider="Claude Code" />);
    await waitFor(() => expect(screen.getByTestId('details-setting-model').textContent).toContain('opus. Next start: sonnet'));
  });

  it('says nothing extra when the session runs the model it started on, whatever the saved id looks like (#2790)', async () => {
    await act(async () => { useAgentDetailsStore.setState({ settingsOpen: true }); });
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ id: 'a1', model: 'claude-opus-5-5' })) as never;
    const chat = { ...createChatViewState('a1'), model: 'opus', startModel: 'opus' };
    await renderSettled(<SettingsCard agent={{ ...agent, status: 'running' }} chat={chat} projectPath="/p" provider="Claude Code" />);
    await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.getByTestId('details-setting-model').textContent).not.toContain('Next start');
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
