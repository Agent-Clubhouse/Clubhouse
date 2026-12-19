import { HELPER_ROUTING_LABELS } from '../../../shared/helper-routing';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { fireEvent, render, screen, waitFor, within, act, cleanup } from '@testing-library/react';
import type { DurableAgentConfig } from '../../../shared/types';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { HelpersSettingsView } from './HelpersSettingsView';
import { useAnnexClientStore } from '../../stores/annexClientStore';

const ALPHA = path.join('/work', 'alpha');
const BETA = path.join('/work', 'beta');

let cap: number;
let byProject: Record<string, DurableAgentConfig[]>;

const row = (id: string, name: string, extra: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({
  id, name, color: 'teal', createdAt: '2026-10-18T09:00:00Z', ...extra,
});

beforeEach(() => {
  useAnnexClientStore.setState({ satellites: [] });
  cap = 20;
  byProject = {
    [ALPHA]: [
      row('lead', 'epic-lead'),
      // Disposed, orchestrator still here: reachable from its Helpers card.
      row('d1', 'merge-1', { parentAgentId: 'lead', disposedAt: '2026-10-18T10:00:00Z' }),
      // Disposed, orchestrator deleted.
      row('d2', 'impl-old', { parentAgentId: 'gone', disposedAt: '2026-10-17T10:00:00Z' }),
    ],
    [BETA]: [row('d3', 'qa-old', { disposedAt: '2026-10-16T10:00:00Z' })],
  };
  useProjectStore.setState({ projects: [{ id: 'pa', name: 'alpha', path: ALPHA }, { id: 'pb', name: 'beta', path: BETA }] } as never);
  window.clubhouse.app.getHelperRouting = vi.fn(async () => ({ revision: 'r0.0', serverTime: '2026-11-01T00:00:00.000Z', labels: HELPER_ROUTING_LABELS, providers: {}, auto: { effective: false, source: 'default', scopes: { app: { value: false, editable: true } } } }));
  window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => ({ globalHelperCap: cap }));
  window.clubhouse.app.saveOrchestrationSettings = vi.fn(async (s: { globalHelperCap: number }) => { cap = s.globalHelperCap; });
  window.clubhouse.agent.listDurable = vi.fn(async (p: string) => byProject[p] ?? []) as never;
  window.clubhouse.agent.removeDisposed = vi.fn(async (p: string, id: string) => {
    byProject[p] = byProject[p].filter((c) => c.id !== id);
    return { ok: true, message: 'Removed' };
  });
});

afterEach(() => {

  cleanup();
  useProjectStore.setState({ projects: [] });
  useAnnexClientStore.setState({ satellites: [] });
});

it('selects another host from the real Helpers page and keeps its template IDs separate', async () => {
  const host = `helper-host-${crypto.randomUUID()}`;
  await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 'selected', fingerprint: host, alias: 'Other computer', state: 'connected' }] } as never); });
  window.clubhouse.annexClient.helperSettings = vi.fn(async () => ({ defaultTemplate: 'host-only-template', templateChoice: false, globalHelperCap: 7, templates: [{ id: 'host-only-template', name: 'Other host template' }] }));
  await renderSettled(<HelpersSettingsView />);
  await waitFor(() => expect(screen.getByLabelText('Helpers computer')).not.toBeDisabled());
  await act(async () => { fireEvent.change(screen.getByLabelText('Helpers computer'), { target: { value: host } }); });
  expect(await screen.findByTestId('remote-helpers-settings')).toHaveTextContent('Other computer');
  await waitFor(() => expect(screen.getByLabelText('Default helper template')).toHaveValue('host-only-template'));
  expect(window.clubhouse.annexClient.helperSettings).toHaveBeenCalledWith(host);
  const input = screen.getByLabelText('Running at once'); await act(async () => { fireEvent.change(input, { target: { value: '9' } }); });
  expect(screen.getByLabelText('Helpers computer')).toBeDisabled(); expect(input).toHaveValue(9);
  expect(window.clubhouse.app.saveOrchestrationSettings).not.toHaveBeenCalled();
});

describe('Helpers settings page (#2232)', () => {
  it('counts a disposed helper whose orchestrator is in another project as reachable while it is there (#2514)', async () => {
    byProject[BETA] = [
      ...byProject[BETA],
      // Orchestrator `lead` is in alpha: reachable from its Helpers card.
      row('x1', 'annex-ui', { parentAgentId: 'lead', parentProjectPath: ALPHA, disposedAt: '2026-10-18T10:00:00Z' }),
      // Orchestrator deleted from alpha.
      row('x2', 'annex-old', { parentAgentId: 'gone', parentProjectPath: ALPHA, disposedAt: '2026-10-18T10:00:00Z' }),
      // Its project was removed from Clubhouse.
      row('x3', 'annex-lost', { parentAgentId: 'lead', parentProjectPath: path.join('/work', 'removed'), disposedAt: '2026-10-18T10:00:00Z' }),
    ];
    await renderSettled(<HelpersSettingsView />);
    const list = await screen.findByTestId('helpers-orphans');
    const names = within(list).getAllByTestId('helpers-orphan-row').map((r) => r.textContent);
    expect(names).toEqual([
      expect.stringContaining('impl-old'), expect.stringContaining('qa-old'), expect.stringContaining('annex-old'), expect.stringContaining('annex-lost'),
    ]);
    expect(list).not.toHaveTextContent('annex-ui');
  });

  it('saves the app-wide cap within 1 to 100', async () => {
    await renderSettled(<HelpersSettingsView />);
    const input = await screen.findByTestId('helpers-global-cap') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('20'));

    await act(async () => { fireEvent.change(input, { target: { value: '0' } }); });
    await act(async () => { fireEvent.blur(input); });
    expect(screen.getByTestId('helpers-global-cap-error')).toHaveTextContent('Enter a whole number from 1 to 100.');
    await act(async () => { fireEvent.change(input, { target: { value: '101' } }); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(window.clubhouse.app.saveOrchestrationSettings).not.toHaveBeenCalled();

    await act(async () => { fireEvent.change(input, { target: { value: '12' } }); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    await waitFor(() => expect(window.clubhouse.app.saveOrchestrationSettings).toHaveBeenCalledWith({ globalHelperCap: 12 }));
    expect(screen.queryByTestId('helpers-global-cap-error')).not.toBeInTheDocument();
  });

  it('puts the saved value back when saving fails', async () => {
    window.clubhouse.app.saveOrchestrationSettings = vi.fn(async () => { throw new Error('disk full'); });
    await renderSettled(<HelpersSettingsView />);
    const input = await screen.findByTestId('helpers-global-cap') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('20'));
    await act(async () => { fireEvent.change(input, { target: { value: '30' } }); });
    await act(async () => { fireEvent.blur(input); });
    expect(await screen.findByTestId('helpers-global-cap-error')).toHaveTextContent('Couldn’t save. disk full');
    expect(input.value).toBe('20');
  });

  it('lists disposed helpers whose orchestrator is gone, and removes one after a confirm', async () => {
    await renderSettled(<HelpersSettingsView />);
    const list = await screen.findByTestId('helpers-orphans');
    const rows = within(list).getAllByTestId('helpers-orphan-row');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('impl-old'), expect.stringContaining('qa-old')]);
    expect(rows[0]).toHaveTextContent('alpha');
    expect(list).not.toHaveTextContent('merge-1');

    await act(async () => { fireEvent.click(within(rows[1]).getByTestId('helpers-orphan-remove')); });
    expect(screen.getByText('Remove qa-old for good?')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    await waitFor(() => expect(window.clubhouse.agent.removeDisposed).toHaveBeenCalledWith(BETA, 'd3'));
    await waitFor(() => expect(screen.getAllByTestId('helpers-orphan-row')).toHaveLength(1));
  });

  it('clears every listed disposed helper at once after a confirm (#3186)', async () => {
    window.clubhouse.agent.removeDisposedMany = vi.fn(async (entries: Array<{ projectPath: string; agentId: string }>) => {
      for (const e of entries) byProject[e.projectPath] = byProject[e.projectPath].filter((c) => c.id !== e.agentId);
      return { removed: entries.length, failed: [] };
    });
    await renderSettled(<HelpersSettingsView />);
    await screen.findByTestId('helpers-orphans');
    await act(async () => { fireEvent.click(screen.getByTestId('helpers-orphans-clear-all')); });
    expect(screen.getByText('Remove all 2 deleted helpers for good?')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    await waitFor(() => expect(window.clubhouse.agent.removeDisposedMany).toHaveBeenCalledWith([
      { projectPath: ALPHA, agentId: 'd2' }, { projectPath: BETA, agentId: 'd3' },
    ]));
    expect(await screen.findByTestId('helpers-orphans-empty')).toBeInTheDocument();
    // The orchestrator's own disposed helper was never listed, so it stays.
    expect(byProject[ALPHA].map((c) => c.id)).toEqual(['lead', 'd1']);
  });

  it('says how many Clear all couldn’t remove', async () => {
    window.clubhouse.agent.removeDisposedMany = vi.fn(async () => ({ removed: 1, failed: [{ agentId: 'd3', message: 'agents.json is locked' }] }));
    await renderSettled(<HelpersSettingsView />);
    await screen.findByTestId('helpers-orphans');
    await act(async () => { fireEvent.click(screen.getByTestId('helpers-orphans-clear-all')); });
    await act(async () => { fireEvent.click(screen.getByTestId('confirm-destructive-confirm')); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t remove 1 of 2. agents.json is locked');
  });

  it('no longer shows Auto or the difficulty presets (#3186)', async () => {
    await renderSettled(<HelpersSettingsView />);
    await screen.findByTestId('helpers-orphans');
    expect(screen.queryByTestId('helper-presets-auto')).toBeNull();
    expect(window.clubhouse.app.getHelperRouting).not.toHaveBeenCalled();
  });

  it('says there are none', async () => {
    byProject[ALPHA] = byProject[ALPHA].filter((c) => c.id !== 'd2');
    byProject[BETA] = [];
    await renderSettled(<HelpersSettingsView />);
    expect(await screen.findByTestId('helpers-orphans-empty')).toBeInTheDocument();
  });

  it('explains where orchestration is turned on and links to Smart routing (#3926)', async () => {
    useUIStore.setState({ settingsSubPage: 'helpers' });
    await renderSettled(<HelpersSettingsView />);
    expect(screen.getByRole('heading', { name: 'Orchestration' })).toBeInTheDocument();
    expect(screen.getByText(/Any agent can start helpers\. Turn on orchestration in the agent's own settings, on its Helpers page, and set how many helpers it may run\./)).toBeInTheDocument();
    expect(screen.getByText('Templates can turn it on for the agents made from them.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('helpers-open-smart-selection'));
    expect(useUIStore.getState().settingsSubPage).toBe('smart-selection');
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
