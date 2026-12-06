import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ManagedTemplate } from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import { parseRendererBatch, type RendererBatch, type RendererItem } from '../../../shared/telemetry/renderer-protocol';
import {
  _resetRendererTelemetryForTests,
  _setStateForTests,
  flushTelemetry,
  initRendererTelemetry,
} from '../../telemetry/facade';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useProjectStore } from '../../stores/projectStore';
import { HelpersSettingsView } from './HelpersSettingsView';

const ALPHA = path.join('/work', 'alpha');
const BETA = path.join('/work', 'beta');

function createTelemetryBridge(initialState = { enabled: true, level: 'standard' as const }) {
  return {
    emit: vi.fn<(batch: RendererBatch) => void>(),
    rendererReady: vi.fn(),
    getState: vi.fn(() => Promise.resolve(initialState)),
    onStateChanged: vi.fn(() => () => {}),
  };
}

function flushEmitted(bridge: ReturnType<typeof createTelemetryBridge>): RendererItem[] {
  flushTelemetry();
  return bridge.emit.mock.calls.flatMap(([batch]) => parseRendererBatch(batch));
}

function expectActionFailed(
  items: RendererItem[],
  action: string,
  secretCanary: string,
  errorType: string = 'Error',
): void {
  expect(items.map((item) => item.t)).toEqual(['event', 'exception']);
  const [eventItem, exceptionItem] = items;
  expect(eventItem).toMatchObject({
    t: 'event',
    name: 'clubhouse.ui.action_failed',
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: action },
      { key: 'error.type', kind: 'enum', value: 'unknown' },
    ]),
  });
  expect(exceptionItem).toMatchObject({
    t: 'exception',
    handled: true,
    errorType,
    attrs: expect.arrayContaining([
      { key: 'clubhouse.ui.action', kind: 'enum', value: action },
    ]),
  });
  expect(JSON.stringify(items)).not.toContain(secretCanary);
}

function makeTemplate(id: string, name: string, builtin: boolean): ManagedTemplate & { usedBy: number } {
  return {
    id,
    name,
    description: '',
    builtin,
    setup: { blocks: [], skills: [], mcps: [] },
    settings: {},
    usedBy: 0,
  };
}

function makeAgentRow(id: string, name: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id,
    name,
    color: 'teal',
    createdAt: '2026-10-18T09:00:00Z',
    ...extra,
  };
}

async function renderSettled() {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<HelpersSettingsView />);
  });
  return view;
}

describe('HelpersSettingsView user action telemetry (#4729)', () => {
  let telemetryBridge: ReturnType<typeof createTelemetryBridge>;
  let byProject: Record<string, DurableAgentConfig[]>;

  beforeEach(async () => {
    _resetRendererTelemetryForTests();
    telemetryBridge = createTelemetryBridge();
    initRendererTelemetry(telemetryBridge);
    await Promise.resolve();
    await Promise.resolve();
    _setStateForTests({ enabled: true, level: 'standard' });

    byProject = {
      [ALPHA]: [
        makeAgentRow('d2', 'impl-old', { parentAgentId: 'gone', disposedAt: '2026-10-17T10:00:00Z' }),
      ],
      [BETA]: [
        makeAgentRow('d3', 'qa-old', { disposedAt: '2026-10-16T10:00:00Z' }),
      ],
    };

    useAnnexClientStore.setState({ satellites: [] });
    useProjectStore.setState({
      projects: [
        { id: 'pa', name: 'alpha', path: ALPHA },
        { id: 'pb', name: 'beta', path: BETA },
      ],
    } as never);

    window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => ({ globalHelperCap: 20 }));
    window.clubhouse.app.saveOrchestrationSettings = vi.fn(async () => {});
    window.clubhouse.agent.listDurable = vi.fn(async (p: string) => byProject[p] ?? []) as never;
    window.clubhouse.agent.removeDisposed = vi.fn(async () => ({ ok: true, message: 'Removed' }));
    window.clubhouse.agent.removeDisposedMany = vi.fn(async () => ({ removed: 0, failed: [] }));
    window.clubhouse.managed.listTemplates = vi.fn(async () => ({
      ok: true as const,
      value: [
        makeTemplate('builtin-template-helper', 'Default Helper', true),
        makeTemplate('custom-helper', 'Custom Helper', false),
      ],
    }));
    window.clubhouse.managed.getDefaultHelperTemplate = vi.fn(async () => ({
      ok: true as const,
      value: 'builtin-template-helper',
    }));
    window.clubhouse.managed.setDefaultHelperTemplate = vi.fn(async () => ({
      ok: true as const,
      value: undefined,
    }));
    window.clubhouse.managed.getHelperTemplateChoice = vi.fn(async () => ({
      ok: true as const,
      value: false,
    }));
    window.clubhouse.managed.setHelperTemplateChoice = vi.fn(async () => ({
      ok: true as const,
      value: undefined,
    }));
  });

  afterEach(() => {
    cleanup();
    useProjectStore.setState({ projects: [] });
    useAnnexClientStore.setState({ satellites: [] });
    _resetRendererTelemetryForTests();
  });

  it('reports helpers_template_choice_save on failure, rolls back toggle, and respects consent and errors-only filtering', async () => {
    window.clubhouse.managed.setHelperTemplateChoice = vi.fn(async () => ({
      ok: false as const,
      code: 'failed' as const,
      message: 'Choice write failed: secret-choice-canary',
    }));

    await renderSettled();
    const toggle = screen.getByTestId('helpers-template-choice');
    await waitFor(() => expect(toggle).not.toBeDisabled());
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    await act(async () => { fireEvent.click(toggle); });
    await waitFor(() => {
      expect(screen.getByTestId('helpers-template-choice-error')).toHaveTextContent('Choice write failed: secret-choice-canary');
    });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expectActionFailed(
      flushEmitted(telemetryBridge),
      'helpers_template_choice_save',
      'secret-choice-canary',
      'ManagedUiError',
    );
    telemetryBridge.emit.mockClear();

    _setStateForTests({ enabled: false, level: null });
    await act(async () => { fireEvent.click(toggle); });
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    _setStateForTests({ enabled: true, level: 'errors' });
    await act(async () => { fireEvent.click(toggle); });
    expectActionFailed(
      flushEmitted(telemetryBridge),
      'helpers_template_choice_save',
      'secret-choice-canary',
      'ManagedUiError',
    );
  });

  it('reports helpers_default_template_save on failure and restores the saved template selection', async () => {
    window.clubhouse.managed.setDefaultHelperTemplate = vi.fn(async () => ({
      ok: false as const,
      code: 'failed' as const,
      message: 'Template write failed: secret-template-canary',
    }));

    await renderSettled();
    const select = screen.getByTestId('helpers-default-template') as HTMLSelectElement;
    await waitFor(() => expect(select).not.toBeDisabled());
    expect(select.value).toBe('builtin-template-helper');

    await act(async () => { fireEvent.change(select, { target: { value: 'custom-helper' } }); });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Template write failed: secret-template-canary');
    });
    expect(select.value).toBe('builtin-template-helper');
    expectActionFailed(
      flushEmitted(telemetryBridge),
      'helpers_default_template_save',
      'secret-template-canary',
      'ManagedUiError',
    );
  });

  it('reports helpers_global_cap_save on IPC failure and emits nothing on unchanged or invalid drafts', async () => {
    window.clubhouse.app.saveOrchestrationSettings = vi.fn(async () => {
      throw new Error('Cap write failed: secret-cap-canary');
    });

    await renderSettled();
    const input = screen.getByTestId('helpers-global-cap') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('20'));

    // Unchanged blur: no IPC, no telemetry.
    await act(async () => { fireEvent.blur(input); });
    expect(window.clubhouse.app.saveOrchestrationSettings).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Invalid value: validation error only, no IPC, no telemetry.
    await act(async () => { fireEvent.change(input, { target: { value: '0' } }); });
    await act(async () => { fireEvent.blur(input); });
    expect(screen.getByTestId('helpers-global-cap-error')).toHaveTextContent('Enter a whole number from 1 to 100.');
    expect(window.clubhouse.app.saveOrchestrationSettings).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Valid changed value that fails IPC: reports failure and rolls draft back.
    await act(async () => { fireEvent.change(input, { target: { value: '30' } }); });
    await act(async () => { fireEvent.blur(input); });
    await waitFor(() => {
      expect(screen.getByTestId('helpers-global-cap-error')).toHaveTextContent('Couldn’t save. Cap write failed: secret-cap-canary');
    });
    expect(input.value).toBe('20');
    expectActionFailed(flushEmitted(telemetryBridge), 'helpers_global_cap_save', 'secret-cap-canary', 'Error');
  });

  it('reports helpers_orphan_remove on thrown failure and emits nothing on cancel or structured refusal', async () => {
    await renderSettled();
    const list = await screen.findByTestId('helpers-orphans');
    const firstRow = within(list).getAllByTestId('helpers-orphan-row')[0];

    // Cancel confirmation: no IPC, no telemetry.
    await act(async () => { fireEvent.click(within(firstRow).getByTestId('helpers-orphan-remove')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-cancel')); });
    expect(window.clubhouse.agent.removeDisposed).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Structured refusal ({ ok: false }): inline alert only, no action_failed telemetry.
    window.clubhouse.agent.removeDisposed = vi.fn(async () => ({
      ok: false,
      message: "impl-old isn't deleted",
    }));
    await act(async () => { fireEvent.click(within(firstRow).getByTestId('helpers-orphan-remove')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("impl-old isn't deleted"));
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Thrown IPC failure: reports helpers_orphan_remove and redacts secret canary.
    window.clubhouse.agent.removeDisposed = vi.fn(async () => {
      throw new Error('Remove failed: secret-remove-canary');
    });
    const refreshedFirstRow = within(screen.getByTestId('helpers-orphans')).getAllByTestId('helpers-orphan-row')[0];
    await act(async () => { fireEvent.click(within(refreshedFirstRow).getByTestId('helpers-orphan-remove')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Remove failed: secret-remove-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'helpers_orphan_remove', 'secret-remove-canary', 'Error');
  });

  it('reports helpers_orphans_clear_all on thrown failure and emits nothing on cancel or partial structured result', async () => {
    await renderSettled();
    await screen.findByTestId('helpers-orphans');

    // Cancel confirmation: no IPC, no telemetry.
    await act(async () => { fireEvent.click(screen.getByTestId('helpers-orphans-clear-all')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-cancel')); });
    expect(window.clubhouse.agent.removeDisposedMany).not.toHaveBeenCalled();
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Structured partial failure: inline alert only, no action_failed telemetry.
    window.clubhouse.agent.removeDisposedMany = vi.fn(async () => ({
      removed: 1,
      failed: [{ agentId: 'd3', message: 'agents.json is locked' }],
    }));
    await act(async () => { fireEvent.click(screen.getByTestId('helpers-orphans-clear-all')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t remove 1 of 2. agents.json is locked'));
    expect(flushEmitted(telemetryBridge)).toEqual([]);

    // Thrown IPC failure: reports helpers_orphans_clear_all and redacts secret canary.
    window.clubhouse.agent.removeDisposedMany = vi.fn(async () => {
      throw new Error('Clear all failed: secret-clear-all-canary');
    });
    await act(async () => { fireEvent.click(screen.getByTestId('helpers-orphans-clear-all')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Clear all failed: secret-clear-all-canary'));
    expectActionFailed(flushEmitted(telemetryBridge), 'helpers_orphans_clear_all', 'secret-clear-all-canary', 'Error');
  });

  it('keeps background mount reads exempt from action_failed telemetry', async () => {
    window.clubhouse.managed.getDefaultHelperTemplate = vi.fn(async () => ({
      ok: false as const,
      code: 'failed' as const,
      message: 'mount-template-read-failed',
    }));
    window.clubhouse.managed.getHelperTemplateChoice = vi.fn(async () => ({
      ok: false as const,
      code: 'failed' as const,
      message: 'mount-choice-read-failed',
    }));
    window.clubhouse.agent.listDurable = vi.fn(async () => {
      throw new Error('mount-list-failed');
    }) as never;

    await renderSettled();
    await waitFor(() => {
      expect(screen.getByText('mount-template-read-failed')).toBeInTheDocument();
      expect(screen.getByTestId('helpers-template-choice-error')).toHaveTextContent('mount-choice-read-failed');
      expect(screen.getByTestId('helpers-orphans-empty')).toBeInTheDocument();
    });
    expect(flushEmitted(telemetryBridge)).toEqual([]);
  });
});
