import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_BENCHMARK_CATALOG } from '../../../shared/helper-benchmarks';
import { HELPER_ROUTING_LABELS, type HelperRoutingSettings, type PresetCell, type PresetCellView } from '../../../shared/helper-routing';
import { remoteCommand, remoteRead } from '../../services/remote-commands';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteSmartRoutingSettingsView } from './RemoteSmartRoutingSettingsView';

vi.mock('../../services/remote-commands', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/remote-commands')>();
  return { ...original, remoteRead: vi.fn(), remoteCommand: vi.fn() };
});

const host = {
  id: 'mini', alias: 'Mac Mini', fingerprint: 'fp-mini', state: 'connected' as const,
  connectionGeneration: 1, host: '127.0.0.1', mainPort: 1, pairingPort: 2, icon: '', color: 'blue', lastError: null, snapshot: null,
};

function routing(editable = true, withResolution = true): HelperRoutingSettings {
  const preset = { model: 'host-model', effort: 'medium' };
  const cell: PresetCellView = { effective: preset, builtin: preset, source: 'builtin', state: 'valid', custom: null, editable };
  return {
    revision: 'revision-1', serverTime: '2026-12-21T12:00:00Z', labels: HELPER_ROUTING_LABELS,
    auto: { effective: false, source: 'default', scopes: { app: { value: false, editable } } },
    providers: {
      'codex-cli': {
        autoEligible: true, autoCandidate: true,
        choices: { source: 'live', asOf: null, models: [
          { id: 'host-model', label: 'Host model', efforts: ['medium'], ...(withResolution && { resolvedId: 'gpt-6.2-sol' }) },
          { id: 'draft-model', label: 'Draft model', efforts: ['max'], ...(withResolution && { resolvedId: 'gpt-6.3-astra' }) },
        ] },
        quota: { state: 'unknown', source: 'none', asOf: null },
        cells: { minimum: { ...cell, follows: 'easy' }, easy: cell, medium: cell, hard: cell, maximum: { ...cell, follows: 'hard' } },
      },
    },
  };
}

beforeEach(() => {
  useAnnexClientStore.setState({ satellites: [host] });
  vi.mocked(remoteRead).mockReset().mockResolvedValue(routing());
  vi.mocked(remoteCommand).mockReset();
});

afterEach(() => {
  cleanup();
  useAnnexClientStore.setState({ satellites: [] });
});

async function renderChart() {
  render(<RemoteSmartRoutingSettingsView satelliteId="mini" hostName="Mac Mini" />);
  return within(await screen.findByTestId('helper-pareto-chart'));
}

function codexPresets(snapshot: HelperRoutingSettings) {
  const codex = snapshot.providers['codex-cli'];
  if (!codex.autoEligible) throw new Error('Expected Codex presets');
  return codex;
}

function savedHard(preset: PresetCell, revision: string): HelperRoutingSettings {
  const snapshot = { ...routing(), revision };
  const codex = codexPresets(snapshot);
  codex.cells.hard = { ...codex.cells.hard, custom: preset, effective: preset, source: 'custom' };
  codex.cells.maximum = { ...codex.cells.maximum, effective: preset };
  return snapshot;
}

function deferCommand() {
  let complete!: (result: HelperRoutingSettings) => void;
  let reject!: (error: Error) => void;
  vi.mocked(remoteCommand).mockReturnValueOnce(new Promise<HelperRoutingSettings>((resolve, fail) => { complete = resolve; reject = fail; }));
  return { complete, reject };
}

function editHard(model: string, effort: string) {
  fireEvent.change(screen.getByRole('combobox', { name: 'Helper CLI' }), { target: { value: 'codex-cli' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Helper level' }), { target: { value: 'hard' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Helper model' }), { target: { value: model } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Helper effort' }), { target: { value: effort } });
}

describe('Remote Smart routing benchmark chart (#6101)', () => {
  it('uses the authorized snapshot and jumps to an editor draft without commanding the host', async () => {
    const chart = await renderChart();
    expect(chart.getByText(`Comparing presets for Mac Mini against viewer-bundled benchmarks (${BUNDLED_BENCHMARK_CATALOG.asOf})`)).toBeVisible();
    fireEvent.click(chart.getByRole('button', { name: /^Codex Hard,/ }));
    const panel = within(chart.getByRole('region', { name: /^Preset inspection/ }));
    expect(panel.getAllByText(/Effective: host-model \(gpt-6.2-sol\)/).length).toBeGreaterThanOrEqual(2);
    fireEvent.click(panel.getByRole('button', { name: 'Go to preset: Codex Hard' }));
    expect(screen.getByRole('combobox', { name: 'Helper CLI' })).toHaveValue('codex-cli');
    expect(screen.getByRole('combobox', { name: 'Helper level' })).toHaveValue('hard');
    expect(screen.getByRole('combobox', { name: 'Helper model' })).toHaveFocus();
    fireEvent.change(screen.getByRole('combobox', { name: 'Helper model' }), { target: { value: 'draft-model' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Helper effort' }), { target: { value: 'max' } });
    expect(chart.getByRole('status')).toHaveTextContent('Previewing unsaved change…');
    fireEvent.click(chart.getByRole('button', { name: 'Show data' }));
    for (const tier of ['hard', 'maximum']) {
      const row = chart.getByTestId(`helper-pareto-row-codex-cli-${tier}`);
      expect(row).toHaveTextContent('Effective: draft-model (gpt-6.3-astra) · max');
      expect(row).toHaveTextContent('Pending preview');
      expect(row).toHaveTextContent('44.1%');
      expect(row).toHaveTextContent('$4.56');
    }
    expect(chart.queryByRole('button', { name: /Go to preset/ })).toBeNull();
    expect(remoteRead).toHaveBeenCalledTimes(1);
    expect(remoteRead).toHaveBeenCalledWith('mini', 'helper-routing');
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('keeps the cell preview pending during save and reconciles to the confirmed host snapshot', async () => {
    const command = deferCommand();
    const chart = await renderChart();
    fireEvent.click(chart.getByRole('button', { name: 'Show data' }));
    editHard('draft-model', 'max');
    fireEvent.click(screen.getByRole('button', { name: 'Save helper preset' }));
    const hard = chart.getByTestId('helper-pareto-row-codex-cli-hard');
    const maximum = chart.getByTestId('helper-pareto-row-codex-cli-maximum');
    expect(chart.getByRole('status')).toHaveTextContent('Saving preview…');
    expect(hard).toHaveTextContent('Saved: No override');
    expect(hard).toHaveTextContent('Effective: draft-model (gpt-6.3-astra) · max');
    expect(maximum).toHaveTextContent('Pending preview');
    expect(remoteCommand).toHaveBeenCalledWith('mini', {
      type: 'helperRouting.update', scope: 'app', revision: 'revision-1',
      cells: [{ provider: 'codex-cli', difficulty: 'hard', model: 'draft-model', effort: 'max' }],
    });
    await act(async () => { command.complete(savedHard({ model: 'draft-model', effort: 'max' }, 'revision-2')); });
    expect(hard).toHaveTextContent('Saved: draft-model · max');
    expect(maximum).toHaveTextContent('Effective: draft-model (gpt-6.3-astra) · max');
    expect(chart.queryByText('Saving preview…')).toBeNull();
    expect(chart.queryAllByText('Pending preview')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Discard preset edit' })).toBeNull();
    expect(remoteRead).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a rejected', 'invalid_helper_routing', 'The host refused this preset.'],
    ['a stale-revision', 'helper_routing_stale', 'The host preset revision changed.'],
  ])('rolls back %s save preview and retains the draft controls', async (_scenario, code, message) => {
    const command = deferCommand();
    const chart = await renderChart();
    fireEvent.click(chart.getByRole('button', { name: 'Show data' }));
    editHard('draft-model', 'max');
    fireEvent.click(screen.getByRole('button', { name: 'Save helper preset' }));
    expect(chart.getByRole('status')).toHaveTextContent('Saving preview…');
    await act(async () => { command.reject(Object.assign(new Error(message), { code })); });
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    for (const tier of ['hard', 'maximum']) {
      expect(chart.getByTestId(`helper-pareto-row-codex-cli-${tier}`)).toHaveTextContent('Effective: host-model (gpt-6.2-sol) · medium');
    }
    expect(chart.getByRole('status')).toBeEmptyDOMElement();
    expect(chart.queryAllByText('Pending preview')).toHaveLength(0);
    expect(screen.getByRole('combobox', { name: 'Helper model' })).toHaveValue('draft-model');
    expect(screen.getByRole('combobox', { name: 'Helper effort' })).toHaveValue('max');
    expect(screen.getByRole('button', { name: 'Discard preset edit' })).toBeEnabled();
    expect(remoteRead).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByRole('combobox', { name: 'Helper effort' }), { target: { value: '' } });
    expect(chart.getByRole('status')).toHaveTextContent('Previewing unsaved change…');
  });

  it.each(['confirmed', 'rejected'])('replaces a dirty draft with the in-flight reset preview until the reset is %s', async (result) => {
    vi.mocked(remoteRead).mockResolvedValue(savedHard({ model: 'draft-model', effort: 'max' }, 'revision-before-reset'));
    const command = deferCommand();
    const chart = await renderChart();
    fireEvent.click(chart.getByRole('button', { name: 'Show data' }));
    editHard('draft-model', '');
    const hard = chart.getByTestId('helper-pareto-row-codex-cli-hard');
    const maximum = chart.getByTestId('helper-pareto-row-codex-cli-maximum');
    expect(hard).toHaveTextContent('Effective: draft-model (gpt-6.3-astra) · CLI default effort');
    fireEvent.click(screen.getByRole('button', { name: 'Reset helper presets' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset presets' }));
    expect(remoteCommand).toHaveBeenCalledWith('mini', {
      type: 'helperRouting.update', scope: 'app', revision: 'revision-before-reset', reset: {},
    });
    expect(chart.getByRole('status')).toHaveTextContent('Saving preview…');
    expect(hard).toHaveTextContent('Saved: draft-model · max');
    for (const item of [hard, maximum]) {
      expect(item).toHaveTextContent('Effective: host-model (gpt-6.2-sol) · medium');
      expect(item).toHaveTextContent('Pending preview');
    }
    await act(async () => {
      if (result === 'confirmed') command.complete({ ...routing(), revision: 'revision-after-reset' });
      else command.reject(new Error('The host refused the reset.'));
    });
    expect(chart.queryAllByText('Pending preview')).toHaveLength(0);
    expect(chart.getByRole('status')).toBeEmptyDOMElement();
    if (result === 'confirmed') {
      expect(hard).toHaveTextContent('Saved: No override');
      expect(hard).toHaveTextContent('Effective: host-model (gpt-6.2-sol) · medium');
    } else {
      expect(screen.getByRole('alert')).toHaveTextContent('The host refused the reset.');
      expect(hard).toHaveTextContent('Effective: draft-model (gpt-6.3-astra) · max');
      expect(screen.getByRole('combobox', { name: 'Helper effort' })).toHaveValue('');
    }
  });

  it('ignores untrusted preset cell resolution fields and uses the model-choice resolution', async () => {
    const snapshot = routing();
    const codex = codexPresets(snapshot);
    const untrusted = { model: 'host-model', effort: 'medium', resolvedId: 123 };
    codex.cells.hard = { ...codex.cells.hard, effective: untrusted, custom: untrusted, builtin: untrusted };
    vi.mocked(remoteRead).mockResolvedValue(snapshot);
    const chart = await renderChart();
    fireEvent.click(chart.getByRole('button', { name: 'Show data' }));
    const hard = chart.getByTestId('helper-pareto-row-codex-cli-hard');
    expect(hard).toHaveTextContent('Effective: host-model (gpt-6.2-sol) · medium');
    expect(hard).toHaveTextContent('38.3%');
    expect(hard).not.toHaveTextContent('123');
  });

  it('remains inspectable and sortable in read-only mode and after disconnection', async () => {
    vi.mocked(remoteRead).mockResolvedValue(routing(false));
    const chart = await renderChart();
    fireEvent.click(chart.getByRole('button', { name: /^Codex Medium,/ }));
    expect(chart.getByRole('region', { name: /^Preset inspection/ })).toHaveTextContent('38.3%');
    expect(chart.queryByRole('button', { name: /Go to preset/ })).toBeNull();
    act(() => { useAnnexClientStore.setState({ satellites: [{ ...host, state: 'disconnected' }] }); });
    fireEvent.change(chart.getByRole('combobox', { name: 'Benchmark' }), { target: { value: 'terminal-bench-4.1' } });
    expect(chart.getByRole('combobox', { name: 'Benchmark' })).toHaveValue('terminal-bench-4.1');
    fireEvent.click(chart.getByRole('button', { name: /^Codex.*Coverage/ }));
    expect(chart.getByRole('button', { name: /^Codex.*Coverage/ })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(chart.getByRole('button', { name: /^Codex.*Coverage/ }));
    fireEvent.click(chart.getByRole('button', { name: 'Show data' }));
    const sort = chart.getByRole('columnheader', { name: 'Tier' });
    fireEvent.click(within(sort).getByRole('button'));
    expect(sort).toHaveAttribute('aria-sort', 'ascending');
    fireEvent.click(chart.getByRole('button', { name: 'Inspect Codex Maximum' }));
    expect(chart.getByRole('region', { name: /^Preset inspection/ })).toHaveTextContent('Follows Hard');
    expect(chart.queryByRole('button', { name: /Go to preset/ })).toBeNull();
    expect(remoteRead).toHaveBeenCalledTimes(1);
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('shows unbenchmarked tiers for an older host without performing new reads', async () => {
    vi.mocked(remoteRead).mockResolvedValue(routing(true, false));
    const chart = await renderChart();
    expect(chart.getByRole('region', { name: 'Helper preset Pareto plot' })).toHaveTextContent('No visible tiers');
    fireEvent.click(chart.getByRole('button', { name: 'Show data' }));
    expect(chart.getAllByRole('row')).toHaveLength(6);
    expect(chart.getByTestId('helper-pareto-row-codex-cli-medium')).toHaveTextContent('Unbenchmarked · The effective model has no match in this benchmark');
    expect(remoteRead).toHaveBeenCalledTimes(1);
    expect(remoteCommand).not.toHaveBeenCalled();
  });
});

describe('Remote Auto-optimize', () => {
  async function review() {
    const chart = await renderChart();
    fireEvent.click(screen.getByRole('button', { name: 'Auto-optimize' }));
    return { chart, panel: within(screen.getByRole('region', { name: 'Review Auto-optimize changes' })) };
  }

  it('reviews the change without commanding the host, and Cancel discards it', async () => {
    const { chart, panel } = await review();
    expect(panel.getByTestId('helper-optimize-codex-cli-hard')).toHaveTextContent('host-model · medium → changes to draft-model · max');
    expect(panel.getByTestId('helper-optimize-codex-cli-maximum')).toHaveTextContent('Still follows Hard.');
    expect(panel.queryByTestId('helper-optimize-codex-cli-easy')).toBeNull();
    expect(chart.getByTestId('helper-pareto-current-path')).toBeInTheDocument();
    fireEvent.click(panel.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByTestId('helper-optimize-preview')).toBeNull();
    expect(chart.getByRole('status')).toBeEmptyDOMElement();
    expect(remoteCommand).not.toHaveBeenCalled();
    expect(remoteRead).toHaveBeenCalledTimes(1);
  });

  it.each(['confirmed', 'rejected'])('sends one command on Apply and handles a %s result', async (result) => {
    const command = deferCommand();
    const { chart, panel } = await review();
    fireEvent.click(panel.getByRole('button', { name: 'Apply' }));
    expect(chart.getByRole('status')).toHaveTextContent('Saving preview…');
    expect(remoteCommand).toHaveBeenCalledTimes(1);
    expect(remoteCommand).toHaveBeenCalledWith('mini', {
      type: 'helperRouting.update', scope: 'app', revision: 'revision-1',
      cells: ['medium', 'hard'].map((difficulty) => ({ provider: 'codex-cli', difficulty, model: 'draft-model', effort: 'max' })),
    });
    await act(async () => {
      if (result === 'confirmed') command.complete(savedHard({ model: 'draft-model', effort: 'max' }, 'revision-2'));
      else command.reject(new Error('The host refused this change.'));
    });
    if (result === 'confirmed') {
      expect(screen.queryByTestId('helper-optimize-preview')).toBeNull();
      expect(screen.getByText('Host confirmed the helper presets.')).toBeVisible();
    } else {
      expect(panel.getByRole('alert')).toHaveTextContent('The host refused this change.');
      expect(panel.getByRole('button', { name: 'Apply' })).toBeEnabled();
    }
  });

  it('suggests and applies changes for only the CLI whose tab is open (#6238)', async () => {
    const snapshot = routing();
    const codex = codexPresets(snapshot);
    snapshot.providers['claude-code'] = { ...codex, choices: { ...codex.choices, models: [
      { id: 'host-model', label: 'Host model', efforts: ['medium'], resolvedId: 'claude-opus-5.5' },
      { id: 'better-model', label: 'Better model', efforts: ['low'], resolvedId: 'claude-opus-5.6' },
    ] } };
    vi.mocked(remoteRead).mockResolvedValue(snapshot);
    const command = deferCommand();
    const { chart, panel } = await review();
    expect(panel.getByTestId('helper-optimize-claude-code-hard')).toBeInTheDocument();
    expect(panel.getByTestId('helper-optimize-codex-cli-hard')).toBeInTheDocument();

    fireEvent.click(chart.getByRole('tab', { name: 'Codex' }));
    expect(panel.queryByTestId('helper-optimize-claude-code-hard')).toBeNull();
    expect(panel.getByTestId('helper-optimize-codex-cli-hard')).toBeInTheDocument();
    // Marks on a paired computer's chart only show details.
    expect(chart.queryByRole('group', { name: 'Difficulty to assign' })).toBeNull();
    fireEvent.click(chart.getAllByTestId('helper-pareto-landscape-point')[0]);
    expect(remoteCommand).not.toHaveBeenCalled();

    fireEvent.click(panel.getByRole('button', { name: 'Apply' }));
    expect(remoteCommand).toHaveBeenCalledTimes(1);
    expect(remoteCommand).toHaveBeenCalledWith('mini', {
      type: 'helperRouting.update', scope: 'app', revision: 'revision-1',
      cells: ['medium', 'hard'].map((difficulty) => ({ provider: 'codex-cli', difficulty, model: 'draft-model', effort: 'max' })),
    });
    await act(async () => { command.complete({ ...snapshot, revision: 'revision-2' }); });
    expect(chart.getByRole('tab', { name: 'Codex' })).toHaveAttribute('aria-selected', 'true');
  });

  it('closes the review and returns to the overview when the host reconnects as a new generation (#6238)', async () => {
    const { chart } = await review();
    fireEvent.click(chart.getByRole('tab', { name: 'Codex' }));
    expect(screen.getByTestId('helper-optimize-preview')).toBeInTheDocument();
    await act(async () => { useAnnexClientStore.setState({ satellites: [{ ...host, connectionGeneration: 2 }] }); });
    expect(screen.queryByTestId('helper-optimize-preview')).toBeNull();
    expect(chart.getByRole('tab', { name: 'All providers' })).toHaveAttribute('aria-selected', 'true');
    // The new connection's presets are read again, and nothing is sent.
    expect(remoteRead).toHaveBeenCalledTimes(2);
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('gives way to a preset edit, and stays off while one is unsaved', async () => {
    const { chart } = await review();
    editHard('draft-model', 'max');
    expect(screen.queryByTestId('helper-optimize-preview')).toBeNull();
    expect(chart.getByRole('status')).toHaveTextContent('Previewing unsaved change…');
    expect(screen.getByRole('button', { name: 'Auto-optimize' })).toBeDisabled();
  });

  it('is off for presets this computer cannot edit', async () => {
    vi.mocked(remoteRead).mockResolvedValue(routing(false));
    await renderChart();
    expect(screen.getByRole('button', { name: 'Auto-optimize' })).toBeDisabled();
  });
});
