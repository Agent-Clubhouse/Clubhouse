import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_BENCHMARK_CATALOG } from '../../../shared/helper-benchmarks';
import { HELPER_ROUTING_LABELS, type HelperRoutingSettings, type PresetCellView } from '../../../shared/helper-routing';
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

describe('Remote Smart routing benchmark chart (#6101)', () => {
  it('uses the authorized snapshot and jumps to an editor draft without commanding the host', async () => {
    const chart = await renderChart();
    expect(chart.getByText(`Comparing presets for Mac Mini against viewer-bundled benchmarks (${BUNDLED_BENCHMARK_CATALOG.asOf})`)).toBeVisible();
    fireEvent.click(chart.getByRole('button', { name: /^Codex Hard,/ }));
    const panel = within(chart.getByRole('region', { name: /^Preset inspection/ }));
    expect(panel.getByText(/Effective: host-model \(gpt-6.2-sol\)/)).toBeVisible();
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
      expect(row).toHaveTextContent('Approximate cost is unavailable');
    }
    expect(chart.queryByRole('button', { name: /Go to preset/ })).toBeNull();
    expect(remoteRead).toHaveBeenCalledTimes(1);
    expect(remoteRead).toHaveBeenCalledWith('mini', 'helper-routing');
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it('remains inspectable and sortable in read-only mode and after disconnection', async () => {
    vi.mocked(remoteRead).mockResolvedValue(routing(false));
    const chart = await renderChart();
    fireEvent.click(chart.getByRole('button', { name: /^Codex Medium,/ }));
    expect(chart.getByRole('region', { name: /^Preset inspection/ })).toHaveTextContent('43.8%');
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
