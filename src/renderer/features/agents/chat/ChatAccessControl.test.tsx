import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, DurableAgentConfig } from '../../../../shared/types';
import { useProjectStore } from '../../../stores/projectStore';
import { useAgentStore } from '../../../stores/agentStore';
import { foldChatEvents } from '../../../stores/chatStore';
import { chatFixture, FIXTURE_AGENT_ID } from './fixtures';
import { ChatAccessControl } from './ChatAccessControl';
import type { ChatActions } from './useChatSession';
import { remoteCommand, remoteRead } from '../../../services/remote-commands';

vi.mock('../../../services/remote-commands', () => ({ remoteRead: vi.fn(), remoteCommand: vi.fn() }));
const agent: Agent = { id: FIXTURE_AGENT_ID, projectId: 'p', kind: 'durable', name: 'Test agent', color: 'blue', status: 'running', orchestrator: 'claude-code' };
const session = () => foldChatEvents(undefined, agent.id, chatFixture('claude', 'conversation'));
let config: DurableAgentConfig;
let changed: () => void;
const deferred = () => { let resolve!: () => void; let reject!: (error: Error) => void; const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function setup(overrides: Partial<Agent> = {}, live = vi.fn(async () => true)) {
  const target = { ...agent, ...overrides };
  const actions = { setLevel: live } as unknown as ChatActions;
  let state = session();
  const ui = render(<ChatAccessControl agent={target} state={state} actions={actions} />);
  return { ...ui, live, actions, target, state, report: (patch: Partial<typeof state>) => { state = { ...state, ...patch }; ui.rerender(<ChatAccessControl agent={target} state={state} actions={actions} />); } };
}
async function open() { await waitFor(() => expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Saved default: Ask first')); fireEvent.click(screen.getByTestId('chat-level-pill')); }
function choose(name: string) { fireEvent.click(screen.getByRole('menuitemradio', { name })); }

beforeEach(() => {
  vi.clearAllMocks();
  config = { id: agent.id, name: agent.name, color: 'blue', createdAt: '2026-12-02', access: 'ask', orchestrator: 'claude-code' };
  useProjectStore.setState({ projects: [{ id: 'p', name: 'Project', path: '/synthetic/project' }] });
  useAgentStore.setState({ agents: { [agent.id]: agent } });
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ ...config }));
  window.clubhouse.agent.updateDurableConfig = vi.fn(async (_path, _id, patch) => { config = { ...config, ...patch } as DurableAgentConfig; });
  window.clubhouse.managed.onChanged = vi.fn(fn => { changed = fn; return () => {}; });
});

describe('explicit chat Access scope', () => {
  it('defaults to explicit persistence and saves through the canonical writer while applying to the original session', async () => {
    const ui = setup(); await open();
    expect(screen.getByRole('combobox', { name: 'Access scope' })).toHaveValue('persist');
    choose('Full access');
    await screen.findByText('Default saved.');
    expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledWith('/synthetic/project', agent.id, { access: 'full_access' });
    expect(ui.live).toHaveBeenCalledWith('full_access', ui.state.sessionId);
    expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Current session: Ask first. Saved default: Full access');
    expect(screen.getByRole('status')).toHaveTextContent('waiting for its reported Access');
    ui.report({ level: 'full_access' });
    expect(screen.getByRole('status')).toHaveTextContent('Session reports the requested Access');
    ui.unmount(); setup();
    await waitFor(() => expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Saved default: Full access'));
  });
  it('labels a temporary change and never writes the default', async () => {
    const ui = setup(); await open();
    fireEvent.change(screen.getByRole('combobox', { name: 'Access scope' }), { target: { value: 'session' } });
    expect(screen.getByText('Just this session. The next start returns to Ask first.')).toBeInTheDocument();
    choose('Auto'); await waitFor(() => expect(ui.live).toHaveBeenCalled());
    expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
    expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Just this session');
  });
  it('keeps a failed durable save separate from live success and retries just the missing part', async () => {
    const ui = setup(); await open();
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockRejectedValueOnce(new Error('synthetic refusal'));
    choose('Auto');
    await screen.findByText(/Default save failed or was not confirmed/);
    ui.report({ level: 'auto' });
    expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Current session: Auto. Saved default: Ask first');
    choose('Auto'); await screen.findByText('Default saved.');
    expect(ui.live).toHaveBeenCalledTimes(1);
    expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(2);
  });
  it('does not call a rejected persisted flush saved even if ordinary cached readback would match (#4259 B1)', async () => {
    const ui = setup(); await open();
    const readsBefore = vi.mocked(window.clubhouse.agent.getDurableConfig).mock.calls.length;
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockImplementationOnce(async () => {
      config.access = 'auto'; // A normal cache read would now falsely match the request.
      throw new Error('synthetic disk full from flushAgentConfig');
    });
    choose('Auto'); await screen.findByText(/Default save failed or was not confirmed/);
    ui.report({ level: 'auto' });
    expect(screen.queryByText('Default saved.')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Current session: Auto. Saved default: Ask first');
    expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledTimes(readsBefore);
  });

  it('keeps a successful durable save after live refusal and retries only the session', async () => {
    const live = vi.fn(async () => false); const ui = setup({}, live); await open(); choose('Auto');
    await screen.findByText('Default saved.');
    expect(screen.getByRole('status')).toHaveTextContent('Session change refused or failed');
    live.mockResolvedValueOnce(true); fireEvent.click(screen.getByRole('button', { name: 'Apply to this session' }));
    await waitFor(() => expect(live).toHaveBeenCalledTimes(2));
    expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(1);
    ui.report({ level: 'auto' });
    expect(screen.getByRole('status')).toHaveTextContent('Session reports the requested Access');
  });
  it('keeps both operations pending and disables duplicate writes', async () => {
    const pending = deferred(); setup({}, vi.fn(() => pending.promise.then(() => true))); await open();
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockImplementationOnce(() => pending.promise);
    choose('Auto'); expect(screen.getByRole('status')).toHaveTextContent('Saving');
    expect(screen.getByRole('menuitemradio', { name: 'Auto' })).toBeDisabled();
    await act(async () => { pending.reject(new Error('synthetic')); });
    expect(await screen.findByText(/Default save failed or was not confirmed/)).toBeInTheDocument();
  });
  it('refuses to claim persistence if readback disagrees or fails', async () => {
    setup(); await open();
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockResolvedValueOnce(undefined);
    choose('Auto'); await screen.findByText(/Default save failed or was not confirmed/);
    expect(screen.queryByText('Default saved.')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Saved default: Ask first');
  });
  it('requires an explicit temporary choice when saved Access cannot be read', async () => {
    vi.mocked(window.clubhouse.agent.getDurableConfig).mockRejectedValue(new Error('synthetic read failure'));
    const ui = setup(); fireEvent.click(screen.getByTestId('chat-level-pill'));
    await screen.findByText('Saved default unavailable. Persistence is not confirmed.');
    expect(screen.getByRole('menuitemradio', { name: 'Auto' })).toBeDisabled();
    expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Saved default: Unknown');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'session' } }); choose('Auto');
    await waitFor(() => expect(ui.live).toHaveBeenCalled());
    expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
  });
  it('refreshes confirmed defaults changed from another Settings/Details/phone view', async () => {
    setup(); await open(); config.access = 'plan';
    act(() => changed());
    await waitFor(() => expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Saved default: Plan'));
    expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
  });
  it('ignores an older external refresh that finishes after a successful save', async () => {
    setup(); await open();
    let finish!: (value: DurableAgentConfig) => void;
    const before = { ...config };
    vi.mocked(window.clubhouse.agent.getDurableConfig).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    act(() => changed()); choose('Auto');
    await screen.findByText('Default saved.');
    await act(async () => finish(before));
    expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Saved default: Auto');
  });

  it('saves unsupported live changes for next start without claiming live application', async () => {
    const ui = setup(); ui.report({ capabilities: { ...ui.state.capabilities!, liveLevels: ['ask'] } }); await open(); choose('Auto');
    await screen.findByText('Default saved.');
    expect(ui.live).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Restart to use the saved default');
  });
  it('shows provider lowering of a preserved default honestly', async () => {
    config.access = 'auto'; config.orchestrator = 'copilot-cli';
    setup({ orchestrator: 'copilot-cli' });
    await waitFor(() => expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Saved default: Auto'));
    fireEvent.click(screen.getByTestId('chat-level-pill'));
    expect(screen.getByText('In Chat with this CLI, the saved Auto level starts at Auto-accept edits.')).toBeInTheDocument();
  });
  it('retires pending feedback on a new or resumed session without applying to that session', async () => {
    const pending = deferred(); const ui = setup({}, vi.fn(() => pending.promise.then(() => true))); await open(); choose('Auto');
    ui.report({ sessionId: 'replacement-session', level: 'ask' });
    await act(async () => pending.resolve());
    expect(ui.live).toHaveBeenCalledTimes(1);
    expect(ui.live).toHaveBeenCalledWith('auto', ui.state.sessionId);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
  it('offers remote persistence through the exact host Settings command and readback', async () => {
    const host = { agentId: 'a', projectId: 'p', sleeping: false, settings: { access: { value: 'ask', editable: 'sleeping', startsAt: 'ask', choices: [{ id: 'ask' }, { id: 'auto' }] } } };
    vi.mocked(remoteRead).mockImplementation(async () => structuredClone(host));
    vi.mocked(remoteCommand).mockImplementation(async () => { host.settings.access.value = 'auto'; return {}; });
    const ui = setup({ id: 'remote||host||a', projectId: 'remote||host||p' }); await open();
    expect(screen.getByRole('combobox')).toHaveValue('persist');
    choose('Auto'); await screen.findByText('Default saved.');
    expect(remoteCommand).toHaveBeenCalledWith('host', { type: 'agent.update', agentId: 'a', access: 'auto' });
    expect(remoteRead).toHaveBeenCalledTimes(2);
    expect(ui.live).toHaveBeenCalledWith('auto', ui.state.sessionId);
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
  });
  it('keeps host persistence refusal separate from a remote live change', async () => {
    vi.mocked(remoteRead).mockResolvedValue({ agentId: 'a', projectId: 'p', sleeping: false, settings: { access: { value: 'ask', editable: 'sleeping', startsAt: 'ask', choices: [{ id: 'auto' }] } } });
    vi.mocked(remoteCommand).mockRejectedValue(new Error('host refuses while running'));
    const ui = setup({ id: 'remote||host||a', projectId: 'remote||host||p' }); await open(); choose('Auto');
    await screen.findByText(/Default save failed or was not confirmed/);
    expect(ui.live).toHaveBeenCalled();
    expect(screen.getByTestId('chat-access-control')).toHaveTextContent('Saved default: Ask first');
    expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
  });
  it('supports an explicitly temporary remote choice without a host settings write', async () => {
    vi.mocked(remoteRead).mockResolvedValue({ agentId: 'a', projectId: 'p', settings: { access: { value: 'ask', startsAt: 'ask', choices: [{ id: 'auto' }] } } });
    const ui = setup({ id: 'remote||host||a', projectId: 'remote||host||p' }); await open();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'session' } }); choose('Auto');
    await waitFor(() => expect(ui.live).toHaveBeenCalled());
    expect(remoteCommand).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.updateDurableConfig).not.toHaveBeenCalled();
  });
});

it('keeps scope detail and save feedback out of the composer toolbar flow', async () => {
  setup(); await open();
  const control = screen.getByTestId('chat-access-control');
  const pill = screen.getByTestId('chat-level-pill');
  expect(pill).toHaveClass('h-[26px]', 'whitespace-nowrap');
  expect(pill).toHaveTextContent(/^Ask first$/);
  const summary = Array.from(control.children).find(child => child.textContent?.startsWith('Persist for this agent. Current session:'));
  expect(summary).toHaveClass('sr-only');
  choose('Full access');
  await screen.findByText('Default saved.');
  expect(screen.getByRole('dialog', { name: 'Access scope' })).toContainElement(screen.getByRole('status'));
  expect(screen.getByRole('dialog', { name: 'Access scope' })).toHaveClass('fixed');
});
