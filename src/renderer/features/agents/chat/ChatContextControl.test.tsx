import { remoteCommand, remoteRead } from '../../../services/remote-commands';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Agent, DurableAgentConfig } from '../../../../shared/types';
import { useProjectStore } from '../../../stores/projectStore';
import { foldChatEvents } from '../../../stores/chatStore';
import { chatFixture, FIXTURE_AGENT_ID } from './fixtures';
import { ChatContextControl } from './ChatContextControl';
vi.mock('../../../services/remote-commands', () => ({ remoteRead: vi.fn(), remoteCommand: vi.fn() }));
const catalog = vi.hoisted(() => ({ unavailable: false }));
vi.mock('../../../hooks/useContextWindowOptions', () => ({ useContextWindowOptions: () => catalog.unavailable ? { configurable: false, state: 'unavailable', label: 'Context', reason: 'Catalog unavailable' } : ({ configurable: true, kind: 'tier', label: 'Context', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context', tokens: 200000 }], description: 'Tier choice.', costNote: '', applies: ['launch', 'resume'] }) }));
const agent: Agent = { id: FIXTURE_AGENT_ID, projectId: 'p', kind: 'durable', name: 'Test', color: 'blue', status: 'running', orchestrator: 'copilot-cli' };
let config: DurableAgentConfig;
beforeEach(() => {
  catalog.unavailable = false;
  config = { id: agent.id, name: 'Test', color: 'blue', createdAt: '2026-12-02', orchestrator: 'copilot-cli', model: 'm' };
  useProjectStore.setState({ projects: [{ id: 'p', name: 'Project', path: '/synthetic' }] });
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ ...config }));
  window.clubhouse.agent.updateDurableConfig = vi.fn(async (_p, _id, patch) => { config = { ...config, ...patch } as DurableAgentConfig; });
  window.clubhouse.managed.onChanged = vi.fn(() => () => {});
});
async function open() {
  render(<ChatContextControl agent={agent} state={foldChatEvents(undefined, agent.id, chatFixture('claude', 'conversation'))} />);
  fireEvent.click(screen.getByRole('button', { name: 'Context' }));
  await screen.findByRole('combobox', { name: 'Context' });
}
it('saves through the persisted canonical writer without changing the live session', async () => {
  await open();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'long_context' } });
  await screen.findByText('Saved for the next start or restart. The current session is unchanged.');
  expect(screen.getByText(/Persist for this agent/)).toBeInTheDocument();
  expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith('/synthetic', agent.id, { contextWindow: 'long_context' });
  expect(screen.getByText('Unknown (not confirmed)')).toBeInTheDocument();
});
it('never confirms a failed flush even when cache readback would match', async () => {
  window.clubhouse.agent.updateDurableConfig = vi.fn(async () => { config.contextWindow = 'long_context'; throw new Error('disk full'); });
  await open();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'long_context' } });
  await screen.findByText('Save failed or was not confirmed. Read the saved choice again before retrying.');
  expect(screen.queryByText('Saved for the next start or restart. The current session is unchanged.')).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('combobox')).toHaveValue(''));
});

it('uses the existing host Settings write path and host editability remotely', async () => {
  let value: string | null = null;
  vi.mocked(remoteRead).mockImplementation(async () => ({ agentId: 'a', projectId: 'p', sleeping: false, settings: { contextWindow: { value, editable: 'always', choices: [{ id: 'long_context', label: 'Long context' }] } } }));
  vi.mocked(remoteCommand).mockImplementation(async () => { value = 'long_context'; return {} as never; });
  const target = { ...agent, id: 'remote||host||a', projectId: 'remote||host||p' };
  render(<ChatContextControl agent={target} state={foldChatEvents(undefined, target.id, chatFixture('claude', 'conversation'))} />);
  fireEvent.click(screen.getByRole('button', { name: 'Context' }));
  await screen.findByRole('combobox');
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'long_context' } });
  await screen.findByText('Saved for the next start or restart. The current session is unchanged.');
  expect(remoteCommand).toHaveBeenCalledWith('host', { type: 'agent.update', agentId: 'a', contextWindow: 'long_context' });
});

it('keeps saved evidence when the current model catalog is unavailable and offers no guessed choice', async () => {
  catalog.unavailable = true;
  config.contextWindow = 'long_context';
  render(<ChatContextControl agent={agent} state={foldChatEvents(undefined, agent.id, chatFixture('claude', 'conversation'))} />);
  fireEvent.click(screen.getByRole('button', { name: 'Context' }));
  await screen.findByText('Catalog unavailable');
  expect(screen.getByText('Long context')).toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
});

it('shows an in-effect catalog tier as active rather than next start', async () => {
  config.contextWindow = 'long_context';
  const state = foldChatEvents(undefined, agent.id, chatFixture('claude', 'conversation'));
  state.model = 'm';
  state.contextRequest = { provider: 'copilot-cli', operation: 'resume', tier: 'long_context', configuredModel: 'm', model: 'm' };
  state.contextLimits = { effectiveTokens: 200000, compactAtTokens: null, reservedTokens: null };
  render(<ChatContextControl agent={agent} state={state} />);
  fireEvent.click(screen.getByRole('button', { name: 'Context' }));
  await screen.findByText('Active');
  expect(screen.queryByText('Waiting for next start or restart')).not.toBeInTheDocument();
});

it('names its dialog, places focus inside, and dismisses with Escape or an outside click', async () => {
  await open();
  const trigger = screen.getByRole('button', { name: 'Context' });
  const dialog = screen.getByRole('dialog', { name: 'Context settings' });
  expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
  expect(trigger).toHaveAttribute('aria-expanded', 'true');
  expect(trigger).toHaveAttribute('aria-controls', dialog.id);
  expect(dialog).toContainElement(document.activeElement as HTMLElement);
  const evidence = screen.getByText('Saved, requested and reported Context');
  expect(screen.getByText('Requested model')).not.toBeVisible();
  fireEvent.click(evidence);
  expect(screen.getByText('Requested model')).toBeVisible();
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(trigger).toHaveFocus();
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(trigger);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(trigger).toHaveFocus();
});
