/** The General page and Runtime fields render from their props alone: no stores or bridge to fake (#4352). */
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { claudeContextWindowOptions } from '../../../../shared/context-window';
import type { Agent } from '../../../../shared/types';
import { GeneralPage } from './GeneralPage';
import { RuntimeFields } from './RuntimeFields';
import type { AgentCli } from './useAgentCli';
import type { AgentIdentitySettings } from './useAgentIdentity';
import type { RuntimeSettings } from './useRuntimeSettings';

const agent: Agent = {
  id: 'agent-1', projectId: 'proj-1', name: 'bold-falcon', kind: 'durable', status: 'sleeping', color: 'indigo',
};

const identity = (over: Partial<AgentIdentitySettings> = {}): AgentIdentitySettings => ({
  name: 'bold-falcon', editName: vi.fn(), confirmName: vi.fn(), nameKeyDown: vi.fn(), chooseColor: vi.fn(),
  iconDataUrl: undefined as never, pickImage: vi.fn(), removeImage: vi.fn(), emojiPickerOpen: false, toggleEmojiPicker: vi.fn(),
  closeEmojiPicker: vi.fn(), chooseEmoji: vi.fn(), removeEmoji: vi.fn(), cropImageDataUrl: null, confirmCrop: vi.fn(),
  cancelCrop: vi.fn(), nameStatus: undefined, colorStatus: undefined, iconStatus: undefined, ...over,
});

const claude = { id: 'claude-code', displayName: 'Claude Code', shortName: 'CC' } as NonNullable<AgentCli['info']>;
const codex = { id: 'codex-cli', displayName: 'Codex', shortName: 'CX' } as NonNullable<AgentCli['info']>;
const cli = (over: Partial<AgentCli> = {}): AgentCli => ({
  id: 'claude-code', info: claude, name: 'Claude Code', permissionsSupported: true, options: [claude], availability: {},
  models: [{ id: 'default', label: 'Default' }, { id: 'sonnet', label: 'Sonnet' }], modelsLoading: false, ...over,
});

const runtime = (over: Partial<RuntimeSettings> = {}): RuntimeSettings => ({
  requestCliChange: vi.fn(), cliChangeDialog: null, locked: false, savedModel: 'default', modelChoice: 'default', customModel: '',
  chooseModel: vi.fn(), editCustomModel: vi.fn(), saveCustomModel: vi.fn(), contextOptions: null, contextWindow: undefined,
  contextWindowNotice: undefined, chooseContextWindow: vi.fn(), viewOffered: false, view: '', viewReady: true, viewLoadFailed: false,
  reloadView: vi.fn(), chooseView: vi.fn(), access: 'ask', accessRuntime: undefined, chooseAccess: vi.fn(), executionPolicy: {},
  changeExecutionPolicy: vi.fn(), autoRouting: null, lastAutoSwitch: null, autoRoutingRead: 'ok', reloadAutoRouting: vi.fn(), saveAutoRouting: vi.fn(), persona: '', modelStatus: undefined, contextWindowStatus: undefined, viewStatus: undefined,
  accessStatus: undefined, executionPolicyStatus: undefined, ...over,
});

describe('GeneralPage', () => {
  it('passes identity choices on', () => {
    const model = identity();
    render(<GeneralPage agent={agent} identity={model} disabled={false} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'calm-owl' } });
    expect(model.editName).toHaveBeenCalledWith('calm-owl');
    fireEvent.blur(screen.getByLabelText('Name'));
    expect(model.confirmName).toHaveBeenCalledOnce();
    fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' });
    expect(model.nameKeyDown).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('radio', { name: 'Emerald' }));
    expect(model.chooseColor).toHaveBeenCalledWith('emerald');
    fireEvent.click(screen.getByRole('button', { name: 'Choose image…' }));
    expect(model.pickImage).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Emoji…' }));
    expect(model.toggleEmojiPicker).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('enters Color at the first swatch for a missing color and follows the saved choice', async () => {
    const user = userEvent.setup();
    const model = identity();
    const { rerender } = render(<GeneralPage agent={{ ...agent, color: 'retired' }} identity={model} disabled={false} />);
    const radios = screen.getAllByRole('radio');
    const teal = screen.getByRole('radio', { name: 'Teal' });
    expect(radios.filter((r) => r.tabIndex === 0)).toEqual([radios[0]]);
    expect(radios[0]).not.toBeChecked();
    screen.getByLabelText('Name').focus();
    await user.tab();
    expect(radios[0]).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(teal).toHaveFocus();
    expect(model.chooseColor).toHaveBeenCalledExactlyOnceWith('teal');
    rerender(<GeneralPage agent={{ ...agent, color: 'teal' }} identity={model} disabled={false} />);
    expect(teal).toBeChecked();
    expect(radios.filter((r) => r.tabIndex === 0)).toEqual([teal]);
    await user.tab();
    expect(screen.getByRole('button', { name: 'Choose image…' })).toHaveFocus();
  });

  it('removes an emoji, and shows a failed save under its row', () => {
    const model = identity({ colorStatus: { pending: false, failed: true, text: 'Not saved.' } });
    render(<GeneralPage agent={{ ...agent, emoji: '🦉' }} identity={model} disabled={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(model.removeEmoji).toHaveBeenCalledOnce();
    expect(model.removeImage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved.');
  });

  it('locks identity while disabled and places what it is given', () => {
    const model = identity();
    render(<GeneralPage agent={agent} identity={model} disabled runtime={<p>Runtime here</p>} managedSection={<p>Setup here</p>} />);
    expect(screen.getByLabelText('Name')).toBeDisabled();
    const selected = screen.getByRole('radio', { checked: true });
    expect(selected).toBeDisabled();
    fireEvent.keyDown(selected, { key: 'ArrowRight' });
    expect(model.chooseColor).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Choose image…' })).toBeDisabled();
    expect(screen.getByText('Runtime here')).toBeInTheDocument();
    expect(screen.getByText('Setup here')).toBeInTheDocument();
  });
});

describe('RuntimeFields', () => {
  const fields = (model: RuntimeSettings, over: Partial<Parameters<typeof RuntimeFields>[0]> = {}) => render(
    <RuntimeFields runtime={model} cli={cli()} isRunning={false} managed={false} {...over} />,
  );

  it('names a single CLI, and asks to change between several', () => {
    const model = runtime();
    const { unmount } = fields(model);
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    expect(screen.queryByLabelText('Runs on')).toBeNull();
    unmount();
    fields(model, { cli: cli({ options: [claude, codex], availability: { 'codex-cli': { available: false } } }) });
    // The picker is "Runs on" (#2233).
    expect(screen.getByLabelText('Runs on')).toHaveValue('claude-code');
    expect(screen.queryByLabelText('Orchestrator')).toBeNull();
    expect(screen.getByRole('option', { name: 'Codex (unavailable)' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'claude-code' } });
    expect(model.requestCliChange).toHaveBeenCalledWith('claude-code');
  });

  it('passes model and Access choices on', () => {
    const model = runtime();
    fields(model);
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'sonnet' } });
    expect(model.chooseModel).toHaveBeenCalledWith('sonnet');
    fireEvent.change(screen.getByLabelText('Access'), { target: { value: 'auto' } });
    expect(model.chooseAccess).toHaveBeenCalledWith('auto');
    expect(screen.queryByLabelText('Custom model')).toBeNull();
    expect(screen.queryByLabelText('View')).toBeNull();
  });

  it('offers Custom, with a text input that saves on Enter and on blur', () => {
    const { unmount } = fields(runtime());
    expect(screen.getByRole('option', { name: 'Custom...' })).toHaveValue('custom');
    unmount();
    const model = runtime({ modelChoice: 'custom', customModel: 'my-model' });
    fields(model);
    expect(screen.getByPlaceholderText('e.g. claude-opus-4-6')).toBe(screen.getByLabelText('Custom model'));
    fireEvent.keyDown(screen.getByLabelText('Custom model'), { key: 'Enter' });
    expect(model.saveCustomModel).toHaveBeenCalledOnce();
    fireEvent.blur(screen.getByLabelText('Custom model'));
    expect(model.saveCustomModel).toHaveBeenCalledTimes(2);
  });

  const accessOptions = () => [...(screen.getByLabelText('Access') as HTMLSelectElement).options];

  it('offers every Access level by name, not a Free Agent Mode switch', () => {
    fields(runtime());
    expect(screen.getByLabelText('Access')).toHaveValue('ask');
    expect(accessOptions().map((o) => o.textContent)).toEqual(['Plan', 'Ask first', 'Auto-accept edits', 'Auto', 'Full access']);
    expect(screen.queryByRole('switch', { name: /free agent/i })).toBeNull();
    expect(screen.queryByText(/free agent/i)).toBeNull();
  });

  it('offers only the levels a terminal Copilot agent can start at', () => {
    fields(runtime({ accessRuntime: 'terminal' }), { cli: cli({ id: 'copilot-cli' }) });
    expect(accessOptions().map((o) => o.value)).toEqual(['ask', 'full_access']);
  });

  it('holds a row while it saves, and says how the save went', () => {
    const pending = { pending: true, failed: false, text: 'Saving…' };
    const { unmount } = fields(runtime({
      accessStatus: pending, contextWindowStatus: pending, contextOptions: claudeContextWindowOptions('opus'), viewOffered: true, viewStatus: pending,
    }));
    expect(screen.getByLabelText('Access')).toBeDisabled();
    expect(screen.getByRole('combobox', { name: 'Working context' })).toBeDisabled();
    expect(screen.getByLabelText('View')).toBeDisabled();
    expect(screen.getByTestId('agent-settings-access')).toHaveTextContent('Saving…');
    unmount();
    fields(runtime({ viewOffered: true, viewStatus: { pending: false, failed: true, text: 'Not saved.' } }));
    expect(screen.getByLabelText('View')).toBeEnabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved.');
  });

  it('shows the saved context and the running session while locked', () => {
    fields(runtime({ locked: true, contextWindow: '200000' }), { isRunning: true, session: { level: 'auto' } });
    expect(screen.getByTestId('agent-settings-context-saved')).toHaveTextContent('on the next start');
    expect(screen.getByLabelText('Model')).toBeDisabled();
    expect(screen.getByText(/^Current session:/)).toBeInTheDocument();
  });

  it('says the CLI decides the context while locked with no choice saved, rather than Loading', () => {
    const { unmount } = fields(runtime({ locked: true, contextWindow: '500000' }), { isRunning: true });
    expect(screen.getByTestId('agent-settings-context-saved').textContent).toBe('500K on the next start');
    unmount();
    fields(runtime({ locked: true }), { isRunning: true });
    expect(screen.getByTestId('agent-settings-context-saved').textContent).toBe('CLI default');
  });

  it('offers CLI default, Chat and Terminal views, locked with a tooltip while the agent runs', () => {
    const model = runtime({ viewOffered: true });
    const { unmount } = fields(model);
    const view = screen.getByLabelText('View') as HTMLSelectElement;
    expect(view).toHaveValue('');
    expect([...view.options].map((o) => o.textContent)).toEqual(['CLI default', 'Chat', 'Terminal']);
    fireEvent.change(view, { target: { value: 'chat' } });
    expect(model.chooseView).toHaveBeenCalledWith('chat');
    unmount();
    fields(runtime({ viewOffered: true }), { isRunning: true });
    expect(screen.getByLabelText('View')).toBeDisabled();
    expect(screen.getByLabelText('View')).toHaveAttribute('title', 'Put the agent to sleep to change this');
  });

  it('offers the view only once it has been read, with a retry after a failed read', () => {
    const model = runtime({ viewOffered: true, viewReady: false, viewLoadFailed: true });
    fields(model, { handshakeRetry: <p>Try Chat again</p> });
    expect(screen.getByLabelText('View')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading view' }));
    expect(model.reloadView).toHaveBeenCalledOnce();
    expect(screen.getByText('Try Chat again')).toBeInTheDocument();
  });
});
