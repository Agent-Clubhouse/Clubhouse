vi.mock('./RemoteAgentLaunchCatalog', () => ({ RemoteAgentLaunchCatalog: () => <div data-testid="launch-catalog" /> }));
import { fireEvent, render, screen, act, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, HelperInProject } from '../../../shared/types';
import type { AgentGrantsView } from '../../../shared/agent-grant-changes';
import { resolveOrchestrationPolicy, type TurnOffOrchestrationResult } from '../../../shared/orchestration-policy';
import { useAgentStore } from '../../stores/agentStore';
import { requestLeaveAgentSettings, useAgentSettingsPages } from './agentSettingsPages';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteAgentSettingsView } from './RemoteAgentSettingsView';
import { clearAgentIconIntentsForTesting } from './RemoteAgentIcon';
vi.mock('./RemoteAgentHelperTemplate', () => ({ RemoteAgentHelperTemplate: () => null }));

const agent = { id: 'remote||sat||a1', projectId: 'remote||sat||p1', name: 'Cached name', kind: 'durable', status: 'sleeping', color: 'teal' } as Agent;
const field = (value: string | number | null, editable = 'sleeping') => ({ value, editable });
function settings(name = 'Host name', provider = 'claude-code') {
  return { agentId: 'a1', projectId: 'p1', sleeping: true, orchestration: { orchestrate: false, access: 'same', control: 'hands-off', maxHelpers: 3, crossProjectHelpers: false, connectToDispatcher: true, autoHelpers: null, maxHelpersCap: 10, controls: ['hands-off', 'ask-before-start', 'ask-everything'], accessLevels: ['same', 'standard', 'auto', 'bypass'] }, settings: {
    name: field(name), color: field('blue'), emoji: field(null), model: field('host-model'),
    runtime: { ...field('default'), resolved: 'chat' }, access: { ...field('default'), choices: [{ id: 'default', label: 'Host default' }, { id: 'full', label: 'Full access' }] },
    idleSleep: field('inherit', 'always'), contextWindow: { ...field(null), choices: [{ id: 'large', label: 'Host large context' }] },
    orchestrator: { ...field(null), resolved: provider },
  } };
}
const read = vi.fn();
const command = vi.fn();
const close = vi.fn(() => useAgentStore.setState({ agentSettingsOpenFor: null }));
beforeEach(() => {
  vi.clearAllMocks();
  clearAgentIconIntentsForTesting();
  window.clubhouse.annexClient.managedPartsRead = vi.fn().mockRejectedValue(new Error('managed_parts_not_supported_or_outcome_unknown'));
  window.clubhouse.annexClient.managedPartsReview = vi.fn(); window.clubhouse.annexClient.managedPartsSubmit = vi.fn(); window.clubhouse.annexClient.managedPartsOutcome = vi.fn();
  window.clubhouse.annexClient.managedSetupRead = vi.fn().mockRejectedValue(new Error('managed_setup_not_supported_or_outcome_unknown'));
  window.clubhouse.annexClient.managedSetupReview = vi.fn(); window.clubhouse.annexClient.managedSetupSubmit = vi.fn(); window.clubhouse.annexClient.managedSetupOutcome = vi.fn();
  window.clubhouse.annexClient.agentIconRead = vi.fn(async (_host, target) => ({ version: 1, target, revision: 'b'.repeat(64), hasImage: false, emoji: null, editable: true }));
  window.clubhouse.annexClient.agentInstructionsRead = vi.fn().mockRejectedValue(new Error('agent_instructions_not_supported_or_outcome_unknown'));
  window.clubhouse.annexClient.agentInstructionsReview = vi.fn(); window.clubhouse.annexClient.agentInstructionsSubmit = vi.fn(); window.clubhouse.annexClient.agentInstructionsOutcome = vi.fn();
  window.clubhouse.annexClient.agentPermissionsRead = vi.fn(async (_host, target) => ({ version: 1, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), content: '{}', provider: 'claude-code', relative: '.claude/settings.local.json', scope: 'agent-worktree', missing: false, editable: true }));
  window.clubhouse.annexClient.agentPermissionsReview = vi.fn(); window.clubhouse.annexClient.agentPermissionsSubmit = vi.fn(); window.clubhouse.annexClient.agentPermissionsOutcome = vi.fn();
  window.clubhouse.annexClient.agentProviderMcpRead = vi.fn().mockRejectedValue(new Error('agent_provider_mcp_not_supported_or_outcome_unknown'));
  window.clubhouse.annexClient.agentProviderMcpReview = vi.fn(); window.clubhouse.annexClient.agentProviderMcpSubmit = vi.fn(); window.clubhouse.annexClient.agentProviderMcpOutcome = vi.fn();
  window.clubhouse.annexClient.agentProviderSkillsInventory = vi.fn().mockRejectedValue(new Error('agent_provider_skills_not_supported_or_outcome_unknown'));
  window.clubhouse.annexClient.agentProviderSkillsRead = vi.fn(); window.clubhouse.annexClient.agentProviderSkillsReview = vi.fn();
  window.clubhouse.annexClient.agentProviderSkillsSubmit = vi.fn(); window.clubhouse.annexClient.agentProviderSkillsOutcome = vi.fn();
  window.clubhouse.annexClient.agentGetGrants = vi.fn(async () => ({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false }));
  window.clubhouse.annexClient.agentGetGrantTools = vi.fn(async () => ({}));
  window.clubhouse.annexClient.agentSetGrant = vi.fn(async () => ({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false }));
  window.clubhouse.annexClient.agentResetGrants = vi.fn(async () => ({ rows: [], carried: [], helper: false, dispatcher: false, orchestrates: false }));
  window.clubhouse.annexClient.agentListHelpers = vi.fn(async () => []);
  window.clubhouse.annexClient.agentBackupInfo = vi.fn(async () => null);
  useAgentSettingsPages.getState().reset();
  useAgentStore.setState({ agentSettingsOpenFor: agent.id, closeAgentSettings: close });
  useAnnexClientStore.setState({ satellites: [{ id: 'sat', fingerprint: 'sat', alias: 'Studio', state: 'connected' }] as never });
  window.clubhouse.annexClient.mobileRead = read;
  window.clubhouse.annexClient.chatCommand = command;
  read.mockResolvedValue(settings());
  command.mockResolvedValue({ status: 'completed', result: {} });
  vi.spyOn(window.clubhouse.agent, 'getDurableConfig');
});
const show = () => render(<RemoteAgentSettingsView agent={agent} />);
// The baseline form mounts before its child host reads clear sharedBusy.
async function clickReadyButton(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

async function readyControl(label: string) {
  const control = await screen.findByLabelText(label);
  await waitFor(() => expect(control).toBeEnabled());
  return control;
}
async function changeReadyControl(label: string, value: string) {
  fireEvent.change(await readyControl(label), { target: { value } });
}

describe('remote agent settings edits', () => {
  it('uses host live-rename capability while leaving spawn fields disabled and waits for the host outcome', async () => {
    const live = settings(); live.sleeping = false; live.settings.name.editable = 'always';
    read.mockResolvedValueOnce(live).mockResolvedValue({ ...live, settings: { ...live.settings, name: { ...live.settings.name, value: 'Live host name' } } });
    show();
    await changeReadyControl('Name', 'Live host name');
    expect(screen.getByLabelText('Model')).toBeDisabled();
    await clickReadyButton('Save settings');
    await waitFor(() => expect(command).toHaveBeenCalledWith('sat', expect.objectContaining({ type: 'agent.update', agentId: 'a1', name: 'Live host name' })));
    expect(await screen.findByText('Saved on Studio. Values below were read back from that computer.')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Live host name');
  });

  it('mounts selected-host permission rules with dirty-page/CLI/leave guards and no local permission access', async () => {
    show(); await readyControl('Allowed tools, one per line');
    expect(window.clubhouse.annexClient.agentPermissionsRead).toHaveBeenCalledExactlyOnceWith('sat', { projectId: 'p1', agentId: 'a1' });
    await changeReadyControl('Allowed tools, one per line', 'Read(**)');
    expect(useAgentSettingsPages.getState().dirtyPages).toContain('permissions'); expect(screen.getByLabelText('CLI ID')).toBeDisabled();
    await clickReadyButton('Close'); expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
    
  });
  it('edits a host library block without mounting local part hooks and protects its draft through the existing guard', async () => {
    const target = { projectId: 'p1', agentId: 'a1' }, part = { id: 'block', kind: 'block' as const, name: 'Host block', revision: 1, builtin: false };
    window.clubhouse.annexClient.managedSetupRead = vi.fn(async () => ({ version: 1, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), setup: { blocks: ['block'], skills: [], mcps: [] }, parts: [part] }));
    window.clubhouse.annexClient.managedPartsRead = vi.fn(async () => ({ version: 1, target: { ...target, partId: 'block' }, revision: 'c'.repeat(64), readProof: 'd'.repeat(64),
      part: { id: 'block', name: 'Host block', revision: 1, builtin: false, description: '', content: 'Host literal text' }, selected: true, consumers: [], templates: [] }));
    const localRead = vi.spyOn(window.clubhouse.managed, 'getPart'), localWrite = vi.spyOn(window.clubhouse.managed, 'updatePart');
    show(); await screen.findByRole('button', { name: 'Edit block' }); await waitFor(() => expect(screen.getByRole('button', { name: 'Edit block' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Edit block' })); await screen.findByLabelText('Block instructions'); await waitFor(() => expect(screen.getByLabelText('Block instructions')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Block instructions'), { target: { value: 'Unsaved host block' } });
    expect(window.clubhouse.annexClient.managedPartsRead).toHaveBeenCalledExactlyOnceWith('sat', { ...target, partId: 'block' });
    expect(window.clubhouse.annexClient.managedPartsReview).not.toHaveBeenCalled(); expect(localRead).not.toHaveBeenCalled(); expect(localWrite).not.toHaveBeenCalled();
    expect(screen.getByLabelText('CLI ID')).toBeDisabled(); expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    act(() => requestLeaveAgentSettings(vi.fn())); expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
  });
  it('mounts the host managed Builder with the existing leave guard and fences sibling settings while dirty', async () => {
    const target = { projectId: 'p1', agentId: 'a1' };
    window.clubhouse.annexClient.managedSetupRead = vi.fn(async () => ({ version: 1, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64),
      setup: { blocks: [], skills: [], mcps: [] }, parts: [{ id: 'block', kind: 'block', name: 'Host-only block', revision: 1, builtin: false }] }));
    const localRead = vi.spyOn(window.clubhouse.managed, 'getSetup'), localSave = vi.spyOn(window.clubhouse.managed, 'saveSetup');
    show(); await clickReadyButton('Add Host-only block');
    expect(window.clubhouse.annexClient.managedSetupRead).toHaveBeenCalledExactlyOnceWith('sat', target);
    expect(window.clubhouse.annexClient.managedSetupReview).not.toHaveBeenCalled(); expect(localRead).not.toHaveBeenCalled(); expect(localSave).not.toHaveBeenCalled();
    expect(screen.getByLabelText('CLI ID')).toBeDisabled(); expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    expect(useAgentSettingsPages.getState().dirtyPages).toContain('settings');
    act(() => requestLeaveAgentSettings(vi.fn())); expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
  });
  it('mounts only the selected-host MCP definition and protects its draft in the existing CLI/leave guard', async () => {
    const target = { projectId: 'p1', agentId: 'a1' }, content = '{"mcpServers":{}}';
    window.clubhouse.annexClient.agentProviderMcpRead = vi.fn(async () => ({ version: 1, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), provider: 'copilot-cli', relative: '.github/mcp.json', scope: 'shared-project-root', missing: false, editable: true, content }));
    window.clubhouse.annexClient.agentProviderMcpReview = vi.fn();
    show(); expect(await screen.findByLabelText('MCP JSON')).toHaveValue(content);
    await changeReadyControl('MCP JSON', '{"mcpServers":{"fixture":{"command":"inert"}}}');
    expect(window.clubhouse.annexClient.agentProviderMcpRead).toHaveBeenCalledExactlyOnceWith('sat', target); expect(window.clubhouse.annexClient.agentProviderMcpReview).not.toHaveBeenCalled();
    expect(screen.getByLabelText('CLI ID')).toBeDisabled();
    expect(useAgentSettingsPages.getState().dirtyPages).toContain('mcp'); await clickReadyButton('Close');
    expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
  });
  it('mounts only the selected host disk-skill editor and keeps its draft in the existing leave/provider guard', async () => {
    const target = { projectId: 'p1', agentId: 'a1' }, named = { ...target, name: 'review' };
    window.clubhouse.annexClient.agentProviderSkillsInventory = vi.fn(async () => ({ version: 1, target, provider: 'codex-cli', relative: '.agents/skills', scope: 'agent-worktree', rows: [{ name: 'review', managed: false }], total: 1, omitted: 0 }));
    window.clubhouse.annexClient.agentProviderSkillsRead = vi.fn(async () => ({ version: 1, target: named, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'agent-worktree', editable: true, content: 'Saved host skill' }));
    window.clubhouse.annexClient.agentProviderSkillsReview = vi.fn();
    show(); await clickReadyButton('review');
    expect(await screen.findByLabelText('Skill file')).toHaveValue('Saved host skill');
    await changeReadyControl('Skill file', 'Unsaved host skill');
    expect(window.clubhouse.annexClient.agentProviderSkillsInventory).toHaveBeenCalledExactlyOnceWith('sat', target);
    expect(window.clubhouse.annexClient.agentProviderSkillsRead).toHaveBeenCalledExactlyOnceWith('sat', named);
    expect(window.clubhouse.annexClient.agentProviderSkillsReview).not.toHaveBeenCalled();
    expect(screen.getByLabelText('CLI ID')).toBeDisabled();
    expect(useAgentSettingsPages.getState().dirtyPages).toContain('skills');
    await clickReadyButton('Close');
    expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
  });
  it('mounts the selected-host instruction controller with the normal unsaved-changes guard and preserves other setting paths', async () => {
    const target = { projectId: 'p1', agentId: 'a1' }, content = 'Existing selected-host instructions';
    const source = { version: 1 as const, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), content, provider: 'codex-cli', relative: 'AGENTS.md', scope: 'shared-project-root' as const, editable: true };
    const proposed = { operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { provider: source.provider, relative: source.relative, scope: source.scope, content: 'Human file edit' } };
    window.clubhouse.annexClient.agentInstructionsRead = vi.fn().mockResolvedValue(source);
    window.clubhouse.annexClient.agentInstructionsReview = vi.fn().mockResolvedValue(proposed);
    window.clubhouse.annexClient.agentInstructionsSubmit = vi.fn().mockResolvedValue({ operation: proposed.operation, subject: target, state: 'settled', applied: true, result: { saved: true } });
    const localRead = vi.spyOn(window.clubhouse.agentSettings, 'readInstructions');
    show(); await screen.findByLabelText('Instructions');
    expect(window.clubhouse.annexClient.agentInstructionsRead).toHaveBeenCalledWith('sat', target);
    await changeReadyControl('Instructions', 'Human file edit');
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['instructions']); expect(screen.getByLabelText('CLI ID')).toBeDisabled();
    await clickReadyButton('Close');
    await screen.findByText('Leave with unsaved changes?'); await clickReadyButton('Cancel');
    expect(screen.getByLabelText('Instructions')).toHaveValue('Human file edit'); expect(close).not.toHaveBeenCalled();
    vi.mocked(window.clubhouse.annexClient.agentInstructionsRead).mockResolvedValue({ ...source, revision: 'd'.repeat(64), content: 'Human file edit' });
    await clickReadyButton('Save instructions');
    await screen.findByText('The host applied the instructions change.');
    await waitFor(() => expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]));
    expect(window.clubhouse.annexClient.agentInstructionsReview).toHaveBeenCalledExactlyOnceWith('sat', { target, revision: source.revision, readProof: source.readProof, content: 'Human file edit' });
    expect(window.clubhouse.annexClient.agentInstructionsSubmit).toHaveBeenCalledExactlyOnceWith('sat', target, proposed);
    expect(command).not.toHaveBeenCalled(); expect(localRead).not.toHaveBeenCalled();
  });
  it('uses the host raw saved values, and saves only changed fields after completion and readback', async () => {
    show();
    expect(await screen.findByLabelText('Name')).toHaveValue('Host name');
    expect(screen.getByLabelText('Model')).toHaveValue('host-model');
    expect(screen.getByLabelText('View on next wake')).toHaveValue('default');
    expect(screen.getByLabelText('Access on next wake')).toHaveValue('default');
    expect(screen.getByLabelText('Context on next wake')).toHaveValue('');
    expect(read).toHaveBeenCalledWith('sat', 'agent-settings', 'a1');
    read.mockResolvedValue(settings('New name'));
    await changeReadyControl('Name', 'New name');
    await clickReadyButton('Save settings');
    expect(await screen.findByText('Saved on Studio. Values below were read back from that computer.')).toBeInTheDocument();
    expect(command).toHaveBeenCalledWith('sat', { type: 'agent.update', agentId: 'a1', name: 'New name' });
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]);
    await clickReadyButton('Close');
    expect(close).toHaveBeenCalledOnce();
    expect(screen.queryByText('Leave with unsaved changes?')).not.toBeInTheDocument();
  });

  it.each(['rejected', 'failed'])('shows a host %s result and retains the edited values', async (status) => {
    command.mockResolvedValue({ status, error: { message: 'Host refused this edit' } });
    show();
    await changeReadyControl('Name', 'Keep my draft');
    await clickReadyButton('Save settings');
    expect(await screen.findByRole('alert')).toHaveTextContent('Host refused this edit');
    expect(screen.getByLabelText('Name')).toHaveValue('Keep my draft');
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['settings']);
  });

  it('keeps drafts when host completion cannot be verified by readback', async () => {
    show();
    await changeReadyControl('Name', 'New name');
    read.mockRejectedValue(new Error('Host disconnected'));
    await clickReadyButton('Save settings');
    expect(await screen.findByRole('alert')).toHaveTextContent('Host disconnected');
    expect(screen.getByLabelText('Name')).toHaveValue('New name');
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
  });

  it('does not substitute defaults for incomplete or unavailable host settings', async () => {
    read.mockResolvedValue({ agentId: 'a1', sleeping: true, settings: { name: field('Host') } });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('incomplete');
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    read.mockResolvedValue(settings());
    await clickReadyButton('Read settings again');
    expect(await screen.findByLabelText('Name')).toHaveValue('Host name');
  });

  it('uses the same unsaved Close guard as local settings and Cancel retains the draft', async () => {
    show();
    await changeReadyControl('Name', 'Unsaved remote name');
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['settings']);
    await clickReadyButton('Close');
    expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
    await clickReadyButton('Cancel');
    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved remote name');
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['settings']);
    expect(useAgentSettingsPages.getState().pendingLeave).toBeNull();
  });

  it('guards navigation with a CLI-selection draft, and only confirmed discard runs its destination', async () => {
    let finishMcpRead!: () => void;
    window.clubhouse.annexClient.agentProviderMcpRead = vi.fn(() => new Promise<never>((_resolve, reject) => {
      finishMcpRead = () => reject(new Error('agent_provider_mcp_not_supported_or_outcome_unknown'));
    }));
    show();
    const cli = await screen.findByLabelText('CLI ID');
    expect(cli).toBeDisabled();
    const edit = changeReadyControl('CLI ID', 'codex-cli');
    expect(cli).toHaveValue('claude-code');
    await act(async () => finishMcpRead());
    await edit;
    const destination = vi.fn();
    act(() => requestLeaveAgentSettings(destination));
    expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
    expect(destination).not.toHaveBeenCalled();
    await clickReadyButton('Cancel');
    expect(screen.getByLabelText('CLI ID')).toHaveValue('codex-cli');
    act(() => requestLeaveAgentSettings(destination));
    await clickReadyButton('Leave');
    expect(close).toHaveBeenCalledOnce();
    expect(destination).toHaveBeenCalledOnce();
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]);
  });

  it('clears the shared dirty registration when its editor unmounts', async () => {
    const view = show();
    await changeReadyControl('Name', 'Draft');
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['settings']);
    view.unmount();
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]);
    expect(useAgentSettingsPages.getState().pendingLeave).toBeNull();
  });

  it('uses host editability while running and leaves unavailable setup fields absent', async () => {
    read.mockResolvedValue({ ...settings(), sleeping: false });
    show();
    await readyControl('Auto-sleep');
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.getByLabelText('CLI ID')).toBeDisabled();
    expect(screen.getByText(/Skill creation, deletion and managed tool editing/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Track the remaining settings in #3993' })).toHaveAttribute('href', 'https://github.com/Agent-Clubhouse/Clubhouse/issues/3993');
  });

  it('saves a helper policy patch and reads back the host values without changing other overrides', async () => {
    show();
    fireEvent.click(await readyControl('Let this agent manage helpers'));
    read.mockResolvedValue({ ...settings(), orchestration: { ...settings().orchestration, orchestrate: true } });
    await clickReadyButton('Save settings');
    await screen.findByText(/Saved on Studio/);
    expect(command).toHaveBeenCalledWith('sat', { type: 'agent.update', agentId: 'a1', orchestration: { orchestrate: true } });
    expect(screen.getByLabelText('Let this agent manage helpers')).toBeChecked();
  });

  it('shows a helper policy refusal and keeps the helper draft', async () => {
    command.mockResolvedValue({ status: 'rejected', error: { message: 'Helper limit exceeds host cap' } });
    show();
    await changeReadyControl('Helpers at once', '9');
    await clickReadyButton('Save settings');
    expect(await screen.findByRole('alert')).toHaveTextContent('Helper limit exceeds host cap');
    expect(screen.getByLabelText('Helpers at once')).toHaveValue(9);
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
  });

  it('resets helpers through the existing host command and reports a failed reset honestly', async () => {
    show();
    await screen.findByLabelText('Helpers at once');
    await clickReadyButton('Use host helper defaults');
    await screen.findByText(/Helper defaults saved on Studio/);
    expect(command).toHaveBeenCalledWith('sat', { type: 'agent.update', agentId: 'a1', orchestration: null });
    command.mockResolvedValue({ status: 'failed', error: { message: 'Storage is read-only' } });
    await clickReadyButton('Use host helper defaults');
    expect(await screen.findByRole('alert')).toHaveTextContent('Storage is read-only');
    expect(screen.queryByText(/Helper defaults saved/)).not.toBeInTheDocument();
  });

  it('applies a provider selection only using the host preview token and confirms readback', async () => {
    show();
    await changeReadyControl('CLI ID', 'codex-cli');
    command.mockResolvedValueOnce({ status: 'completed', result: { agentId: 'a1', provider: 'codex-cli', expectedState: 'host-token', canSave: true, blocked: null, settingsReset: ['model'], nextStart: 'new_session' } });
    await clickReadyButton('Preview CLI change');
    expect(await screen.findByText('The host allows this selection.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply CLI change' })).toBeEnabled());
    expect(command).toHaveBeenLastCalledWith('sat', { type: 'agent.providerPreview', contractVersion: 2, agentId: 'a1', provider: 'codex-cli' });
    read.mockResolvedValue(settings('Host name', 'codex-cli'));
    await clickReadyButton('Apply CLI change');
    expect(await screen.findByText('CLI saved on Studio. It has not been started.')).toBeInTheDocument();
    expect(command).toHaveBeenLastCalledWith('sat', { type: 'agent.providerChange', contractVersion: 2, agentId: 'a1', provider: 'codex-cli', expectedState: 'host-token' });
  });

  it('shows a refused provider change and keeps the selected provider without claiming it saved', async () => {
    show();
    await changeReadyControl('CLI ID', 'codex-cli');
    command.mockResolvedValueOnce({ status: 'completed', result: { agentId: 'a1', provider: 'codex-cli', expectedState: 'token', canSave: true, settingsReset: [], nextStart: 'new_session' } });
    await clickReadyButton('Preview CLI change');
    await screen.findByText('The host allows this selection.');
    command.mockResolvedValueOnce({ status: 'rejected', error: { message: 'The agent changed state' } });
    await clickReadyButton('Apply CLI change');
    expect(await screen.findByRole('alert')).toHaveTextContent('The agent changed state');
    expect(screen.getByLabelText('CLI ID')).toHaveValue('codex-cli');
    expect(screen.queryByText(/CLI saved/)).not.toBeInTheDocument();
  });

  it('shows a preview refusal and never offers an apply action for it', async () => {
    command.mockResolvedValue({ status: 'rejected', error: { message: 'Provider unavailable on host' } });
    let finishMcpRead!: () => void;
    window.clubhouse.annexClient.agentProviderMcpRead = vi.fn(() => new Promise<never>((_resolve, reject) => {
      finishMcpRead = () => reject(new Error('agent_provider_mcp_not_supported_or_outcome_unknown'));
    }));
    show();
    await screen.findByLabelText('CLI ID');
    expect(screen.getByRole('button', { name: 'Preview CLI change' })).toBeDisabled();
    expect(command).not.toHaveBeenCalled();
    await act(async () => finishMcpRead());
    await clickReadyButton('Preview CLI change');
    expect(await screen.findByRole('alert')).toHaveTextContent('Provider unavailable on host');
    expect(command).toHaveBeenCalledExactlyOnceWith('sat', { type: 'agent.providerPreview', contractVersion: 2, agentId: 'a1', provider: 'claude-code' });
    expect(screen.queryByRole('button', { name: 'Apply CLI change' })).not.toBeInTheDocument();
  });

  it('retains drafts when competing host edits differ from the requested readback', async () => {
    show();
    await changeReadyControl('Name', 'My draft');
    await clickReadyButton('Save settings');
    expect(await screen.findByRole('alert')).toHaveTextContent('readback differs');
    expect(screen.getByLabelText('Name')).toHaveValue('My draft');
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
  });
});

function policySettings(sandbox: string | null = 'read-only', approvalPolicy: string | null = 'never', editable = 'sleeping') {
  const base = settings('Host name', 'codex-cli');
  return { ...base, epoch: 'original-policy-epoch', executionPolicy: { version: 1, expectedState: 'a'.repeat(48), provider: 'codex-cli', runtime: 'chat', cliVersion: '0.163.0' },
    settings: { ...base.settings, sandbox: field(sandbox, editable), approvalPolicy: field(approvalPolicy, editable) } };
}

it('saves an MCP opt-out with its original host and paired review handle', async () => {
  const base = settings();
  const isolation = (value: boolean) => ({
    ...base, epoch: 'isolation-epoch', mcpIsolation: { version: 1, expectedState: 'b'.repeat(48) },
    settings: { ...base.settings, isolateMcps: { value, editable: 'always' } },
  });
  read.mockResolvedValueOnce(isolation(true)).mockResolvedValue(isolation(false));
  show();
  const toggle = await screen.findByRole('switch', { name: 'Isolate MCPs' });
  await waitFor(() => expect(toggle).toBeEnabled());
  fireEvent.click(toggle);
  await clickReadyButton('Save settings');
  await screen.findByText('Saved on Studio. Values below were read back from that computer.');
  expect(command).toHaveBeenCalledExactlyOnceWith('sat', {
    type: 'agent.update', agentId: 'a1', isolateMcps: false, epoch: 'isolation-epoch', expectedState: 'b'.repeat(48),
  });
});
describe('PHONE16 execution-policy fields', () => {
  it('hides policy controls for old hosts, even when legacy values are otherwise editable', async () => {
    read.mockResolvedValue(settings()); show(); await readyControl('Name');
    expect(screen.queryByLabelText('Sandbox')).not.toBeInTheDocument(); expect(screen.queryByLabelText('Approval policy')).not.toBeInTheDocument();
  });
  it('saves only the changed sandbox on its original reviewed epoch, independently of Access and approval', async () => {
    read.mockResolvedValueOnce(policySettings()).mockResolvedValue(policySettings('workspace-write')); show();
    await changeReadyControl('Sandbox', 'workspace-write');
    await clickReadyButton('Save settings');
    await screen.findByText('Saved on Studio. Values below were read back from that computer.');
    expect(command).toHaveBeenCalledExactlyOnceWith('sat', { type: 'agent.update', agentId: 'a1', sandbox: 'workspace-write', epoch: 'original-policy-epoch', expectedState: 'a'.repeat(48) });
    expect(screen.getByLabelText('Approval policy')).toHaveValue('never');
  });
  it('clears exactly the approval override and preserves the sandbox draft/readback', async () => {
    read.mockResolvedValueOnce(policySettings()).mockResolvedValue(policySettings('read-only', null)); show();
    await changeReadyControl('Approval policy', ''); await clickReadyButton('Save settings');
    await screen.findByText('Saved on Studio. Values below were read back from that computer.');
    expect(command).toHaveBeenCalledExactlyOnceWith('sat', { type: 'agent.update', agentId: 'a1', approvalPolicy: null, epoch: 'original-policy-epoch', expectedState: 'a'.repeat(48) });
    expect(screen.getByLabelText('Sandbox')).toHaveValue('read-only');
  });
  it.each(['sleeping', 'always'])('obeys host %s editability while currently running', async editable => {
    read.mockResolvedValue({ ...policySettings('read-only', 'never', editable), sleeping: false }); show();
    await readyControl('Auto-sleep');
    const sandbox = screen.getByLabelText('Sandbox');
    if (editable === 'always') expect(sandbox).toBeEnabled(); else expect(sandbox).toBeDisabled();
  });
  it('refuses malformed policy fields without substituting defaults or submitting a command', async () => {
    read.mockResolvedValue(policySettings('unknown-sandbox')); show(); await screen.findByRole('alert');
    expect(screen.queryByLabelText('Sandbox')).not.toBeInTheDocument(); expect(command).not.toHaveBeenCalled();
  });
  it('retires a policy draft and late write acknowledgement on same-host reconnection', async () => {
    let finish!: () => void; command.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    read.mockResolvedValue(policySettings()); show();
    await changeReadyControl('Sandbox', 'workspace-write');
    await clickReadyButton('Save settings');
    await waitFor(() => expect(command).toHaveBeenCalledOnce());
    await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 'sat', fingerprint: 'sat', alias: 'Studio', state: 'connected', connectionGeneration: 2 }] as never }); });
    await waitFor(() => expect(screen.getByLabelText('Sandbox')).toHaveValue('read-only'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled());
    const reads = read.mock.calls.length; await act(async () => finish());
    expect(read).toHaveBeenCalledTimes(reads); expect(screen.queryByText(/Saved on Studio/)).toBeNull();
  });
  it('keeps policy axes out of a legacy-only edit even when the host offers them', async () => {
    const view = policySettings(); read.mockResolvedValueOnce(view).mockResolvedValue({ ...view, settings: { ...view.settings, name: { value: 'Edited', editable: 'sleeping' } } }); show();
    await changeReadyControl('Name', 'Edited'); await clickReadyButton('Save settings');
    await screen.findByText('Saved on Studio. Values below were read back from that computer.');
    expect(command).toHaveBeenCalledExactlyOnceWith('sat', { type: 'agent.update', agentId: 'a1', name: 'Edited' });
  });
  it.each(['missing-handle', 'old-cli', 'unsupported-provider'])('does not invent writable policy for %s', async mode => {
    const value = policySettings(null, null);
    if (mode === 'missing-handle') delete (value.executionPolicy as { expectedState?: string }).expectedState;
    if (mode === 'old-cli') value.executionPolicy.cliVersion = '0.162.0';
    if (mode === 'unsupported-provider') value.executionPolicy.provider = 'claude-code';
    read.mockResolvedValue(value); show();
    if (mode === 'missing-handle') { await screen.findByRole('alert'); expect(screen.queryByLabelText('Sandbox')).toBeNull(); }
    else { await readyControl('Auto-sleep'); expect(screen.getByLabelText('Sandbox')).toBeDisabled(); expect(screen.getByLabelText('Approval policy')).toBeDisabled(); }
    expect(command).not.toHaveBeenCalled();
  });
  it('composes the landed real icon field with policy controls and locks it while a policy draft is dirty', async () => {
    read.mockResolvedValue(policySettings()); show();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose image…' })).toBeEnabled());
    await changeReadyControl('Sandbox', 'workspace-write');
    expect(screen.getByRole('button', { name: 'Choose image…' })).toBeDisabled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled());
    expect(command).not.toHaveBeenCalled();
  });
  it('refuses the same agent ID read from another registered project before offering policy edits', async () => {
    read.mockResolvedValue({ ...policySettings(), projectId: 'another-project' }); show();
    expect(await screen.findByRole('alert')).toHaveTextContent('selected registered project');
    expect(screen.queryByLabelText('Sandbox')).toBeNull(); expect(command).not.toHaveBeenCalled();
  });
  it('retires a deferred policy response on same-host connection generation change', async () => {
    let release!: (value: unknown) => void;
    read.mockReturnValueOnce(new Promise(resolve => { release = resolve; })).mockResolvedValue(policySettings('workspace-write'));
    show();
    await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 'sat', fingerprint: 'sat', alias: 'Studio', state: 'connected', connectionGeneration: 2 }] as never }); });
    await screen.findByLabelText('Sandbox');
    await act(async () => release(policySettings('read-only')));
    expect(screen.getByLabelText('Sandbox')).toHaveValue('workspace-write'); expect(command).not.toHaveBeenCalled();
  });
});

describe('remote grants and orchestration turn-off (#4666)', () => {
  it('renders remote Clubhouse permissions wired to the selected host without local IPC', async () => {
    window.clubhouse.annexClient.agentGetGrants = vi.fn(async (): Promise<AgentGrantsView> => ({
      helper: false,
      dispatcher: false,
      orchestrates: true,
      rows: [{ action: 'settings.app.read', target: { kind: 'app' }, mode: 'allow', defaultMode: 'allow', source: 'every_agent', fixed: false }],
    }));
    window.clubhouse.annexClient.agentGetGrantTools = vi.fn(async () => ({ 'settings.app.read': ['read_settings'] }));
    window.clubhouse.annexClient.agentSetGrant = vi.fn(async (): Promise<AgentGrantsView> => ({
      helper: false,
      dispatcher: false,
      orchestrates: true,
      rows: [{ action: 'settings.app.read', target: { kind: 'app' }, mode: 'ask', defaultMode: 'allow', source: 'user', fixed: false }],
    }));
    const localGrants = vi.spyOn(window.clubhouse.agent, 'getGrants');

    show();
    const group = await screen.findByRole('radiogroup', { name: /See app settings/i });
    expect(window.clubhouse.annexClient.agentGetGrants).toHaveBeenCalledWith('sat', 'p1', 'a1');
    expect(localGrants).not.toHaveBeenCalled();

    fireEvent.click(group.querySelector('input[value="ask"]')!);
    await waitFor(() => expect(window.clubhouse.annexClient.agentSetGrant).toHaveBeenCalledWith(
      'sat', 'p1', 'a1', { action: 'settings.app.read', target: { kind: 'app' }, mode: 'ask' },
    ));
  });

  it('asks whether to keep or delete live helpers when turning off remote orchestration', async () => {
    const withOrch = { ...settings(), orchestration: { ...settings().orchestration, orchestrate: true } };
    const withoutOrch = { ...settings(), orchestration: { ...settings().orchestration, orchestrate: false } };
    read.mockResolvedValueOnce(withOrch).mockResolvedValue(withoutOrch);
    window.clubhouse.annexClient.agentListHelpers = vi.fn(async (): Promise<HelperInProject[]> => [
      { projectPath: '/host/p1', projectId: 'p1', config: { id: 'h1', name: 'scout', color: 'blue', createdAt: '2026-01-01T00:00:00Z', parentAgentId: 'a1' } },
    ]);
    window.clubhouse.annexClient.agentTurnOffOrchestration = vi.fn(async (): Promise<TurnOffOrchestrationResult> => ({
      ok: true,
      message: 'Orchestration turned off',
      helperIds: ['h1'],
      policy: resolveOrchestrationPolicy({ orchestrate: false }),
    }));
    const localTurnOff = vi.spyOn(window.clubhouse.agent, 'turnOffOrchestration');

    show();
    fireEvent.click(await readyControl('Let this agent manage helpers'));
    await clickReadyButton('Save settings');

    expect(await screen.findByTestId('turn-off-orchestration')).toBeInTheDocument();
    expect(await screen.findByText('scout')).toBeInTheDocument();
    expect(command).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('turn-off-keep'));
    await waitFor(() => expect(window.clubhouse.annexClient.agentTurnOffOrchestration).toHaveBeenCalledWith('sat', 'p1', 'a1', 'keep', undefined));
    expect(localTurnOff).not.toHaveBeenCalled();
    expect(await screen.findByText(/Saved on Studio/)).toBeInTheDocument();
    expect(screen.getByLabelText('Let this agent manage helpers')).not.toBeChecked();
  });

  it('offers force delete when remote turn-off dispose is blocked by unsaved helper work', async () => {
    const withOrch = { ...settings(), orchestration: { ...settings().orchestration, orchestrate: true } };
    const withoutOrch = { ...settings(), orchestration: { ...settings().orchestration, orchestrate: false } };
    read.mockResolvedValueOnce(withOrch).mockResolvedValue(withoutOrch);
    window.clubhouse.annexClient.agentListHelpers = vi.fn(async (): Promise<HelperInProject[]> => [
      { projectPath: '/host/p1', projectId: 'p1', config: { id: 'h1', name: 'scout', color: 'blue', createdAt: '2026-01-01T00:00:00Z', parentAgentId: 'a1' } },
    ]);
    window.clubhouse.annexClient.agentTurnOffOrchestration = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        message: 'blocked',
        blocked: [{ agentId: 'h1', name: 'scout', checks: { dirty: 1, unpushed: 0, unmerged: 0 } }],
      })
      .mockResolvedValueOnce({
        ok: true,
        message: 'Orchestration turned off',
        helperIds: ['h1'],
        policy: resolveOrchestrationPolicy({ orchestrate: false }),
      });

    show();
    fireEvent.click(await readyControl('Let this agent manage helpers'));
    await clickReadyButton('Save settings');
    fireEvent.click(await screen.findByTestId('turn-off-dispose'));
    expect(await screen.findByTestId('turn-off-blocked')).toHaveTextContent('scout');
    fireEvent.click(screen.getByTestId('turn-off-force'));
    await waitFor(() => expect(window.clubhouse.annexClient.agentTurnOffOrchestration).toHaveBeenLastCalledWith('sat', 'p1', 'a1', 'dispose', true));
    expect(await screen.findByText(/Saved on Studio/)).toBeInTheDocument();
  });

  it('refuses turning orchestration off with live helpers when other fields are also drafted, keeping the draft intact', async () => {
    const withOrch = { ...settings(), orchestration: { ...settings().orchestration, orchestrate: true } };
    read.mockResolvedValue(withOrch);
    window.clubhouse.annexClient.agentListHelpers = vi.fn(async (): Promise<HelperInProject[]> => [
      { projectPath: '/host/p1', projectId: 'p1', config: { id: 'h1', name: 'scout', color: 'blue', createdAt: '2026-01-01T00:00:00Z', parentAgentId: 'a1' } },
    ]);
    window.clubhouse.annexClient.agentTurnOffOrchestration = vi.fn();

    show();
    await changeReadyControl('Name', 'Drafted name');
    fireEvent.click(await readyControl('Let this agent manage helpers'));
    await clickReadyButton('Save settings');

    expect(await screen.findByRole('alert')).toHaveTextContent(/Save your other settings before turning orchestration off/);
    expect(screen.queryByTestId('turn-off-orchestration')).not.toBeInTheDocument();
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
    expect(command).not.toHaveBeenCalled();
    expect(window.clubhouse.annexClient.agentTurnOffOrchestration).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Name')).toHaveValue('Drafted name');
    expect(screen.getByLabelText('Let this agent manage helpers')).not.toBeChecked();

    // Re-check Name back to baseline, change another orchestration field alongside orchestrate: false -> still refused.
    await changeReadyControl('Name', 'Host name');
    await changeReadyControl('Helpers at once', '6');
    await clickReadyButton('Save settings');
    expect(await screen.findByRole('alert')).toHaveTextContent(/Save your other settings before turning orchestration off/);
    expect(screen.queryByTestId('turn-off-orchestration')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Helpers at once')).toHaveValue(6);
    expect(command).not.toHaveBeenCalled();
  });

  it('offers Retry handshake for remote chat agents on click only, never on render (#4668)', async () => {
    window.clubhouse.chat.retryHandshake = vi.fn(async () => ({
      status: 'passed' as const,
      message: 'Handshake passed for this check.',
    }));
    show();
    const button = await screen.findByRole('button', { name: 'Retry handshake' });
    expect(window.clubhouse.chat.retryHandshake).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(window.clubhouse.chat.retryHandshake).toHaveBeenCalledWith('remote||sat||p1', 'remote||sat||a1'));
    expect(await screen.findByRole('status')).toHaveTextContent('Handshake passed for this check.');
  });
});
