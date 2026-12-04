/** The General page and Runtime fields render from their props alone: no stores or bridge to fake (#4352). */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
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
  changeExecutionPolicy: vi.fn(), persona: '', modelStatus: undefined, contextWindowStatus: undefined, viewStatus: undefined,
  accessStatus: undefined, executionPolicyStatus: undefined, ...over,
});

describe('GeneralPage', () => {
  it('passes identity choices on', () => {
    const model = identity();
    render(<GeneralPage agent={agent} identity={model} disabled={false} sharedFilesNote={false} />);
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'calm-owl' } });
    expect(model.editName).toHaveBeenCalledWith('calm-owl');
    fireEvent.blur(screen.getByLabelText('Name'));
    expect(model.confirmName).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('radio', { name: 'Emerald' }));
    expect(model.chooseColor).toHaveBeenCalledWith('emerald');
    fireEvent.click(screen.getByRole('button', { name: 'Choose image…' }));
    expect(model.pickImage).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Emoji…' }));
    expect(model.toggleEmojiPicker).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('removes an emoji, and shows a failed save under its row', () => {
    const model = identity({ colorStatus: { pending: false, failed: true, text: 'Not saved.' } });
    render(<GeneralPage agent={{ ...agent, emoji: '🦉' }} identity={model} disabled={false} sharedFilesNote={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(model.removeEmoji).toHaveBeenCalledOnce();
    expect(model.removeImage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved.');
  });

  it('locks identity while disabled and places what it is given', () => {
    render(<GeneralPage agent={agent} identity={identity()} disabled sharedFilesNote runtime={<p>Runtime here</p>} managedSection={<p>Setup here</p>} />);
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Choose image…' })).toBeDisabled();
    expect(screen.getByText('Runtime here')).toBeInTheDocument();
    expect(screen.getByText('Setup here')).toBeInTheDocument();
    expect(screen.getByText(/Skills and MCP settings live in the agent worktree/)).toBeInTheDocument();
  });
});

describe('RuntimeFields', () => {
  const fields = (model: RuntimeSettings, over: Partial<Parameters<typeof RuntimeFields>[0]> = {}) => render(
    <RuntimeFields runtime={model} cli={cli()} isRunning={false} managed={false} remote={false} {...over} />,
  );

  it('names a single CLI, and asks to change between several', () => {
    const model = runtime();
    const { unmount } = fields(model);
    expect(screen.getByText('Claude Code')).toBeInTheDocument();
    expect(screen.queryByLabelText('Runs on')).toBeNull();
    unmount();
    fields(model, { cli: cli({ options: [claude, codex], availability: { 'codex-cli': { available: false } } }) });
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

  it('saves a custom model on Enter', () => {
    const model = runtime({ modelChoice: 'custom', customModel: 'my-model' });
    fields(model);
    fireEvent.keyDown(screen.getByLabelText('Custom model'), { key: 'Enter' });
    expect(model.saveCustomModel).toHaveBeenCalledOnce();
  });

  it('shows the saved context and the running session while locked', () => {
    fields(runtime({ locked: true, contextWindow: '200000' }), { isRunning: true, session: { level: 'auto' } });
    expect(screen.getByTestId('agent-settings-context-saved')).toHaveTextContent('on the next start');
    expect(screen.getByLabelText('Model')).toBeDisabled();
    expect(screen.getByText(/^Current session:/)).toBeInTheDocument();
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
