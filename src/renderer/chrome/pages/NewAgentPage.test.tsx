import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

vi.mock('../../hooks/useModelOptions', () => ({
  useModelOptions: () => ({ options: [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }], loading: false }),
}));
const createDurableAgent = vi.fn();
vi.mock('../../features/agents/create-agent', () => ({ createDurableAgent: (...args: unknown[]) => createDurableAgent(...args) }));

import { NewAgentPage } from './NewAgentPage';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useUIStore } from '../../stores/uiStore';
import { useDefaultAccessStore } from '../../stores/defaultAccessStore';
import { useChromeStore, type NewAgentRequest } from '../chromeStore';
import { useToastStore } from '../../stores/toastStore';
import { useAgentSettingsPages } from '../../features/agents/agentSettingsPages';

const projects = [
  { id: 'p1', name: 'Clubhouse', path: '/tmp/ch' },
  { id: 'p2', name: 'Goobers', path: '/tmp/gb' },
];
let spawnQuickAgent: ReturnType<typeof vi.fn>;
const req = (over: Partial<NewAgentRequest> = {}): NewAgentRequest => ({ kind: 'durable', seq: 1, ...over });

beforeEach(() => {
  useToastStore.setState({ toasts: [] });
  // The plain-agent form: Clubhouse managed off, as last chosen. NewAgentPage.managed.test covers managed.
  window.localStorage.setItem('clubhouse.newAgent.managed', 'off');
  createDurableAgent.mockReset().mockResolvedValue('a-new');
  spawnQuickAgent = vi.fn().mockResolvedValue('q-new');
  window.clubhouse.project.checkGit = vi.fn().mockResolvedValue(true);
  window.clubhouse.app.getDefaultAccess = vi.fn().mockResolvedValue('ask');
  window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue(null);
  useDefaultAccessStore.setState({ defaultAccess: 'ask' });
  useProjectStore.setState({ projects: projects as never, activeProjectId: 'p1', projectIcons: {} });
  useAgentStore.setState({
    activeAgentId: null,
    agents: { a1: { id: 'a1', projectId: 'p2', name: 'gallant-swift', kind: 'durable', status: 'running', color: 'blue', orchestrator: 'claude-code' } } as never,
    spawnQuickAgent,
  } as never);
  useOrchestratorStore.setState({
    allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code', capabilities: { permissions: true } }] as never,
    enabled: ['claude-code'],
    availability: {},
  });
  useUIStore.setState({ explorerTab: 'agents', activeHostId: null });
  useChromeStore.setState({ newAgent: req(), newAgentBusy: false, lastProjectId: 'p2', projectActivity: {}, projectScopeId: null });
});

describe('NewAgentPage', () => {
  it('starts on Durable in the selected project, with the worktree switch on', async () => {
    await renderSettled(<NewAgentPage request={req()} />);
    expect(screen.getByRole('radio', { name: 'Durable' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('new-agent-project').textContent).toContain('Clubhouse');
    expect(screen.getByText('Starts on Clubhouse, selected in the sidebar.')).toBeTruthy();
    expect(screen.getByTestId('new-agent-name')).toHaveFocus();
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Own worktree and branch' }).getAttribute('aria-checked')).toBe('true'));
    const name = (screen.getByTestId('new-agent-name') as HTMLInputElement).value;
    expect(screen.getByText(`${name}/standby`)).toBeTruthy();
    expect(screen.getByTestId('new-agent-submit').textContent).toBe('Create');
    expect(screen.queryByRole('textbox', { name: /Task/ })).toBeNull();
  });

  it('starts on the last project used when none is selected', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:app:canvas' }); });
    await renderSettled(<NewAgentPage request={req()} />);
    expect(screen.getByTestId('new-agent-project').textContent).toContain('Goobers');
    expect(screen.getByText('Starts on Goobers, the last project you used.')).toBeTruthy();
  });

  it('shows the project as plain text when there is only one', async () => {
    await act(async () => { useProjectStore.setState({ projects: [projects[0]] as never }); });
    await renderSettled(<NewAgentPage request={req()} />);
    expect(screen.getByTestId('new-agent-project').tagName).toBe('SPAN');
  });

  it('hides the worktree row in a project without git', async () => {
    window.clubhouse.project.checkGit = vi.fn().mockResolvedValue(false);
    await renderSettled(<NewAgentPage request={req()} />);
    await waitFor(() => expect(window.clubhouse.project.checkGit).toHaveBeenCalled());
    expect(screen.queryByLabelText('Own worktree and branch')).toBeNull();
  });

  it('creates a durable agent with the form, then opens it', async () => {
    (await openWith({}));
    await waitFor(() => expect(screen.getByLabelText('Own worktree and branch')).toBeTruthy());
    await act(async () => { fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('radio', { name: 'Emerald' })); });
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-submit')); });
    expect(createDurableAgent).toHaveBeenCalledWith(
      { id: 'p1', path: '/tmp/ch' },
      expect.objectContaining({ name: 'keen-heron', color: 'emerald', useWorktree: true, orchestrator: 'claude-code', model: 'default', access: 'ask' }),
      expect.objectContaining({ onError: expect.any(Function) }),
    );
    await waitFor(() => expect(useAgentStore.getState().activeAgentId).toBe('a-new'));
    expect(useChromeStore.getState().newAgent).toBeNull();
  });

  it('offers the project\'s legacy defaults, on and previewed, and copies them only while on (#3245)', async () => {
    window.clubhouse.legacyDefaults.describe = vi.fn().mockResolvedValue({
      hasValues: true, instructions: 'x', pluginInstructions: [], permissions: { allow: [], deny: [] },
      mcpServers: [], mcpJsonValid: true, mcpJson: '', commands: {}, inheritingMcp: [], plainAgents: [],
    });
    window.clubhouse.legacyDefaults.previewCopyNew = vi.fn().mockResolvedValue({
      agentName: 'keen-heron', cli: 'Claude Code', blocked: null,
      changes: [{ item: 'instructions', target: 'CLAUDE.md', action: 'write', detail: 'Written with the project\'s instructions (1 lines).' }],
    });
    (await openWith({}));
    const toggle = await screen.findByTestId('new-agent-copy-legacy');
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(await screen.findByTestId('legacy-copy-preview')).toHaveTextContent('CLAUDE.md: Written with the project\'s instructions');
    await act(async () => { fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } }); });
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-submit')); });
    expect(createDurableAgent).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ copyLegacyDefaults: true }), expect.anything());
  });

  it('copies nothing when the copy is turned off, or the project has no legacy defaults (#3245)', async () => {
    window.clubhouse.legacyDefaults.describe = vi.fn().mockResolvedValue({
      hasValues: true, instructions: 'x', pluginInstructions: [], permissions: { allow: [], deny: [] },
      mcpServers: [], mcpJsonValid: true, mcpJson: '', commands: {}, inheritingMcp: [], plainAgents: [],
    });
    (await openWith({}));
    await clickWhenReady(screen.findByTestId('new-agent-copy-legacy'));
    expect(screen.getByText(/Nothing from them is copied/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-submit')); });
    expect(createDurableAgent).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ copyLegacyDefaults: false }), expect.anything());
  });

  it('checks a worktree name inline and keeps Create off until it is valid (#2221)', async () => {
    (await openWith({}));
    await waitFor(() => expect(screen.getByLabelText('Own worktree and branch')).toBeTruthy());
    const input = screen.getByTestId('new-agent-name');
    await act(async () => { fireEvent.change(input, { target: { value: 'My Agent' } }); });
    const error = screen.getByTestId('new-agent-name-error');
    expect(error.textContent).toBe('Use only letters, digits, - and _ in the agent name.');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAttribute('aria-describedby', error.id);
    expect(screen.getByTestId('new-agent-submit')).toBeDisabled();
    // The worktree help never shows a branch or folder the main process would refuse.
    expect(screen.queryByText('My Agent/standby')).toBeNull();
    expect(screen.getByText('name/standby')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-submit')); });
    expect(createDurableAgent).not.toHaveBeenCalled();

    await act(async () => { fireEvent.change(input, { target: { value: 'my-agent' } }); });
    expect(screen.queryByTestId('new-agent-name-error')).toBeNull();
    expect(input).not.toHaveAttribute('aria-invalid');
    expect(screen.getByText('my-agent/standby')).toBeTruthy();
    expect(screen.getByTestId('new-agent-submit')).not.toBeDisabled();
  });

  it('allows a free-form name when the worktree switch is off', async () => {
    (await openWith({}));
    await waitFor(() => expect(screen.getByLabelText('Own worktree and branch')).toBeTruthy());
    await act(async () => { fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'My Agent' } }); });
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Own worktree and branch' })); });
    expect(screen.queryByTestId('new-agent-name-error')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-submit')); });
    expect(createDurableAgent).toHaveBeenCalledWith(
      { id: 'p1', path: '/tmp/ch' },
      expect.objectContaining({ name: 'My Agent', useWorktree: false }),
      expect.anything(),
    );
  });

  it('Quick swaps the durable rows for a required Task and Runs in', async () => {
    await renderSettled(<NewAgentPage request={req({ kind: 'quick' })} />);
    const mission = screen.getByTestId('new-agent-mission');
    expect(screen.getByRole('textbox', { name: 'Task' })).toBe(mission);
    expect(screen.getByText('Runs one task, reports back, and finishes.')).toBeTruthy();
    expect(screen.queryByText(/mission/i)).toBeNull();
    expect(mission).toHaveFocus();
    expect(screen.queryByTestId('new-agent-name')).toBeNull();
    expect(screen.queryByTestId('new-agent-persona')).toBeNull();
    expect(screen.queryByLabelText('Own worktree and branch')).toBeNull();
    const submit = screen.getByTestId('new-agent-submit') as HTMLButtonElement;
    expect(submit.textContent).toBe('Start');
    expect(submit.disabled).toBe(true);
    await act(async () => { fireEvent.change(mission, { target: { value: 'Fix the build' } }); });
    await act(async () => { fireEvent.keyDown(mission, { key: 'Enter', metaKey: true }); });
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalledWith('p1', '/tmp/ch', 'Fix the build', 'default', undefined, 'claude-code', undefined, undefined, undefined, { fallbackAccess: 'ask' }));
  });

  it("runs a quick agent in a durable agent's worktree from the picked project", async () => {
    await renderSettled(<NewAgentPage request={req({ kind: 'quick' })} />);
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-project')); });
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /Goobers/ })); });
    expect(screen.getByTestId('new-agent-project').textContent).toContain('Goobers');
    await act(async () => { fireEvent.change(screen.getByLabelText('Runs in'), { target: { value: 'a1' } }); });
    await act(async () => { fireEvent.change(screen.getByTestId('new-agent-mission'), { target: { value: 'Run tests' } }); });
    await submitWhenReady();
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalledWith('p2', '/tmp/gb', 'Run tests', 'default', 'a1', undefined, undefined, undefined, undefined, { fallbackAccess: 'ask' }));
  });

  it("starts a quick agent in a durable agent's worktree at that agent's quick agent defaults, leaving the level to the spawn", async () => {
    window.clubhouse.agent.getDurableConfig = vi.fn().mockResolvedValue({ id: 'a1', quickAgentDefaults: { access: 'auto' } });
    await renderSettled(<NewAgentPage request={req({ kind: 'quick' })} />);
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-project')); });
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /Goobers/ })); });
    const access = screen.getByLabelText('Access') as HTMLSelectElement;
    expect(access.value).toBe('ask');
    await act(async () => { fireEvent.change(screen.getByLabelText('Runs in'), { target: { value: 'a1' } }); });
    await waitFor(() => expect(access.value).toBe('auto'));
    expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/tmp/gb', 'a1');
    await act(async () => { fireEvent.change(screen.getByTestId('new-agent-mission'), { target: { value: 'Run tests' } }); });
    await submitWhenReady();
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalledWith('p2', '/tmp/gb', 'Run tests', 'default', 'a1', undefined, undefined, undefined, undefined, { fallbackAccess: 'ask' }));
  });

  it('Access starts at the Default access and can be changed (#2761)', async () => {
    window.clubhouse.app.getDefaultAccess = vi.fn().mockResolvedValue('auto');
    (await openWith({}));
    const access = screen.getByLabelText('Access') as HTMLSelectElement;
    await waitFor(() => expect(access.value).toBe('auto'));
    expect([...access.options].map((o) => o.textContent)).toEqual(['Plan', 'Ask first', 'Auto-accept edits', 'Auto', 'Full access']);
    expect(screen.getByText('A check decides what needs your approval. It can be wrong.')).toBeTruthy();
    await act(async () => { fireEvent.change(access, { target: { value: 'auto_edit' } }); });
    await waitFor(() => expect(screen.getByLabelText('Own worktree and branch')).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-submit')); });
    expect(createDurableAgent).toHaveBeenCalledWith(
      { id: 'p1', path: '/tmp/ch' },
      expect.objectContaining({ access: 'auto_edit' }),
      expect.anything(),
    );
  });

  it('a quick agent starts at the Default access', async () => {
    window.clubhouse.app.getDefaultAccess = vi.fn().mockResolvedValue('full_access');
    await renderSettled(<NewAgentPage request={req({ kind: 'quick' })} />);
    await waitFor(() => expect((screen.getByLabelText('Access') as HTMLSelectElement).value).toBe('full_access'));
    await act(async () => { fireEvent.change(screen.getByTestId('new-agent-mission'), { target: { value: 'Fix the build' } }); });
    await submitWhenReady();
    // Left at the Default access, the level goes as the fallback, for the spawn to resolve.
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalledWith('p1', '/tmp/ch', 'Fix the build', 'default', undefined, 'claude-code', undefined, undefined, undefined, { fallbackAccess: 'full_access' }));
  });

  it("keeps Access at Ask first, disabled, for a CLI that doesn't support permissions", async () => {
    window.clubhouse.app.getDefaultAccess = vi.fn().mockResolvedValue('full_access');
    await act(async () => { useOrchestratorStore.setState({ allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code', capabilities: { permissions: false } }] as never }); });
    (await openWith({}));
    const access = screen.getByLabelText('Access') as HTMLSelectElement;
    await waitFor(() => expect(useDefaultAccessStore.getState().defaultAccess).toBe('full_access'));
    expect(access.value).toBe('ask');
    expect(access.disabled).toBe(true);
    expect(screen.getByText("Claude Code doesn't support it.")).toBeTruthy();
    await waitFor(() => expect(screen.getByLabelText('Own worktree and branch')).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-submit')); });
    expect(createDurableAgent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ access: 'ask' }), expect.anything());
  });

  it('calls the CLI field "Runs on" (#2233)', async () => {
    await renderSettled(<NewAgentPage request={req()} />);
    expect(screen.getByLabelText('Runs on').tagName).toBe('SELECT');
    expect(screen.queryByText('Orchestrator', { selector: 'label' })).toBeNull();
  });

  it("says a quick agent in another agent's worktree runs on that agent's CLI", async () => {
    await renderSettled(<NewAgentPage request={req({ kind: 'quick' })} />);
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-project')); });
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /Goobers/ })); });
    await act(async () => { fireEvent.change(screen.getByLabelText('Runs in'), { target: { value: 'a1' } }); });
    expect(screen.getByText('Runs on the same CLI as gallant-swift.')).toBeTruthy();
    expect(screen.getByLabelText('Runs on')).toBeDisabled();
  });

  it('the picker searches every project', async () => {
    await renderSettled(<NewAgentPage request={req()} />);
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-project')); });
    await act(async () => { fireEvent.change(screen.getByLabelText('Find a project'), { target: { value: 'goob' } }); });
    const list = screen.getByRole('listbox', { name: 'Project' });
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual([expect.stringContaining('Goobers')]);
  });

  const submitWhenReady = async () => {
    const submit = screen.getByTestId('new-agent-submit') as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    await act(async () => { fireEvent.click(submit); });
  };
  const openWith = async (over: Partial<NewAgentRequest>) => {
    const request = req(over);
    useChromeStore.setState({ newAgent: request, newAgentBusy: false, newAgentKnownIds: null });
    return await renderSettled(<NewAgentPage request={request} />);
  };

  it('waits for the git check before Create is enabled', async () => {
    let resolveGit: (v: boolean) => void = () => {};
    window.clubhouse.project.checkGit = vi.fn(() => new Promise<boolean>((r) => { resolveGit = r; }));
    await renderSettled(<NewAgentPage request={req()} />);
    expect((screen.getByTestId('new-agent-submit') as HTMLButtonElement).disabled).toBe(true);
    resolveGit(true);
    await waitFor(() => expect((screen.getByTestId('new-agent-submit') as HTMLButtonElement).disabled).toBe(false));
  });

  it('hands the new agent id to the opener and, with stayInView, stays put', async () => {
    await act(async () => { useUIStore.setState({ explorerTab: 'plugin:app:canvas' }); });
    const onCreated = vi.fn();
    const onClosed = vi.fn();
    (await openWith({ projectId: 'p2', onCreated, onClosed, stayInView: true }));
    expect(screen.getByTestId('new-agent-project').textContent).toContain('Goobers');
    await submitWhenReady();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('a-new'));
    expect(onClosed).toHaveBeenCalledWith('a-new');
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:canvas');
    expect(useChromeStore.getState().newAgent).toBeNull();
  });

  it('keeps the form open, with the error inline, when creation fails', async () => {
    createDurableAgent.mockImplementation(async (_p: unknown, _i: unknown, opts: { onError: (m: string) => void }) => { opts.onError('branch exists'); return null; });
    const onCreated = vi.fn();
    (await openWith({ onCreated }));
    await act(async () => { fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } }); });
    await submitWhenReady();
    expect((await screen.findByTestId('new-agent-error')).textContent).toBe("Couldn't create the agent: branch exists");
    expect(useChromeStore.getState().newAgent).not.toBeNull();
    expect(useChromeStore.getState().newAgentBusy).toBe(false);
    expect((screen.getByTestId('new-agent-name') as HTMLInputElement).value).toBe('keen-heron');
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('shows a quick agent that fails to start inline, keeping the mission', async () => {
    spawnQuickAgent.mockRejectedValue(new Error('CLI not found'));
    (await openWith({ kind: 'quick' }));
    await act(async () => { fireEvent.change(screen.getByTestId('new-agent-mission'), { target: { value: 'Fix it' } }); });
    await submitWhenReady();
    expect((await screen.findByTestId('new-agent-error')).textContent).toBe("Couldn't start the agent: CLI not found");
    expect((screen.getByTestId('new-agent-mission') as HTMLTextAreaElement).value).toBe('Fix it');
    expect(useChromeStore.getState().newAgent).not.toBeNull();
  });

  it('offers CLI recovery for a created plain agent instead of creating it again', async () => {
    createDurableAgent.mockImplementation(async (_p: unknown, _i: unknown, opts: { onError: (m: string, id: string) => void }) => {
      opts.onError('CLI not found', 'a-created');
      return null;
    });
    (await openWith({}));
    await submitWhenReady();
    expect(await screen.findByTestId('new-agent-error')).toHaveTextContent("Created the agent and its worktree, but couldn't start it: CLI not found");
    expect(screen.queryByTestId('new-agent-submit')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Change CLI' })); });
    expect(useAgentStore.getState().agentSettingsOpenFor).toBe('a-created');
    expect(useAgentSettingsPages.getState().requestedPage).toEqual({ agentId: 'a-created', page: 'runtime' });
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(createDurableAgent).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'replace'] as const)('reports the created agent when an inline start failure is dismissed by %s', async (navigation) => {
    createDurableAgent.mockImplementation(async (_p: unknown, _i: unknown, opts: { onError: (m: string, id: string) => void }) => {
      opts.onError('CLI not found', 'a-created');
      return null;
    });
    const onCreated = vi.fn();
    const onClosed = vi.fn();
    (await openWith({ onCreated, onClosed }));
    await submitWhenReady();
    await screen.findByRole('button', { name: 'Change CLI' });
    act(() => {
      if (navigation === 'replace') useChromeStore.getState().openNewAgent('quick');
      else useChromeStore.getState().closeNewAgent();
    });
    expect(onCreated).toHaveBeenCalledExactlyOnceWith('a-created');
    expect(onClosed).toHaveBeenCalledExactlyOnceWith('a-created');
  });

  it('is busy while creating: Cancel is disabled and the button says so', async () => {
    createDurableAgent.mockReturnValue(new Promise(() => {}));
    (await openWith({}));
    await submitWhenReady();
    expect(screen.getByTestId('new-agent-submit').textContent).toBe('Creating…');
    expect((screen.getByText('Cancel') as HTMLButtonElement).disabled).toBe(true);
    expect(useChromeStore.getState().newAgentBusy).toBe(true);
  });

  describe('leaving while it creates', () => {
    const deferred = <T,>() => { let resolve!: (v: T) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; };

    it.each([false, true])('retains the outcome when unmounted before the chrome request closes (failed: %s)', async (failed) => {
      const pending = deferred<string | null>();
      let onError!: (message: string) => void;
      createDurableAgent.mockImplementation((_p: unknown, _i: unknown, opts: { onError: typeof onError }) => {
        onError = opts.onError;
        return pending.promise;
      });
      const onCreated = vi.fn();
      const onClosed = vi.fn();
      const page = (await openWith({ onCreated, onClosed }));
      await submitWhenReady();
      page.unmount();
      await act(async () => {
        if (failed) onError('No space left.');
        pending.resolve(failed ? null : 'a-late');
        await pending.promise;
      });
      expect(useToastStore.getState().toasts).toHaveLength(1);
      if (failed) expect(onCreated).not.toHaveBeenCalled();
      else expect(onCreated).toHaveBeenCalledExactlyOnceWith('a-late');
      expect(onClosed).toHaveBeenCalledExactlyOnceWith(failed ? null : 'a-late');
      expect(useChromeStore.getState().newAgent).toBeNull();
    });

    it.each([false, true])('does not toast an outcome for the agent already being viewed (failed: %s)', async (failed) => {
      const pending = deferred<string | null>();
      let onError!: (message: string, id?: string) => void;
      createDurableAgent.mockImplementation((_p: unknown, _i: unknown, opts: { onError: typeof onError }) => {
        onError = opts.onError;
        return pending.promise;
      });
      const onClosed = vi.fn();
      const page = (await openWith({ onClosed }));
      await submitWhenReady();
      act(() => {
        useChromeStore.getState().closeNewAgent();
        useAgentStore.setState({ activeAgentId: 'a-late' });
        useChromeStore.setState({ projectScopeId: null });
      });
      page.unmount();
      await act(async () => {
        if (failed) onError('CLI not found', 'a-late');
        pending.resolve(failed ? null : 'a-late');
        await pending.promise;
      });
      expect(useToastStore.getState().toasts).toHaveLength(0);
      expect(onClosed).toHaveBeenCalledExactlyOnceWith('a-late');
    });

    it('keeps identical off-page failures actionable for each creation', async () => {
      const attempts: { onError: (message: string, id?: string) => void; pending: ReturnType<typeof deferred<string | null>> }[] = [];
      createDurableAgent.mockImplementation((_p: unknown, _i: unknown, opts: { onError: (message: string, id?: string) => void }) => {
        const pending = deferred<string | null>();
        attempts.push({ onError: opts.onError, pending });
        return pending.promise;
      });
      for (let index = 0; index < 2; index++) {
        const page = (await openWith({}));
        await submitWhenReady();
        act(() => useChromeStore.getState().closeNewAgent());
        page.unmount();
      }
      await act(async () => {
        for (const [index, attempt] of attempts.entries()) {
          attempt.onError('CLI not found', `a-${index}`);
          attempt.pending.resolve(null);
          await attempt.pending.promise;
        }
      });
      const toasts = useToastStore.getState().toasts;
      expect(toasts).toHaveLength(2);
      for (const [index, toast] of toasts.entries()) {
        act(() => toast.action?.onClick());
        expect(useAgentStore.getState().activeAgentId).toBe(`a-${index}`);
        expect(useAgentStore.getState().agentSettingsOpenFor).toBe(`a-${index}`);
      }
    });

    it('onClosed waits for the creation, onCreated comes first, and nothing navigates', async () => {
      const pending = deferred<string | null>();
      createDurableAgent.mockReturnValue(pending.promise);
      const events: string[] = [];
      const page = (await openWith({ onCreated: (id) => events.push(`created:${id}`), onClosed: (id) => events.push(`closed:${id}`) }));
      await submitWhenReady();
      // The user goes to Help.
      act(() => { useUIStore.setState({ explorerTab: 'help' }); useChromeStore.getState().closeNewAgent(); });
      page.unmount();
      expect(events).toEqual([]);
      await act(async () => { pending.resolve('a-late'); await pending.promise; });
      expect(events).toEqual(['created:a-late', 'closed:a-late']);
      expect(useUIStore.getState().explorerTab).toBe('help');
      expect(useAgentStore.getState().activeAgentId).not.toBe('a-late');
      const toast = useToastStore.getState().toasts[0];
      expect(toast).toMatchObject({ type: 'info', action: { label: 'Open agent' } });
      const newerClosed = vi.fn();
      act(() => {
        useChromeStore.getState().openNewAgent('durable', 'p1', { onClosed: newerClosed });
        useChromeStore.getState().setNewAgentBusy(true, { projectIds: ['p1', 'p2'], agentIds: ['a1'] });
      });
      act(() => toast.action?.onClick());
      expect(useChromeStore.getState().newAgent).toBeNull();
      expect(newerClosed).not.toHaveBeenCalled();
      expect(useAgentStore.getState().activeAgentId).toBe('a-late');
      expect(useUIStore.getState().explorerTab).toBe('agents');
    });

    it('leaves a page opened meanwhile alone', async () => {
      const pending = deferred<string | null>();
      createDurableAgent.mockReturnValue(pending.promise);
      const first = vi.fn();
      (await openWith({ onClosed: first }));
      await submitWhenReady();
      act(() => useChromeStore.getState().openNewAgent('quick', 'p2'));
      const second = useChromeStore.getState().newAgent;
      await act(async () => { pending.resolve('a-late'); await pending.promise; });
      expect(useChromeStore.getState().newAgent).toBe(second);
      expect(first).toHaveBeenCalledExactlyOnceWith('a-late');
    });

    it('a failure after leaving ends with onClosed(null) and no onCreated', async () => {
      const pending = deferred<string>();
      spawnQuickAgent.mockReturnValue(pending.promise);
      const onCreated = vi.fn();
      const onClosed = vi.fn();
      (await openWith({ kind: 'quick', onCreated, onClosed }));
      await act(async () => { fireEvent.change(screen.getByTestId('new-agent-mission'), { target: { value: 'x' } }); });
      await submitWhenReady();
      act(() => useChromeStore.getState().closeNewAgent());
      expect(onClosed).not.toHaveBeenCalled();
      await act(async () => { pending.reject(new Error('nope')); await pending.promise.catch(() => {}); });
      expect(onClosed).toHaveBeenCalledExactlyOnceWith(null);
      expect(onCreated).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toEqual([expect.objectContaining({ type: 'error', message: "Couldn't start the agent: nope" })]);
    });

    it.each([undefined, 'a-created'])('toasts a plain creation failure after unmount (created id: %s)', async (createdAgentId) => {
      const pending = deferred<string | null>();
      let onError!: (message: string, id?: string) => void;
      createDurableAgent.mockImplementation((_p: unknown, _i: unknown, opts: { onError: typeof onError }) => {
        onError = opts.onError;
        return pending.promise;
      });
      const onClosed = vi.fn();
      const page = (await openWith({ onClosed }));
      await submitWhenReady();
      act(() => useChromeStore.getState().closeNewAgent());
      page.unmount();
      await act(async () => { onError('CLI not found', createdAgentId); pending.resolve(null); await pending.promise; });
      const toast = useToastStore.getState().toasts[0];
      expect(toast.type).toBe('error');
      expect(toast.message).toContain(createdAgentId ? "but couldn't start it" : "Couldn't create the agent");
      expect(onClosed).toHaveBeenCalledExactlyOnceWith(createdAgentId ?? null);
      if (createdAgentId) {
        expect(toast.action?.label).toBe('Change CLI');
        act(() => toast.action?.onClick());
        expect(useAgentStore.getState().agentSettingsOpenFor).toBe(createdAgentId);
      } else {
        expect(toast.action).toBeUndefined();
      }
    });
  });

  it('adding a project from the picker selects it and keeps the page', async () => {
    const added = { id: 'p3', name: 'Site', path: '/tmp/site' };
    await act(async () => { useProjectStore.setState({
      pickAndAddProject: vi.fn(async () => {
        useProjectStore.setState((st) => ({ projects: [...st.projects, added] as never, activeProjectId: 'p3' }));
        return added;
      }),
    } as never); });
    (await openWith({}));
    await act(async () => { fireEvent.click(screen.getByTestId('new-agent-project')); });
    await act(async () => { fireEvent.click(screen.getByText('Add project…')); });
    await waitFor(() => expect(screen.getByTestId('new-agent-project').textContent).toContain('Site'));
    expect(useChromeStore.getState().newAgent).not.toBeNull();
  });

  it('Cancel closes the page and tells the opener nothing was made', async () => {
    const onClosed = vi.fn();
    (await openWith({ onClosed }));
    await act(async () => { fireEvent.click(screen.getByText('Cancel')); });
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(onClosed).toHaveBeenCalledWith(null);
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}

async function clickWhenReady(target: Promise<HTMLElement>) {
  const element = await target;
  await act(async () => { fireEvent.click(element); });
}
