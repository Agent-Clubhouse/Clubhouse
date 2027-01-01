import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';

vi.mock('../../hooks/useModelOptions', () => ({
  useModelOptions: () => ({ options: [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }], loading: false }),
}));
vi.mock('../../features/agents/chat/Composer', () => ({
  Composer: () => null,
  // Keep the formatter used by Settings while isolating the editor dependencies.
  effortWord: (effort: string) => effort === 'xhigh' ? 'Extra high' : `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`,
}));
const createDurableAgent = vi.fn();
vi.mock('../../features/agents/create-agent', () => ({ createDurableAgent: (...args: unknown[]) => createDurableAgent(...args) }));

import { NewAgentPage, quickIsolationText, quickTemplateHelp } from './NewAgentPage';
import { builderSettings, copySeed, draftFromSeed, templateSummary } from './NewManagedAgentSteps';
import { useAgentStore } from '../../stores/agentStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useUIStore } from '../../stores/uiStore';
import { useChromeStore, type NewAgentRequest } from '../chromeStore';
import * as chromeTelemetry from '../telemetry';
import { useToastStore } from '../../stores/toastStore';
import { useAgentSettingsPages } from '../../features/agents/agentSettingsPages';

const projects = [
  { id: 'p1', name: 'Clubhouse', path: '/tmp/ch' },
  { id: 'p2', name: 'Goobers', path: '/tmp/gb' },
];
const m = () => window.clubhouse.managed;

const builtinTemplate = {
  id: 'builtin-template-orchestrator',
  name: 'Orchestrator',
  description: 'Plans work and runs helpers to do it.',
  builtin: true,
  setup: { blocks: ['b-identity', 'b-orch'], skills: ['s-notes'], mcps: ['builtin-mcp-clubhouse'] },
  settings: { model: 'opus', orchestration: { orchestrate: true, maxHelpers: 3, access: 'same' as const } },
  usedBy: 0,
};
const customTemplate = {
  id: 'custom-release',
  name: 'Release lead',
  description: 'Cuts releases.',
  builtin: false,
  setup: { blocks: ['b-identity'], skills: [], mcps: [] },
  settings: {},
  usedBy: 1,
};

// Cut from the built-ins (D71): agents made from it keep working, but nothing offers it.
const retiredTemplate = {
  id: 'builtin-template-project-manager',
  name: 'Project Manager',
  description: 'Replaced by Product Owner.',
  builtin: true,
  retired: true as const,
  setup: { blocks: ['b-identity', 'b-pm'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
  settings: {},
  usedBy: 2,
};

let spawnDurableAgent: ReturnType<typeof vi.fn>;
const req = (over: Partial<NewAgentRequest> = {}): NewAgentRequest => ({ kind: 'durable', seq: 1, ...over });
const openWith = (over: Partial<NewAgentRequest> = {}) => {
  const request = req(over);
  useChromeStore.setState({ newAgent: request, newAgentBusy: false, newAgentKnownIds: null });
  return render(<NewAgentPage request={request} />);
};
const managedSwitch = () => screen.findByRole('switch', { name: 'Clubhouse managed' });

beforeEach(() => {
  useToastStore.setState({ toasts: [] });
  vi.restoreAllMocks();
  window.localStorage.clear();
  createDurableAgent.mockReset().mockResolvedValue('a-new');
  spawnDurableAgent = vi.fn().mockResolvedValue('m-new');
  window.clubhouse.project.checkGit = vi.fn().mockResolvedValue(true);
  useProjectStore.setState({ projects: projects as never, activeProjectId: 'p1', projectIcons: {} });
  useAgentStore.setState({
    agents: {
      a1: { id: 'a1', projectId: 'p2', name: 'gallant-swift', kind: 'durable', status: 'sleeping', color: 'blue', orchestrator: 'claude-code', model: 'opus', freeAgentMode: true },
      a2: { id: 'a2', projectId: 'p1', name: 'plain-otter', kind: 'durable', status: 'sleeping', color: 'emerald', orchestrator: 'claude-code' },
    } as never,
    spawnDurableAgent,
  } as never);
  useOrchestratorStore.setState({
    allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code', capabilities: { permissions: true } }] as never,
    enabled: ['claude-code'],
    availability: {},
  });
  useUIStore.setState({ explorerTab: 'agents', activeHostId: null });
  useChromeStore.setState({ newAgent: req(), newAgentBusy: false, lastProjectId: 'p2', projectActivity: {}, projectScopeId: null });
});

describe('NewAgentPage with Clubhouse-managed agents (#2893)', () => {

  it('managed is on by default and swaps the runtime rows for the managed footer', async () => {
    openWith();
    const toggle = await managedSwitch();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/Clubhouse builds its instructions, skills, MCP servers and settings from parts you choose/)).toBeTruthy();
    expect(screen.getByTestId('new-agent-image')).toBeTruthy();
    expect(screen.queryByLabelText('Runs on')).toBeNull();
    expect(screen.queryByTestId('new-agent-persona')).toBeNull();
    expect(screen.queryByLabelText('Own worktree and branch')).toBeNull();
    expect(screen.queryByLabelText('Access')).toBeNull();
    expect(screen.getByText('Copy another agent…')).toBeTruthy();
    expect(screen.getByTestId('new-agent-scratch').textContent).toBe('Build from scratch');
    expect(screen.getByTestId('new-agent-submit').textContent).toBe('Start with template');
    expect(screen.queryByText('From a template…')).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByLabelText('Runs on')).toBeTruthy();
    expect(screen.queryByTestId('new-agent-persona')).toBeNull();
    expect(screen.getByRole('switch', { name: 'Clubhouse features' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByTestId('new-agent-scratch')).toBeNull();
    expect(screen.queryByText('Copy another agent…')).toBeNull();
    expect(screen.getByTestId('new-agent-submit').textContent).toBe('Create');
    expect(screen.getByText('A plain agent. You manage its instructions, skills and MCP servers yourself.')).toBeTruthy();
  });

  it('remembers the last managed choice', async () => {
    const first = openWith();
    fireEvent.click(await managedSwitch());
    first.unmount();
    openWith();
    expect((await managedSwitch()).getAttribute('aria-checked')).toBe('false');
  });

  it('Start with template lists built-in and custom templates, and Create makes the agent from one', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [builtinTemplate, retiredTemplate, customTemplate] } as never);
    const create = vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new', name: 'keen-heron', color: 'emerald' } } as never);
    openWith();
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } });
    fireEvent.click(screen.getByRole('radio', { name: 'Emerald' }));
    fireEvent.click(screen.getByTestId('new-agent-submit'));

    const builtin = await screen.findByTestId('managed-template-builtin-template-orchestrator');
    expect(within(screen.getByRole('region', { name: 'Built-in' })).getByText('Orchestrator')).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Your templates' })).getByText('Release lead')).toBeTruthy();
    expect(builtin.textContent).toContain('2 blocks · 1 skill · 1 MCP server · helpers on, up to 3');
    // A retired built-in isn't offered (D71).
    expect(screen.queryByTestId('managed-template-builtin-template-project-manager')).toBeNull();
    expect(screen.queryByText('Project Manager')).toBeNull();
    expect(screen.getByTestId('managed-template-custom-release').textContent).toContain('Custom');
    // What agents from it can do through Clubhouse, from the default grants (#2971).
    const grants = screen.getByTestId('managed-template-grants-builtin-template-orchestrator');
    expect(grants.querySelector('summary')?.textContent).toBe('Through Clubhouse it can read and message agents it\'s connected to, and start and manage its own helpers.');
    expect(within(grants).getByText('Its helpers')).toBeTruthy();
    expect(screen.getByTestId('managed-template-grants-custom-release').querySelector('summary')?.textContent).not.toContain('helpers');

    fireEvent.click(within(builtin).getByRole('button', { name: 'Create from Orchestrator' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith('/tmp/ch', {
      name: 'keen-heron', color: 'emerald', templateId: 'builtin-template-orchestrator',
      settings: { orchestrator: 'claude-code' }, creationRequestId: expect.stringMatching(/^creating_/),
    }));
    await waitFor(() => expect(spawnDurableAgent).toHaveBeenCalledWith('p1', '/tmp/ch', expect.objectContaining({ id: 'm-new' }), false));
    await waitFor(() => expect(useChromeStore.getState().newAgent).toBeNull());
    expect(useAgentStore.getState().activeAgentId).toBe('m-new');
  });

  it.each(['p1', 'p2'])('uses the selected project path for the template view summary in %s', async projectId => {
    const template = { ...customTemplate, settings: { grants: [{ action: 'connection.read', target: { kind: 'project', project: { path: projects[0].path } }, mode: 'off' }] } };
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template] } as never);
    openWith({ projectId });
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'project-view' } });
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    const grants = await screen.findByTestId(`managed-template-grants-${template.id}`);
    const own = within(grants).getByText('Itself').nextElementSibling;
    expect(own?.textContent?.includes('View connections')).toBe(projectId === 'p2');
  });

  it.each([
    { manage: 'allow', target: 'self', mode: 'ask', caption: 'View connections (except where set differently)' },
    { manage: 'ask', target: 'connected', mode: 'off', caption: 'View connections (asks first, except where set differently)' },
  ] as const)('shows the typical $manage view with its $target exception in New Agent', async ({ manage, target, mode, caption }) => {
    const template = { ...customTemplate, settings: { grants: [
      { action: 'connection.manage', target: { kind: 'any' }, mode: manage },
      { action: 'connection.read', target: { kind: target }, mode },
    ] } };
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template] } as never);
    openWith({ projectId: 'p1' });
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'varying-view' } });
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    const grants = await screen.findByTestId(`managed-template-grants-${template.id}`);
    const any = within(grants).getByText('Every agent, project and library').nextElementSibling;
    expect(any?.textContent).toContain(caption);
  });

  it('Customize opens the builder from the template, and Create agent sends the setup and settings', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [builtinTemplate] } as never);
    const create = vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new' } } as never);
    openWith();
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } });
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    fireEvent.click(await screen.findByRole('button', { name: 'Customize Orchestrator' }));

    expect(screen.getByRole('heading', { name: 'Build keen-heron' })).toBeTruthy();
    expect(screen.getByText('Clubhouse · from the Orchestrator template · nothing runs until you create it')).toBeTruthy();
    expect(await screen.findByTestId('managed-builder-instructions')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByText("Instructions don't grant access. These settings do.")).toBeTruthy();
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('opus');
    expect(screen.getByRole('switch', { name: 'Can start helpers' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.change(screen.getByLabelText('Helpers at once'), { target: { value: '4' } });
    fireEvent.change(screen.getByTestId('new-agent-builder-agent-access'), { target: { value: 'auto' } });
    expect(screen.getByText('A check decides what needs your approval. It can be wrong.')).toBeTruthy();

    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('/tmp/ch', {
      creationRequestId: expect.stringMatching(/^creating_/),
      name: 'keen-heron',
      color: expect.any(String),
      setup: { blocks: ['b-identity', 'b-orch'], skills: ['s-notes'], mcps: ['builtin-mcp-clubhouse'], templateId: 'builtin-template-orchestrator' },
      settings: {
        orchestrator: 'claude-code',
        model: 'opus',
        access: 'auto',
        isolateMcps: true,
        orchestration: { orchestrate: true, maxHelpers: 4, access: 'same' },
      },
    }));
    await waitFor(() => expect(useChromeStore.getState().newAgent).toBeNull());
  });

  it('the Settings tab holds effort, helper selection, helper template, approvals, access and auto-sleep, and Create sends them (#2895)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [builtinTemplate, customTemplate] } as never);
    vi.spyOn(m(), 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'], opus: ['low', 'medium', 'high', 'xhigh'] } } as never);
    const create = vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new' } } as never);
    vi.spyOn(window.clubhouse.agent, 'getContextWindowOptions').mockResolvedValue({ configurable: true, kind: 'tier', label: 'Context', description: 'Catalog tier', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context' }], defaultTokens: null, maxTokens: null, costNote: '', applies: ['launch', 'resume'] });
    openWith();
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } });
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    fireEvent.click(await screen.findByRole('button', { name: 'Customize Orchestrator' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));

    const isolation = screen.getByRole('switch', { name: 'Isolate MCPs' });
    expect(isolation.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(isolation);
    expect(isolation.getAttribute('aria-checked')).toBe('false');
    const effort = screen.getByLabelText('Effort') as HTMLSelectElement;
    await waitFor(() => expect([...effort.options].map((o) => o.textContent)).toEqual(['CLI default', 'Low', 'Medium', 'High', 'Extra high']));
    fireEvent.change(effort, { target: { value: 'xhigh' } });
    fireEvent.change(await screen.findByLabelText('Context'), { target: { value: 'long_context' } });
    expect(screen.getByText('Its own worktree and branch')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Helper selection'), { target: { value: 'smart' } });
    const helperTemplate = screen.getByLabelText('Helper template') as HTMLSelectElement;
    await waitFor(() => expect([...helperTemplate.options].map((o) => o.textContent)).toContain('Release lead'));
    fireEvent.change(helperTemplate, { target: { value: 'custom-release' } });
    fireEvent.change(screen.getByLabelText('Approvals'), { target: { value: 'ask-before-start' } });
    fireEvent.change(screen.getByLabelText('Auto-sleep'), { target: { value: 'never' } });

    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('/tmp/ch', expect.objectContaining({
      settings: {
        orchestrator: 'claude-code',
        model: 'opus',
        effort: 'xhigh',
        contextWindow: 'long_context',
        access: 'ask',
        isolateMcps: false,
        orchestration: { orchestrate: true, maxHelpers: 3, access: 'same', autoHelpers: true, control: 'ask-before-start' },
        idleSleep: 'never',
        helperTemplateId: 'custom-release',
      },
    })));
  });

  it('each Settings row puts its control beside the label and the description under both (#3187)', async () => {
    vi.spyOn(m(), 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'] } } as never);
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    const effort = screen.getByLabelText('Effort') as HTMLSelectElement;
    await waitFor(() => expect(effort.disabled).toBe(false));
    const row = effort.closest('[data-testid="setting-row"]') as HTMLElement;
    const label = within(row).getByTestId('setting-row-label');
    const control = within(row).getByTestId('setting-row-control');
    const help = within(row).getByTestId('setting-row-help');
    expect(label.textContent).toBe('Effort');
    expect(control.contains(effort)).toBe(true);
    // Label and control share the first line; the description is the row's last child.
    expect(label.parentElement).toBe(control.parentElement);
    expect(row.lastElementChild).toBe(help);
    expect(help.textContent).toBe('How hard the model thinks. A new model or CLI goes back to the CLI default.');
    const labels = screen.getAllByTestId('setting-row-label').map((l) => l.textContent);
    expect(labels).toEqual(expect.arrayContaining(['Runs on', 'Effort', 'Workspace', 'Access', 'Orchestration', 'Auto-sleep']));
    for (const r of screen.getAllByTestId('setting-row')) {
      expect(within(r).getAllByTestId('setting-row-control')).toHaveLength(1);
    }
  });

  it('a new model goes back to the CLI default effort', async () => {
    vi.spyOn(m(), 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'], opus: ['high'] } } as never);
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    const effort = screen.getByLabelText('Effort') as HTMLSelectElement;
    await waitFor(() => expect(effort.disabled).toBe(false));
    fireEvent.change(effort, { target: { value: 'low' } });
    expect(effort.value).toBe('low');
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'opus' } });
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe('');
  });

  it('Preview renders the unsaved draft as delivery would, with the name typed and its settings (#2895)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [builtinTemplate] } as never);
    const previewDraft = vi.spyOn(m(), 'previewDraft').mockResolvedValue({ ok: true, value: {
      instructions: 'You are keen-heron.', rawInstructions: 'You are @@AgentName.',
      blocks: [{ id: 'b-identity', name: 'Identity', builtin: true, usedBy: 0, startLine: 1, endLine: 1, rawStartLine: 1, rawEndLine: 1 }],
      skills: [], mcps: [], missing: [],
      settings: [{ key: 'model', label: 'Model', value: 'opus' }],
    } } as never);
    openWith();
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } });
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    fireEvent.click(await screen.findByRole('button', { name: 'Customize Orchestrator' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Preview' }));

    const preview = await screen.findByRole('list', { name: 'Instruction blocks and their text' });
    const block = within(preview).getByTestId('managed-preview-block');
    expect(within(preview).getAllByRole('listitem')).toHaveLength(1);
    expect(within(block).getByTestId('managed-preview-block-text').textContent).toBe('You are keen-heron.');
    expect(within(block).getByTestId('managed-preview-block-label').textContent).toBe('1 IdentityBuilt-in · lines 1 to 1');
    expect(screen.queryByText('The preview appears once the agent exists.')).toBeNull();
    expect(previewDraft).toHaveBeenCalledWith('/tmp/ch', {
      name: 'keen-heron',
      setup: { blocks: ['b-identity', 'b-orch'], skills: ['s-notes'], mcps: ['builtin-mcp-clubhouse'] },
      settings: expect.objectContaining({ orchestrator: 'claude-code', model: 'opus', orchestration: { orchestrate: true, maxHelpers: 3, access: 'same' } }),
    });
    expect(screen.getByTestId('managed-preview-setting-model').textContent).toBe('opus');
    fireEvent.click(screen.getByRole('switch', { name: 'Show wildcards' }));
    const rawPreview = screen.getByRole('list', { name: 'Instruction blocks and their text' });
    const rawBlock = within(rawPreview).getByTestId('managed-preview-block');
    expect(within(rawPreview).getAllByRole('listitem')).toHaveLength(1);
    expect(within(rawBlock).getByTestId('managed-preview-block-text').textContent).toBe('You are @@AgentName.');
    expect(within(rawBlock).getByTestId('managed-preview-block-label').textContent).toBe('1 IdentityBuilt-in · lines 1 to 1');
  });

  it('Build from scratch starts the builder with the identity block and the Clubhouse MCP server', async () => {
    const create = vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new' } } as never);
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    expect(screen.getByText(/· from scratch ·/)).toBeTruthy();
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('/tmp/ch', expect.objectContaining({
      setup: { blocks: ['builtin-block-identity'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
      settings: { orchestrator: 'claude-code', access: 'ask', isolateMcps: true, orchestration: { orchestrate: false } },
    })));
  });

  it('keeps the builder open with the error inline when creation fails', async () => {
    vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: false, code: 'name_taken' } as never);
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    expect((await screen.findByTestId('new-agent-error')).textContent).toBe("Couldn't create the agent: That name is taken. Pick another.");
    expect(screen.getByTestId('new-agent-builder')).toBeTruthy();
    expect(spawnDurableAgent).not.toHaveBeenCalled();
  });

  it.each([undefined, 'claude-code'] as const)('uses the offered CLI unless the template sets one (%s), including on the pending row', async (templateCli) => {
    useOrchestratorStore.setState({
      allOrchestrators: [
        { id: 'claude-code', displayName: 'Claude Code' },
        { id: 'copilot-cli', displayName: 'Copilot CLI' },
      ] as never,
      enabled: ['copilot-cli'],
      availability: { 'claude-code': { available: false }, 'copilot-cli': { available: true } },
    });
    const template = { ...builtinTemplate, settings: { ...builtinTemplate.settings, orchestrator: templateCli } };
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template] } as never);
    let complete!: (result: { ok: false; code: 'failed'; message: string }) => void;
    const create = vi.spyOn(m(), 'createAgent').mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
    const view = openWith();
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'cli-scout' } });
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    fireEvent.click(await screen.findByRole('button', { name: 'Create from Orchestrator' }));
    const cli = templateCli ?? 'copilot-cli';
    await waitFor(() => expect(create).toHaveBeenCalledWith(projects[0].path, expect.objectContaining({ settings: { orchestrator: cli } })));
    const pending = Object.values(useAgentStore.getState().agents).filter((a) => a.name === 'cli-scout');
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ status: 'creating', orchestrator: cli });
    complete({ ok: false, code: 'failed', message: 'Stopped for the test.' });
    await screen.findByTestId('new-agent-error');
    view.unmount();
  });

  it('reports a first-start failure as a start failure and keeps the created agent', async () => {
    vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new' } } as never);
    spawnDurableAgent.mockRejectedValueOnce(new Error('CLI login expired.'));
    const report = vi.spyOn(chromeTelemetry, 'reportChromeActionFailed');
    const remove = vi.spyOn(window.clubhouse.agent, 'deleteDurable');
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    expect((await screen.findByTestId('new-agent-error')).textContent).toBe("Created the agent and its folder, but couldn't start it: CLI login expired.");
    expect(useChromeStore.getState().newAgentBusy).toBe(false);
    expect(useChromeStore.getState().newAgent).not.toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith('agent_start', expect.any(Error));
    expect(report).not.toHaveBeenCalledWith('agent_create', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: 'Change CLI' }));
    expect(useAgentStore.getState().agentSettingsOpenFor).toBe('m-new');
    expect(useAgentSettingsPages.getState().requestedPage).toEqual({ agentId: 'm-new', page: 'runtime' });
    expect(useChromeStore.getState().newAgent).toBeNull();
  });

  it.each(['created', 'create_failed', 'start_failed'] as const)('keeps a managed %s outcome after closing mid-create', async (outcome) => {
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    vi.spyOn(m(), 'createAgent').mockImplementation(async () => {
      await pending;
      return (outcome === 'create_failed'
        ? { ok: false, code: 'failed', message: 'No space left.' }
        : { ok: true, value: { id: 'm-late' } }) as never;
    });
    if (outcome === 'start_failed') spawnDurableAgent.mockRejectedValueOnce(new Error('CLI login expired.'));
    const onCreated = vi.fn();
    const onClosed = vi.fn();
    const page = openWith({ onCreated, onClosed });
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    act(() => { useChromeStore.getState().closeNewAgent(); useUIStore.setState({ explorerTab: 'help' }); });
    page.unmount();
    await act(async () => { complete(); await pending; });
    await waitFor(() => expect(useToastStore.getState().toasts).toHaveLength(1));
    const toast = useToastStore.getState().toasts[0];
    expect(useUIStore.getState().explorerTab).toBe('help');
    expect(onClosed).toHaveBeenCalledExactlyOnceWith(outcome === 'create_failed' ? null : 'm-late');
    if (outcome === 'create_failed') {
      expect(toast).toMatchObject({ type: 'error', message: expect.stringContaining("Couldn't create the agent") });
      expect(toast.action).toBeUndefined();
      expect(onCreated).not.toHaveBeenCalled();
    } else {
      expect(onCreated).toHaveBeenCalledExactlyOnceWith('m-late');
      expect(toast.action?.label).toBe(outcome === 'created' ? 'Open agent' : 'Change CLI');
      expect(toast.type).toBe(outcome === 'created' ? 'info' : 'error');
      if (outcome === 'start_failed') expect(toast.message).toContain("Created the agent and its folder, but couldn't start it");
      act(() => toast.action?.onClick());
      expect(useAgentStore.getState().activeAgentId).toBe('m-late');
      if (outcome === 'start_failed') expect(useAgentStore.getState().agentSettingsOpenFor).toBe('m-late');
    }
  });

  it('Back returns to the form with the identity kept', async () => {
    openWith();
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } });
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(screen.getByText('Back'));
    expect((screen.getByTestId('new-agent-name') as HTMLInputElement).value).toBe('keen-heron');
  });

  it('Copy another agent lists managed agents and opens the builder with its setup, model, CLI and Access', async () => {
    vi.spyOn(m(), 'getSetup').mockImplementation(async (_path: string, id: string) => ({
      ok: true,
      value: id === 'a1' ? { version: 1, blocks: ['b-identity'], skills: ['s-notes'], mcps: [], templateId: 'custom-release' } : null,
    }) as never);
    const create = vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new' } } as never);
    openWith();
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } });
    fireEvent.click(screen.getByText('Copy another agent…'));
    const list = await screen.findByRole('list', { name: 'Managed agents' });
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    expect(within(list).queryByText('plain-otter')).toBeNull();
    fireEvent.click(within(list).getByText('gallant-swift'));
    expect(await screen.findByText('Clubhouse · copied from gallant-swift · nothing runs until you create it')).toBeTruthy();
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('/tmp/ch', expect.objectContaining({
      name: 'keen-heron',
      setup: { blocks: ['b-identity'], skills: ['s-notes'], mcps: [], templateId: 'custom-release' },
      settings: expect.objectContaining({ orchestrator: 'claude-code', model: 'opus', access: 'auto' }),
    })));
  });

  it('Copy another agent brings its Access and orchestration from its config', async () => {
    vi.spyOn(m(), 'getSetup').mockImplementation(async (_path: string, id: string) => ({
      ok: true, value: id === 'a1' ? { version: 1, blocks: ['b-identity'], skills: [], mcps: ['builtin-mcp-clubhouse'] } : null,
    }) as never);
    const config = vi.spyOn(window.clubhouse.agent, 'getDurableConfig').mockResolvedValue({ id: 'a1', access: 'auto_edit', orchestration: { orchestrate: true, maxHelpers: 2, access: 'same' }, effort: 'high', idleSleep: 60, helperTemplateId: 'custom-release' } as never);
    const create = vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new' } } as never);
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByText('Copy another agent…'));
    fireEvent.click(within(await screen.findByRole('list', { name: 'Managed agents' })).getByText('gallant-swift'));
    await screen.findByTestId('new-agent-builder');
    expect(config).toHaveBeenCalledWith('/tmp/gb', 'a1');
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByRole('switch', { name: 'Can start helpers' }).getAttribute('aria-checked')).toBe('true');
    expect((screen.getByLabelText('Helpers at once') as HTMLInputElement).value).toBe('2');
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('/tmp/ch', expect.objectContaining({
      settings: expect.objectContaining({ access: 'auto_edit', orchestration: { orchestrate: true, maxHelpers: 2, access: 'same' }, effort: 'high', idleSleep: 60, helperTemplateId: 'custom-release' }),
    })));
  });

  it('Back then forward to the same start keeps the builder draft, and the name can be fixed meanwhile', async () => {
    vi.spyOn(m(), 'createAgent')
      .mockResolvedValueOnce({ ok: false, code: 'name_taken' } as never)
      .mockResolvedValueOnce({ ok: true, value: { id: 'm-new' } } as never);
    openWith();
    await managedSwitch();
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron' } });
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    fireEvent.change(screen.getByTestId('new-agent-builder-agent-access'), { target: { value: 'full_access' } });
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    expect((await screen.findByTestId('new-agent-error')).textContent).toMatch(/That name is taken/);

    fireEvent.click(screen.getByText('Back'));
    fireEvent.change(screen.getByTestId('new-agent-name'), { target: { value: 'keen-heron-2' } });
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    // Same tab, same level.
    expect((screen.getByTestId('new-agent-builder-agent-access') as HTMLSelectElement).value).toBe('full_access');
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    await waitFor(() => expect(m().createAgent).toHaveBeenLastCalledWith('/tmp/ch', expect.objectContaining({
      name: 'keen-heron-2',
      settings: expect.objectContaining({ access: 'full_access' }),
    })));
  });

  it('Esc in a field of the builder doesn\'t go Back; Esc elsewhere does', async () => {
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Can start helpers' }));
    fireEvent.keyDown(screen.getByLabelText('Helpers at once'), { key: 'Escape' });
    fireEvent.keyDown(screen.getByLabelText('Model'), { key: 'Escape' });
    expect(screen.getByTestId('new-agent-builder')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('heading', { name: /^Build / }), { key: 'Escape' });
    expect(screen.queryByTestId('new-agent-builder')).toBeNull();
    expect(screen.getByTestId('new-agent-name')).toBeTruthy();
  });

  it('⌘↵ inside the part dialog doesn\'t create the agent', async () => {
    const create = vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new' } } as never);
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-scratch'));
    fireEvent.click(await screen.findByTestId('managed-write-block'));
    const dialog = await screen.findByTestId('managed-part-dialog');
    fireEvent.keyDown(within(dialog).getByLabelText('Name'), { key: 'Enter', metaKey: true });
    fireEvent.keyDown(within(dialog).getByLabelText('Name'), { key: 'Enter', ctrlKey: true });
    expect(create).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('heading', { name: /^Build / }), { key: 'Enter', metaKey: true });
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  });

  it('can always start helpers: the Clubhouse MCP part is in every setup', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [{ ...builtinTemplate, setup: { ...builtinTemplate.setup, mcps: [] } }] } as never);
    const create = vi.spyOn(m(), 'createAgent').mockResolvedValue({ ok: true, value: { id: 'm-new' } } as never);
    openWith();
    await managedSwitch();
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    fireEvent.click(await screen.findByRole('button', { name: 'Customize Orchestrator' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    const helpers = screen.getByRole('switch', { name: 'Can start helpers' });
    expect(helpers).not.toBeDisabled();
    expect(screen.queryByText('Needs the Clubhouse MCP server.')).toBeNull();
    const before = helpers.getAttribute('aria-checked');
    fireEvent.click(helpers);
    const after = before === 'true' ? 'false' : 'true';
    expect(screen.getByRole('switch', { name: 'Can start helpers' }).getAttribute('aria-checked')).toBe(after);
    fireEvent.click(screen.getByTestId('new-agent-builder-create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('/tmp/ch', expect.objectContaining({
      settings: expect.objectContaining({ orchestration: expect.objectContaining({ orchestrate: after === 'true' }) }),
    })));
  });

  it('turning Clubhouse features off warns that hooks stop, not MCP, and creates the agent with them off', async () => {
    openWith();
    fireEvent.click(await managedSwitch());
    fireEvent.click(screen.getByRole('switch', { name: 'Clubhouse features' }));
    expect(screen.getByTestId('new-agent-features-warning').textContent).toBe(
      "Off: Clubhouse can't show this agent's status, permission prompts or changes.",
    );
    await waitFor(() => expect(screen.getByTestId('new-agent-submit')).not.toBeDisabled());
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    expect(createDurableAgent).toHaveBeenCalledWith(
      { id: 'p1', path: '/tmp/ch' },
      expect.objectContaining({ clubhouseFeatures: false }),
      expect.anything(),
    );
    expect(createDurableAgent.mock.calls[0][1]).not.toHaveProperty('persona');
  });

  it('offers remote managed creation through the isolated host form without local setup reads or creation', async () => {
    const projectId = 'remote||sat||p9';
    useUIStore.setState({ activeHostId: 'sat' });
    useProjectStore.setState({ projects: [...projects, { id: projectId, name: 'Far', path: '/far' }] as never });
    useRemoteProjectStore.setState({ satelliteProjects: { sat: [{ id: projectId, name: 'Far', path: '/host/far', remote: true, satelliteId: 'sat' }] as never } });
    useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Studio', state: 'connected' }] as never });
    window.clubhouse.annexClient.mobileRead = vi.fn().mockResolvedValue({ projectId: 'p9', isGitRepo: true, orchestrators: [], managed: { templates: [{ id: 'host-template', name: 'Host template' }] } });
    const localTemplates = vi.spyOn(m(), 'listTemplates');
    const localCreate = vi.spyOn(m(), 'createAgent');
    openWith({ projectId });
    expect(screen.getByTestId('remote-new-agent-page')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Kind')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'managed' } });
    expect(screen.getByLabelText('Kind')).toHaveValue('managed');
    expect(screen.getByRole('option', { name: 'Host template' })).toHaveValue('host-template');
    expect(window.clubhouse.annexClient.mobileRead).toHaveBeenCalledWith('sat', 'create-options', 'p9');
    expect(screen.queryByRole('switch', { name: 'Clubhouse managed' })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Clubhouse features' })).not.toBeInTheDocument();
    expect(localTemplates).not.toHaveBeenCalled();
    expect(localCreate).not.toHaveBeenCalled();
    expect(createDurableAgent).not.toHaveBeenCalled();
  });
});

describe('templateSummary', () => {
  it('counts parts and adds helpers only when orchestration is on', () => {
    expect(templateSummary(customTemplate)).toBe('1 block · 0 skills · 0 MCP servers');
    expect(templateSummary(builtinTemplate)).toBe('2 blocks · 1 skill · 1 MCP server · helpers on, up to 3');
  });
});

describe('NewAgentPage, a quick agent from a template (D25)', () => {
  const serverTemplate = {
    id: 'custom-workiq', name: 'WorkIQ reader', description: '', builtin: false,
    setup: { blocks: ['b-identity'], skills: [], mcps: ['builtin-mcp-clubhouse', 'p-workiq'] },
    settings: { model: 'opus', access: 'full_access' as const }, usedBy: 0,
  };
  let spawnQuickAgent: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    spawnQuickAgent = vi.fn().mockResolvedValue('q-new');
    useAgentStore.setState({ spawnQuickAgent } as never);
  });
  const typeMission = () => fireEvent.change(screen.getByTestId('new-agent-mission'), { target: { value: 'Summarize the inbox' } });

  it('shows None and the templates under the mission box, keeps the mission, and starts from the one picked', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [builtinTemplate, retiredTemplate, serverTemplate] } as never);
    openWith({ kind: 'quick' });
    const select = await screen.findByTestId('new-agent-quick-template') as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(screen.getByTestId('new-agent-mission').compareDocumentPosition(select) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Project Manager is retired (D71), so it isn't listed.
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['None', 'Orchestrator', 'WorkIQ reader (yours)']);
    expect(select.value).toBe('');
    expect(screen.getByTestId('new-agent-quick-template-help').textContent).toBe('Optional. Starts the agent with a template’s instructions and MCP servers.');

    expect(screen.getByTestId('new-agent-quick-isolation').textContent).toBe('Off');
    fireEvent.change(select, { target: { value: 'custom-workiq' } });
    expect(screen.getByTestId('new-agent-quick-isolation').textContent).toBe('On');
    // The template fills in its model and Access; the rows stay to change them.
    expect((screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement).value).toBe('opus');
    expect((screen.getByTestId('new-agent-access') as HTMLSelectElement).value).toBe('full_access');
    expect(screen.getByTestId('new-agent-quick-template-help').textContent)
      .toBe('Its instructions lead the agent’s prompt. Its MCP server can’t reach Claude Code, which reads them only from the folder’s own MCP file.');

    typeMission();
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalled());
    const call = spawnQuickAgent.mock.calls[0];
    expect(call[2]).toBe('Summarize the inbox');
    expect(call[3]).toBe('opus');
    expect(call[6]).toBe('full_access');
    expect(call[9]).toEqual({ managedTemplateId: 'custom-workiq', fallbackAccess: 'ask' });
  });

  it('leaves the model alone when the template\'s model is for a CLI that won\'t run', async () => {
    const otherCli = { ...serverTemplate, id: 'custom-codex', name: 'Codex reader', settings: { orchestrator: 'codex-cli', model: 'gpt-5-codex', freeAgentMode: true } };
    const noCli = { ...serverTemplate, id: 'custom-nocli', name: 'Loose', settings: { model: 'gpt-5-codex' } };
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [otherCli, noCli] } as never);
    openWith({ kind: 'quick' });
    const select = await screen.findByTestId('new-agent-quick-template') as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    const model = () => (screen.getByRole('combobox', { name: 'Model' }) as HTMLSelectElement).value;
    // Codex isn't available here, so Claude Code runs and keeps its own model; the template's Access still applies.
    // This one saved only the legacy flag, which reads as Auto.
    fireEvent.change(select, { target: { value: 'custom-codex' } });
    expect(model()).toBe('default');
    expect((screen.getByTestId('new-agent-access') as HTMLSelectElement).value).toBe('auto');
    // No CLI named, and the model isn't one of the current CLI's.
    fireEvent.change(select, { target: { value: 'custom-nocli' } });
    expect(model()).toBe('default');
    typeMission();
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalled());
    expect(spawnQuickAgent.mock.calls[0][3]).not.toBe('gpt-5-codex');
  });

  it('adds and leaves out parts for this launch only, shows them before the launch, and starts clean with each template (#2928)', async () => {
    const other = { ...serverTemplate, id: 'custom-other', name: 'Other' };
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [serverTemplate, other] } as never);
    const part = (id: string, name: string, kind: string) => ({ id, name, kind, description: '', builtin: false, usedBy: [], templates: [] });
    vi.spyOn(m(), 'listParts').mockImplementation(async (kind: string) => ({
      ok: true,
      value: kind === 'block'
        ? [part('b-identity', 'Identity', 'block'), part('b-tone', 'Tone', 'block')]
        : kind === 'mcp' ? [part('builtin-mcp-clubhouse', 'Clubhouse', 'mcp'), part('p-workiq', 'WorkIQ', 'mcp')] : [],
    }) as never);
    openWith({ kind: 'quick' });
    const select = await screen.findByTestId('new-agent-quick-template') as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: 'custom-workiq' } });
    // The template's parts, ticked, without the Clubhouse part every setup has. Claude Code takes no MCP
    // servers at launch, so the template's WorkIQ isn't listed and none can be added.
    const parts = await screen.findByTestId('quick-run-parts');
    await waitFor(() => expect(parts.textContent).toContain('Identity'));
    expect(parts.textContent).not.toContain('WorkIQ');
    expect(parts.textContent).not.toContain('Clubhouse');
    expect(Array.from((screen.getByTestId('quick-run-add') as HTMLSelectElement).options).map((o) => o.textContent)).toEqual(['Add a part…', 'Tone']);
    expect(screen.getByTestId('quick-run-summary').textContent).toBe('The template as it is. Untick a part to leave it out of this run, or add one.');
    fireEvent.click(screen.getByRole('checkbox', { name: /Identity/ }));
    fireEvent.change(screen.getByTestId('quick-run-add'), { target: { value: 'b-tone' } });
    expect(screen.getByRole('checkbox', { name: /Tone/ })).toBeChecked();
    expect(screen.getByTestId('quick-run-summary').textContent).toBe('WorkIQ reader template, plus Tone, minus Identity. For this run only: the template doesn’t change.');
    // Another template starts clean, and so does coming back.
    fireEvent.change(select, { target: { value: 'custom-other' } });
    fireEvent.change(select, { target: { value: 'custom-workiq' } });
    expect(screen.getByTestId('quick-run-summary').textContent).toBe('The template as it is. Untick a part to leave it out of this run, or add one.');
    fireEvent.click(screen.getByRole('checkbox', { name: /Identity/ }));
    fireEvent.change(screen.getByTestId('quick-run-add'), { target: { value: 'b-tone' } });
    typeMission();
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalled());
    expect(spawnQuickAgent.mock.calls[0][9]).toEqual({ managedTemplateId: 'custom-workiq', fallbackAccess: 'ask', addParts: ['b-tone'], removeParts: ['b-identity'] });
  });

  it('a template\'s Access goes when another template without one, or None, is picked, unless the person changed it (#2999)', async () => {
    const free = { ...serverTemplate, id: 'custom-free', name: 'Free', settings: { access: 'full_access' } };
    const bare = { ...serverTemplate, id: 'custom-bare', name: 'Bare', settings: {} };
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [free, bare] } as never);
    openWith({ kind: 'quick' });
    const select = await screen.findByTestId('new-agent-quick-template') as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    const access = () => (screen.getByTestId('new-agent-access') as HTMLSelectElement).value;
    const before = access();
    fireEvent.change(select, { target: { value: 'custom-free' } });
    expect(access()).toBe('full_access');
    fireEvent.change(select, { target: { value: 'custom-bare' } });
    expect(access()).toBe(before);
    fireEvent.change(select, { target: { value: 'custom-free' } });
    fireEvent.change(select, { target: { value: '' } });
    expect(access()).toBe(before);
    // The person's own choice stays.
    fireEvent.change(select, { target: { value: 'custom-free' } });
    fireEvent.change(screen.getByTestId('new-agent-access'), { target: { value: 'auto' } });
    fireEvent.change(select, { target: { value: 'custom-bare' } });
    expect(access()).toBe('auto');
    // A level the person already had stays theirs when a template sets the same one.
    fireEvent.change(screen.getByTestId('new-agent-access'), { target: { value: 'full_access' } });
    fireEvent.change(select, { target: { value: 'custom-free' } });
    fireEvent.change(select, { target: { value: '' } });
    expect(access()).toBe('full_access');
  });

  it('None starts a quick agent with no template', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [serverTemplate] } as never);
    openWith({ kind: 'quick' });
    const select = await screen.findByTestId('new-agent-quick-template') as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    fireEvent.change(select, { target: { value: 'custom-workiq' } });
    fireEvent.change(select, { target: { value: '' } });
    typeMission();
    fireEvent.click(screen.getByTestId('new-agent-submit'));
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalled());
    expect(spawnQuickAgent.mock.calls[0][9]).toEqual({ fallbackAccess: 'ask' });
  });
});

describe('quickIsolationText', () => {
  const cli = { name: 'Claude Code', canIsolate: true };
  const template = (isolateMcps?: boolean) => ({ name: 'Reader', settings: { isolateMcps } });

  it('is off without a template, and follows the template otherwise', () => {
    expect(quickIsolationText(null, cli).state).toBe('Off');
    expect(quickIsolationText(template(), cli).state).toBe('On');
    expect(quickIsolationText(template(false), cli).state).toBe('Off');
  });

  it('never claims isolation for a CLI that has none', () => {
    expect(quickIsolationText(template(), { name: 'Antigravity', canIsolate: false }).state).toBe('Not supported');
  });
});

describe('quickTemplateHelp', () => {
  const opts = { mcpLaunchFlags: true, cliName: 'Codex' };
  const setup = (mcps: string[], skills: string[] = []) => ({ setup: { blocks: ['b'], skills, mcps } });

  it('says the servers are passed at launch on a CLI that takes them', () => {
    expect(quickTemplateHelp(setup(['builtin-mcp-clubhouse', 'a', 'b']), opts)).toBe('Its instructions lead the agent’s prompt. Its 2 MCP servers are passed at launch.');
  });

  it('says what can\'t reach the agent: servers on a CLI without launch flags and skills, never Clubhouse tools', () => {
    expect(quickTemplateHelp(setup(['a'], ['s1', 's2']), { mcpLaunchFlags: false, cliName: 'Claude Code' })).toBe(
      'Its instructions lead the agent’s prompt. Its MCP server can’t reach Claude Code, which reads them only from the folder’s own MCP file. Its skills aren’t used, since a quick agent has no folder of its own.',
    );
    expect(quickTemplateHelp(undefined, opts)).toBe('Optional. Starts the agent with a template’s instructions and MCP servers.');
  });
});


it('carries copied Context into Create/Preview and explicitly resets it when the draft changes model (#4273)', () => {
  const seed = copySeed({ agent: { id: 'source', name: 'Source', orchestrator: 'copilot-cli', model: 'exact-model' } as never, setup: { blocks: [], skills: [], mcps: [] }, config: { contextWindow: 'long_context' } });
  const draft = draftFromSeed(seed);
  expect(draft.contextWindow).toBe('long_context');
  const options = { orchestrator: 'copilot-cli', supportsPermissions: true, defaultAccess: 'ask' as const, limit: 2 };
  expect(builderSettings(draft, seed, options).contextWindow).toBe('long_context');
  expect(builderSettings({ ...draft, model: 'other', contextWindow: '' }, seed, options).contextWindow).toBeNull();
  expect(builderSettings({ ...draft, model: 'default', contextWindow: '' }, seed, options)).toMatchObject({ model: 'default', contextWindow: null });
});
