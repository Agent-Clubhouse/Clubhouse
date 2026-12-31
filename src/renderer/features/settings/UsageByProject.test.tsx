/** Binds the page scenarios of specs/usage-by-project.feature to Settings › Usage. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import fixture from '../../../../specs/fixtures/usage-by-project.json';
import { rollupUsage } from '../../../shared/usage-rollup.mjs';
import { projectLabels, projectUsageRows } from '../../../shared/usage-projects';
import type { UsageSummary, UsageSummaryDays } from '../../../shared/usage-summary';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { UsageSettingsView } from './UsageSettingsView';

type Meta = Record<string, unknown>;
const ALPHA = fixture.expected.all.rows[0].project;
const BETA = fixture.expected.all.rows[2].project;
const NAMES = { 'claude-code': 'Claude Code', 'codex-cli': 'Codex', 'copilot-cli': 'GitHub Copilot' };

/** A summary with the shape and figures the main process gives for these turns. */
function summaryOf(turns: readonly Meta[], days: UsageSummaryDays = 1): UsageSummary {
  const all = rollupUsage(turns.map((meta) => ({ ts: fixture.now, ns: 'core:usage', msg: 'Usage turn', meta })), {
    groupBy: ['provider'], alsoGroupBy: [['role'], ['provider', 'project'], ['provider', 'project', 'role']],
  });
  const [roles, projects, projectRoles] = all.also;
  const labels = projectLabels(projects.map((r) => r.project!), fixture.projects);
  return {
    days, since: fixture.since, noLines: all.noLines, linesRecorded: true, otherProviders: [],
    providers: Object.entries(NAMES).map(([id, name]) => ({
      id, name, quotaKind: 'reader' as const, usage: all.rows.find((r) => r.provider === id), roles: [],
      projects: projectUsageRows(projects.filter((r) => r.provider === id), projectRoles.filter((r) => r.provider === id), labels),
    })),
    roles: roles.map((r) => ({ ...r, role: r.role ?? 'unknown' })),
  };
}

function mount(get: (days: UsageSummaryDays, options?: { refreshQuota: true }) => Promise<UsageSummary>) {
  (window as unknown as { clubhouse: unknown }).clubhouse = { app: { getUsageSummary: vi.fn(get) } };
  render(<UsageSettingsView />);
}
const shown = async (turns: readonly Meta[]) => {
  mount(async () => summaryOf(turns));
  await screen.findByRole('heading', { name: 'By project' });
};
const row = (project: string) => screen.getByTestId(`usage-project-${project}`);
const order = () => screen.queryAllByTestId(/^usage-project-(project:.*|dispatcher|unattributed)$/).map((el) => el.getAttribute('data-testid')!.replace('usage-project-', ''));
const total = () => screen.getByTestId('usage-project-total');
const bar = (project: string) => within(row(project)).queryByTestId('usage-project-bar');
const turn = (id: string, meta: Meta): Meta => ({ recordId: id, provider: 'claude-code', role: 'agent', projectId: fixture.projects[0].id, ...('input' in meta && { cachedInput: 0 }), ...meta });

beforeEach(() => {
  localStorage.clear();
  useOrchestratorStore.setState({ enabled: ['claude-code', 'codex-cli'] });
  useDispatcherStore.setState({ state: null });
});
afterEach(() => {
  cleanup();
  delete (window as unknown as { clubhouse?: unknown }).clubhouse;
  localStorage.clear();
});

describe('Settings › Usage, By project', () => {
  it('Projects are ranked by reported tokens and reconcile to the total', async () => {
    await shown(fixture.store);
    expect(order()).toEqual(fixture.expected.all.rows.map((r) => r.project));
    expect(row(ALPHA)).toHaveTextContent(/^Alpha180 tokens72%/);
    expect(row('dispatcher')).toHaveTextContent(/^Dispatcher45 tokens18%/);
    expect(row(BETA)).toHaveTextContent(/^BetaAt least 15 tokens6% of reported tokensPartial: 1 turn didn’t report input/);
    expect(row('unattributed')).toHaveTextContent(/^Unknown project11 tokens4%/);
    expect(total()).toHaveTextContent('Total, todayAt least 251 tokens');
  });

  it('A provider filter uses the same turns and its own denominator', async () => {
    await shown(fixture.store);
    fireEvent.click(screen.getByRole('tab', { name: 'Codex' }));
    expect(order()).toEqual(fixture.expected['codex-cli'].rows.map((r) => r.project));
    expect(row(BETA)).toHaveTextContent('At least 15 tokens58%');
    expect(total()).toHaveTextContent('At least 26 tokens');
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }));
    expect(total()).toHaveTextContent('Total, today225 tokens');
  });

  it('A row’s bar and percentage are its share of the total', async () => {
    await shown([
      turn('a', { input: 50, cachedInput: 30, output: 10 }), turn('b', { projectId: fixture.projects[1].id, input: 40, output: 0 }), turn('c', { projectId: undefined }),
    ]);
    // 60% of the tokens fills 60% of the track, though it is the largest row.
    expect(bar(ALPHA)!.style.width).toBe('60%');
    expect([...bar(ALPHA)!.children].map((el) => [el.getAttribute('data-kind'), (el as HTMLElement).style.flexGrow])).toEqual([['new', '20'], ['reused', '30'], ['output', '10']]);
    expect(within(screen.getByRole('list', { name: 'Bar colors' })).getAllByRole('listitem').map((el) => el.textContent)).toEqual(['New input', 'Reused (cached) input', 'Output']);
    expect(bar('unattributed')).toBeNull();
    expect(row('unattributed')).toHaveTextContent('Tokens unknownPartial: 1 turn reported no usage');
    expect(row('unattributed').textContent).not.toContain('%');
  });

  it('gives new, reused and output tokens the colors the other sections use', async () => {
    await shown([turn('a', { input: 50, cachedInput: 30, output: 10 })]);
    const colors = (list: HTMLElement) => within(list).getAllByRole('listitem').map((el) => /bg-\S+/.exec(el.firstElementChild!.className)![0]);
    const others = screen.getAllByRole('list', { name: 'Token types' });
    expect(others.length).toBeGreaterThan(0);
    for (const list of others) {
      expect(within(list).getAllByRole('listitem').map((el) => el.textContent)).toEqual(['Uncached input', 'Cached input', 'Output']);
      expect(colors(screen.getByRole('list', { name: 'Bar colors' }))).toEqual(colors(list));
    }
    expect([...bar(ALPHA)!.children].map((el) => el.className)).toEqual(colors(others[0]));
  });

  it('draws a small share without gaps, so the bar isn’t lost in them', async () => {
    await shown([turn('a', { input: 98, output: 0 }), turn('b', { projectId: fixture.projects[1].id, input: 1, output: 1 })]);
    expect(bar(BETA)!.style.width).toBe('2%');
    expect(bar(BETA)!.className).not.toContain('gap');
    expect(bar(ALPHA)!.className).toContain('gap');
  });

  it('Role details work from the keyboard and without color', async () => {
    const user = userEvent.setup();
    await shown(fixture.store);
    const toggle = screen.getByRole('button', { name: /^Alpha/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(row(ALPHA)).queryByRole('table')).toBeNull();
    toggle.focus();
    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(toggle).toHaveFocus();
    const details = document.getElementById(toggle.getAttribute('aria-controls')!)!;
    expect(details).toBeVisible();
    const cells = within(details).getAllByRole('row').map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent));
    expect(cells).toEqual([
      ['Who', 'Tokens', 'New input', 'Reused input', 'Output', 'Turns'],
      ['Lead', '120', '70', '30', '20', '1'],
      // The helper's input is known, but not how much of it was reused.
      ['Helpers', '60', '50 (reuse not reported)', '10', '1'],
      ['All', '180', '150, at least 30 reused', '30', '2'],
    ]);
    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(row(ALPHA)).queryByRole('table')).toBeNull();
  });

  it('gives exact figures in the table, with partial and unknown ones marked', async () => {
    await shown([turn('a', { input: 1_234_567, cachedInput: 1_000_000, output: 89_000 }), turn('b', { role: 'helper', input: 5 }), turn('c', { role: 'helper', output: 7 }), turn('d', { role: 'quick' })]);
    fireEvent.click(screen.getByRole('button', { name: /^Alpha/ }));
    const cells = within(row(ALPHA)).getAllByRole('row').map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent));
    expect(cells.slice(1, 4)).toEqual([
      ['Other agents', '1,323,567', '234,567', '1,000,000', '89,000', '1'],
      ['Helpers', 'At least 12', 'At least 5', 'At least 0', 'At least 7', '2'],
      ['Quick agents', 'unknown', 'unknown', 'unknown', '1'],
    ]);
  });

  it('A row says who used most of it only when that is known', async () => {
    await shown(fixture.store);
    expect(row(ALPHA)).toHaveTextContent('Mostly the lead (67%)');
    for (const project of ['dispatcher', BETA, 'unattributed']) expect(row(project)).not.toHaveTextContent('Mostly');
    cleanup();
    await shown([turn('a', { role: 'helper', input: 5, output: 0 }), turn('b', { role: 'quick', input: 5, output: 0 })]);
    expect(row(ALPHA)).not.toHaveTextContent('Mostly');
    cleanup();
    await shown([turn('a', { role: 'helper', input: 90, output: 0 }), turn('b', { role: 'quick', input: 5 })]);
    expect(row(ALPHA)).not.toHaveTextContent('Mostly');
  });

  it('A turned-off provider is left out and named', async () => {
    useOrchestratorStore.setState({ enabled: ['claude-code'] });
    await shown(fixture.store);
    expect(order()).toEqual(fixture.expected['claude-code'].rows.map((r) => r.project));
    expect(total()).toHaveTextContent('225 tokens');
    // The section above leaves it out too. Copilot is off as well, but used nothing.
    expect(screen.queryByTestId('usage-tokens-codex-cli')).toBeNull();
    expect(screen.getByTestId('usage-project-off')).toHaveTextContent(/^Codex is turned off, so its usage isn’t included here\.$/);
    fireEvent.click(screen.getByRole('tab', { name: 'Claude Code' }));
    expect(screen.queryByTestId('usage-project-off')).toBeNull();
    act(() => useOrchestratorStore.setState({ enabled: ['claude-code', 'codex-cli'] }));
    fireEvent.click(screen.getByRole('tab', { name: 'Summary' }));
    expect(screen.queryByTestId('usage-project-off')).toBeNull();
  });

  it('says so when only turned-off providers were used', async () => {
    useOrchestratorStore.setState({ enabled: ['copilot-cli'] });
    await shown(fixture.store);
    expect(order()).toEqual([]);
    expect(screen.getByText('No usage from the providers that are turned on in this period.')).toBeVisible();
    expect(screen.getByTestId('usage-project-off')).toHaveTextContent('Claude Code and Codex are turned off, so their usage isn’t included here.');
  });

  it.each([
    ['recording is off', false], ['a recorded line is damaged', true],
  ])('Missing history is not presented as complete (%s)', async (_reason, linesRecorded) => {
    const turns = [turn('a', { role: 'helper', input: 90, output: 10 }), turn('b', { role: 'quick', input: 20, output: 0 })];
    mount(async () => ({ ...summaryOf(turns), partialHistory: true, linesRecorded }));
    await screen.findByRole('heading', { name: 'By project' });
    expect(row(ALPHA)).toHaveTextContent('At least 120 tokens100% of reported tokens');
    expect(row(ALPHA)).not.toHaveTextContent('Mostly');
    expect(total()).toHaveTextContent('At least 120 tokens');
    fireEvent.click(within(row(ALPHA)).getByRole('button'));
    const cells = within(row(ALPHA)).getAllByRole('row').map((r) => [...r.querySelectorAll('td')].map((c) => c.textContent));
    expect(cells.slice(1)).toEqual([
      ['Helpers', 'At least 100', 'At least 90', 'At least 0', 'At least 10', 'At least 1'],
      ['Quick agents', 'At least 20', 'At least 20', 'At least 0', 'At least 0', 'At least 1'],
      ['All', 'At least 120', 'At least 110', 'At least 0', 'At least 10', 'At least 2'],
    ]);
    cleanup();
    mount(async () => ({ ...summaryOf([turn('unknown', {})]), partialHistory: true, linesRecorded }));
    await screen.findByRole('heading', { name: 'By project' });
    expect(row(ALPHA)).toHaveTextContent('Tokens unknown');
    expect(row(ALPHA).textContent).not.toContain('%');
    expect(bar(ALPHA)).toBeNull();
    cleanup();
    mount(async () => ({ ...summaryOf([]), partialHistory: true, linesRecorded }));
    await screen.findByTestId('usage-no-lines');
    expect(screen.queryByRole('heading', { name: 'By project' })).toBeNull();
  });

  it.each([
    [turn('a', { input: 1e308, output: 1e308 })],
    [turn('a', { input: 1e308, output: 0 }), turn('b', { input: 1e308, output: 0 })],
    [turn('a', { input: 1e308, output: 0 }), turn('b', { provider: 'codex-cli', input: 1e308, output: 0 })],
  ])('keeps overflowed token totals unknown with no percentage (%#)', async (...turns) => {
    await shown(turns);
    expect(row(ALPHA)).toHaveTextContent('Tokens unknown');
    expect(total()).toHaveTextContent('Tokens unknown');
    expect(row(ALPHA).textContent).not.toMatch(/%|Infinity|NaN/);
    expect(bar(ALPHA)).toBeNull();
    fireEvent.click(within(row(ALPHA)).getByRole('button'));
    expect(row(ALPHA).textContent).not.toMatch(/Infinity|NaN/);
  });

  it('names reuse as partly reported for mixed project input', async () => {
    await shown(fixture.store);
    expect(screen.getByRole('list', { name: 'Bar colors' })).toHaveTextContent('Input (reuse partly reported)');
    cleanup();
    await shown([{ ...turn('a', { input: 50, output: 10 }), cachedInput: undefined }]);
    expect(screen.getByRole('list', { name: 'Bar colors' })).toHaveTextContent('Input (reuse not reported)');
  });

  it('A late answer for an earlier period is not shown', async () => {
    const reads: Array<{ days: number; answer: (s: UsageSummary) => void }> = [];
    mount((days) => new Promise((answer) => { reads.push({ days, answer }); }));
    fireEvent.change(screen.getByTestId('usage-period'), { target: { value: '7' } });
    await act(async () => { reads.find((r) => r.days === 7)!.answer(summaryOf(fixture.store, 7)); });
    await act(async () => { for (const r of reads.filter((read) => read.days === 1)) r.answer(summaryOf(fixture.store.slice(0, 1))); });
    expect(row(ALPHA)).toHaveTextContent('180 tokens');
    expect(order()).toHaveLength(4);
    expect(total()).toHaveTextContent('Total, last 7 days');
  });

  it('Unknown use is not shown as zero', async () => {
    await shown(fixture.unknownAndZero.turns);
    expect(row(ALPHA)).toHaveTextContent('Tokens unknown');
    expect(row(BETA)).toHaveTextContent('0 tokens');
    for (const el of [row(ALPHA), row(BETA)]) expect(el.textContent).not.toContain('%');
  });

  it('shows no project rows when nothing was recorded', async () => {
    mount(async () => summaryOf([]));
    await screen.findByTestId('usage-no-lines');
    expect(screen.queryByRole('heading', { name: 'By project' })).toBeNull();
  });

  it('uses the Dispatcher’s own name when it has one', async () => {
    useDispatcherStore.setState({ state: { enabled: true, config: { name: 'Riley' } } as never });
    await shown(fixture.store);
    expect(row('dispatcher')).toHaveTextContent(/^Riley \(Dispatcher\)45 tokens/);
  });
});
