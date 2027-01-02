import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ManagedTemplate } from '../../../shared/managed-agents-types';
import { useChatIdleSettingsStore } from '../../stores/chatIdleSettingsStore';
import {
  ManagedEffortField,
  ManagedHelperTemplateField,
  ManagedIdleSleepField,
  ManagedIsolateMcpsField,
} from './ManagedAgentSettingsFields';

const m = () => window.clubhouse.managed;

function makeConfig(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'ada',
    color: 'indigo',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeTemplate(id: string, overrides: Partial<ManagedTemplate> = {}): ManagedTemplate & { usedBy: number } {
  return {
    id,
    name: id,
    description: '',
    builtin: false,
    setup: { blocks: [], skills: [], mcps: [] },
    settings: {},
    usedBy: 0,
    ...overrides,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  useChatIdleSettingsStore.setState({ idleTimeoutMinutes: 30 } as never);
  window.clubhouse.settings.get = vi.fn(async () => ({ idleTimeoutMinutes: 30 })) as never;
});

afterEach(cleanup);

describe('ManagedEffortField', () => {
  it('stays disabled while config or effort levels load, then saves chosen effort and resets to null', async () => {
    let resolveConfig!: (v: DurableAgentConfig | null) => void;
    let resolveEfforts!: (v: { ok: true; value: Record<string, string[]> }) => void;
    const getConfig = vi.fn(() => new Promise<DurableAgentConfig | null>((r) => { resolveConfig = r; }));
    window.clubhouse.agent.getDurableConfig = getConfig as never;
    vi.spyOn(m(), 'modelEfforts').mockReturnValueOnce(new Promise((r) => { resolveEfforts = r; }));
    const apply = vi.spyOn(m(), 'applySettings').mockResolvedValue({ ok: true, value: undefined });

    render(
      <ManagedEffortField
        projectPath="/repo/app"
        agentId="agent-1"
        orchestrator="claude-code"
        model="claude-opus-4-6[1m]"
      />,
    );

    const select = screen.getByLabelText('Effort') as HTMLSelectElement;
    expect(select).toBeDisabled();
    expect(screen.getByTestId('agent-settings-effort')).toHaveTextContent('Reading the levels this model takes.');

    await act(async () => {
      resolveConfig(makeConfig({ effort: 'medium' }));
      resolveEfforts({ ok: true, value: { 'claude-opus-4-6': ['low', 'medium', 'high'] } });
    });

    await waitFor(() => expect(select).toBeEnabled());
    expect(select.value).toBe('medium');
    expect(screen.getByTestId('agent-settings-effort')).toHaveTextContent('How hard the model thinks.');

    // Saving a new level sends applySettings and reloads config
    getConfig.mockResolvedValue(makeConfig({ effort: 'high' }));
    fireEvent.change(select, { target: { value: 'high' } });
    await waitFor(() => expect(apply).toHaveBeenCalledWith('/repo/app', 'agent-1', { effort: 'high' }));
    await waitFor(() => expect(select.value).toBe('high'));

    // Resetting to CLI default sends { effort: null }
    getConfig.mockResolvedValue(makeConfig({ effort: undefined }));
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith('/repo/app', 'agent-1', { effort: null }));
    await waitFor(() => expect(select.value).toBe(''));
  });

  it('disables when the model has no effort levels and no saved effort, but stays enabled to clear a stale saved effort', async () => {
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => makeConfig({ effort: undefined })) as never;
    vi.spyOn(m(), 'modelEfforts').mockResolvedValue({ ok: true, value: {} });

    const { unmount } = render(
      <ManagedEffortField projectPath="/repo/app" agentId="agent-1" orchestrator="claude-code" model="default" />,
    );

    const row = screen.getByTestId('agent-settings-effort');
    await waitFor(() => expect(row).toHaveTextContent('This model has no effort levels to choose, so the CLI decides.'));
    expect(screen.getByLabelText('Effort')).toBeDisabled();
    unmount();

    // With a previously saved effort, the select stays enabled so the user can reset to CLI default
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => makeConfig({ effort: 'max' })) as never;
    render(
      <ManagedEffortField projectPath="/repo/app" agentId="agent-1" orchestrator="claude-code" model="default" />,
    );

    const select = screen.getByLabelText('Effort') as HTMLSelectElement;
    await waitFor(() => expect(select).toBeEnabled());
    expect(select.value).toBe('max');
  });

  it('shows save error inline and reverts to saved value when applySettings fails', async () => {
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => makeConfig({ effort: 'low' })) as never;
    vi.spyOn(m(), 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'] } });
    vi.spyOn(m(), 'applySettings').mockResolvedValue({ ok: false, code: 'not_permitted', message: 'Effort cannot be saved.' });

    render(
      <ManagedEffortField projectPath="/repo/app" agentId="agent-1" orchestrator="claude-code" model="default" />,
    );

    const select = screen.getByLabelText('Effort') as HTMLSelectElement;
    await waitFor(() => expect(select).toBeEnabled());
    fireEvent.change(select, { target: { value: 'high' } });

    await waitFor(() => expect(screen.getByTestId('agent-settings-effort')).toHaveTextContent('Effort cannot be saved.'));
    expect(select.value).toBe('low');
  });

  it('keeps the control disabled when initial config read fails', async () => {
    window.clubhouse.agent.getDurableConfig = vi.fn(async () => { throw new Error('disk offline'); }) as never;
    vi.spyOn(m(), 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'] } });

    render(
      <ManagedEffortField projectPath="/repo/app" agentId="agent-1" orchestrator="claude-code" model="default" />,
    );

    await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledTimes(1));
    expect(screen.getByLabelText('Effort')).toBeDisabled();
  });

  it('refreshes displayed value when managed().onChanged broadcasts an update', async () => {
    let onChangedCallback: (() => void) | null = null;
    vi.spyOn(m(), 'onChanged').mockImplementation((cb) => {
      onChangedCallback = cb;
      return () => { onChangedCallback = null; };
    });
    const getConfig = vi.fn()
      .mockResolvedValueOnce(makeConfig({ effort: 'low' }))
      .mockResolvedValueOnce(makeConfig({ effort: 'high' }));
    window.clubhouse.agent.getDurableConfig = getConfig as never;
    vi.spyOn(m(), 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'] } });

    render(
      <ManagedEffortField projectPath="/repo/app" agentId="agent-1" orchestrator="claude-code" model="default" />,
    );

    const select = screen.getByLabelText('Effort') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('low'));

    act(() => { onChangedCallback?.(); });
    await waitFor(() => expect(select.value).toBe('high'));
  });
});

describe('ManagedIsolateMcpsField', () => {
  it('defaults to isolated when isolateMcps is unset, toggles via applySettings, and shows errors', async () => {
    const getConfig = vi.fn().mockResolvedValue(makeConfig({ isolateMcps: undefined }));
    window.clubhouse.agent.getDurableConfig = getConfig as never;
    const apply = vi.spyOn(m(), 'applySettings')
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: false, code: 'failed', message: 'Save failed.' });

    render(<ManagedIsolateMcpsField projectPath="/repo/app" agentId="agent-1" />);

    const toggle = screen.getByRole('switch', { name: 'Isolate MCPs' });
    expect(toggle).toBeDisabled();

    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toHaveAttribute('aria-checked', 'true');

    getConfig.mockResolvedValue(makeConfig({ isolateMcps: false }));
    fireEvent.click(toggle);
    await waitFor(() => expect(apply).toHaveBeenCalledWith('/repo/app', 'agent-1', { isolateMcps: false }));
    await waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'false'));

    // Failed re-enable surfaces error inline
    fireEvent.click(toggle);
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith('/repo/app', 'agent-1', { isolateMcps: true }));
    await waitFor(() => expect(screen.getByTestId('isolate-mcps-field')).toHaveTextContent('Save failed.'));
    expect(toggle).toHaveAttribute('aria-checked', 'false');
  });
});

describe('ManagedIdleSleepField', () => {
  it('loads saved idle sleep, saves numeric/never values, sends null for inherit, and surfaces errors', async () => {
    const getConfig = vi.fn().mockResolvedValue(makeConfig({ idleSleep: undefined }));
    window.clubhouse.agent.getDurableConfig = getConfig as never;
    const apply = vi.spyOn(m(), 'applySettings')
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: false, code: 'invalid', message: 'Invalid timeout.' });

    render(<ManagedIdleSleepField projectPath="/repo/app" agentId="agent-1" />);

    const select = screen.getByLabelText('Auto-sleep') as HTMLSelectElement;
    expect(select).toBeDisabled();
    expect(screen.getByTestId('agent-settings-idle-sleep')).toHaveTextContent('How long it waits idle before it sleeps.');

    await waitFor(() => expect(select).toBeEnabled());
    expect(select.value).toBe('inherit');

    // Numeric selection
    getConfig.mockResolvedValue(makeConfig({ idleSleep: 15 }));
    fireEvent.change(select, { target: { value: '15' } });
    await waitFor(() => expect(apply).toHaveBeenCalledWith('/repo/app', 'agent-1', { idleSleep: 15 }));
    await waitFor(() => expect(select.value).toBe('15'));

    // Never selection
    getConfig.mockResolvedValue(makeConfig({ idleSleep: 'never' }));
    fireEvent.change(select, { target: { value: 'never' } });
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith('/repo/app', 'agent-1', { idleSleep: 'never' }));
    await waitFor(() => expect(select.value).toBe('never'));

    // Inherit sends null
    getConfig.mockResolvedValue(makeConfig({ idleSleep: undefined }));
    fireEvent.change(select, { target: { value: 'inherit' } });
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith('/repo/app', 'agent-1', { idleSleep: null }));
    await waitFor(() => expect(select.value).toBe('inherit'));

    // Error state
    fireEvent.change(select, { target: { value: '60' } });
    await waitFor(() => expect(screen.getByTestId('agent-settings-idle-sleep')).toHaveTextContent('Invalid timeout.'));
  });
});

describe('ManagedHelperTemplateField', () => {
  it('lists active templates, names the app default, saves selection/reset, and surfaces errors', async () => {
    const getConfig = vi.fn().mockResolvedValue(makeConfig({ helperTemplateId: undefined }));
    window.clubhouse.agent.getDurableConfig = getConfig as never;
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({
      ok: true,
      value: [
        makeTemplate('builtin-template-helper', { name: 'Helper', builtin: true }),
        makeTemplate('tpl-reviewer', { name: 'Code reviewer' }),
        makeTemplate('tpl-retired', { name: 'Retired Lead', builtin: true, retired: true }),
      ],
    });
    vi.spyOn(m(), 'getDefaultHelperTemplate').mockResolvedValue({ ok: true, value: 'builtin-template-helper' });
    const apply = vi.spyOn(m(), 'applySettings')
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: true, value: undefined })
      .mockResolvedValueOnce({ ok: false, code: 'not_found', message: 'Template missing.' });

    render(<ManagedHelperTemplateField projectPath="/repo/app" agentId="agent-1" />);

    const select = screen.getByLabelText('Helper template') as HTMLSelectElement;
    expect(select).toBeDisabled();

    await waitFor(() => expect(select).toBeEnabled());
    expect(screen.getByRole('option', { name: 'App default (Helper)' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Code reviewer' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Retired Lead' })).not.toBeInTheDocument();
    expect(select.value).toBe('');

    // Pick a template
    getConfig.mockResolvedValue(makeConfig({ helperTemplateId: 'tpl-reviewer' }));
    fireEvent.change(select, { target: { value: 'tpl-reviewer' } });
    await waitFor(() => expect(apply).toHaveBeenCalledWith('/repo/app', 'agent-1', { helperTemplateId: 'tpl-reviewer' }));
    await waitFor(() => expect(select.value).toBe('tpl-reviewer'));

    // Reset to App default sends null
    getConfig.mockResolvedValue(makeConfig({ helperTemplateId: undefined }));
    fireEvent.change(select, { target: { value: '' } });
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith('/repo/app', 'agent-1', { helperTemplateId: null }));
    await waitFor(() => expect(select.value).toBe(''));

    // Failure surfaces inline error
    fireEvent.change(select, { target: { value: 'tpl-reviewer' } });
    await waitFor(() => expect(screen.getByTestId('agent-settings-helper-template')).toHaveTextContent('Template missing.'));
  });
});
