import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, DurableAgentConfig } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentRowActions } from '../agents/useAgentRowActions';
import { HELP_SECTIONS } from '../help/help-content';
import { legacyLabel, legacyLine, legacyUse } from './legacy';
import { SwitchAgentsSettingsView } from './SwitchAgentsSettingsView';

const m = () => window.clubhouse.managed;

const config = (id: string, over: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({
  id, name: id, color: 'indigo', createdAt: '2026-11-07T00:00:00.000Z', worktreePath: `wt-${id}`, ...over,
});

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  useProjectStore.setState({ projects: [] });
  useAgentStore.setState({ agents: {} });
});

describe('legacy detection', () => {
  it('names a persona, a custom one by its id, and ignores a managed agent', () => {
    expect(legacyUse(config('a', { persona: 'qa' }))).toEqual({ persona: 'Quality Assurance' });
    expect(legacyUse(config('a', { persona: 'my-reviewer' }))?.persona).toBe('my-reviewer');
    // The old Group Project PM persona shows as the template it maps to now (#2767).
    expect(legacyUse(config('a', { persona: 'group-project-pm' }))).toEqual({ persona: 'Group Project Lead' });
    expect(legacyUse(config('a', { persona: 'qa', managed: { version: 1, blocks: [], skills: [], mcps: [] } }))).toBeNull();
  });

  it('says it in one plain line', () => {
    expect(legacyLine('ada', { persona: 'Researcher' })).toBe('ada uses the Researcher persona.');
    expect(legacyLabel({ persona: 'Researcher' })).toBe('Researcher persona');
    expect(legacyLabel(null)).toBe('Plain');
  });
});

describe('Apply and Extract persona in the agent menu', () => {
  const agent: Agent = { id: 'a1', projectId: 'p1', name: 'ada', kind: 'durable', status: 'sleeping', color: 'teal' };
  const ids = (actions: Array<{ id: string }>) => actions.map((a) => a.id);
  beforeEach(() => useProjectStore.setState({ projects: [{ id: 'p1', name: 'proj', path: 'proj' }] as never, activeProjectId: 'p1' }));

  it('are gone', async () => {
    const { result } = renderHook(() => useAgentRowActions(agent));
    await act(async () => { await Promise.resolve(); });
    expect(ids(result.current)).not.toContain('apply-persona');
    expect(ids(result.current)).not.toContain('extract-persona');
    expect(ids(result.current)).toContain('settings');
  });
});

describe('Help without Clubhouse Mode and personas (#2901)', () => {
  const EDITED = ['agents-durable', 'agents-overview', 'projects-settings', 'agents-orchestrated-helpers'];

  it('drops Clubhouse Mode and personas', () => {
    expect(HELP_SECTIONS.find((s) => s.id === 'personas')).toBeUndefined();
    expect(HELP_SECTIONS.flatMap((s) => s.topics).find((t) => t.id === 'agents-clubhouse-mode')).toBeUndefined();
  });

  it('leaves no persona or Clubhouse Mode instructions in the articles that offered them', () => {
    for (const topic of HELP_SECTIONS.flatMap((s) => s.topics).filter((t) => EDITED.includes(t.id))) {
      // Folder contents like "personas" in Reset project stay: they describe what's on disk.
      expect(topic.content).not.toMatch(/\*\*Persona|persona…|\*\*Clubhouse mode\*\*|\bSee the \*\*Clubhouse Mode/i);
      expect(topic.content).not.toContain('Agent from a template…');
    }
  });

  it('tells a plain agent what it still sets', () => {
    const topics = HELP_SECTIONS.flatMap((s) => s.topics);
    const durable = topics.find((t) => t.id === 'agents-durable')!.content;
    expect(durable).toContain('set its **Runs on** and **Model**, and optionally its **MCP servers** and **Access**');
  });
});

describe('Settings, Move to managed', () => {
  const lists: Record<string, DurableAgentConfig[]> = {
    alpha: [
      config('ada', { persona: 'researcher' }),
      config('bea', { persona: 'qa' }),
      config('cal'),
      config('dot', { managed: { version: 1, blocks: [], skills: [], mcps: [] } }),
      // Never offered: a helper, a disposed agent and one still being created.
      config('hal', { persona: 'qa', parentAgentId: 'ada' }),
      config('ivy', { persona: 'qa', disposedAt: '2026-11-07T01:00:00.000Z' }),
      config('jo', { persona: 'qa', creation: { status: 'creating' } as never }),
    ],
    beta: [config('eve', { worktreePath: undefined, persona: 'qa' }), config('fay')],
  };

  beforeEach(() => {
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'alpha', path: 'alpha' }, { id: 'p2', name: 'beta', displayName: 'Beta', path: 'beta' }] as never });
    useAgentStore.setState({ agents: { bea: { id: 'bea', status: 'running' } as Agent } });
    window.clubhouse.agent.listDurable = vi.fn(async (p: string) => lists[p]) as never;
  });

  const row = (name: string) => screen.getAllByTestId('managed-switch-row').find((r) => within(r).queryByText(name, { selector: 'span' }))!;
  const box = (name: string) => within(row(name)).getByRole('checkbox') as HTMLInputElement;

  it('lists unmanaged agents across projects with what they use, and ticks the legacy ones that are asleep', async () => {
    render(<SwitchAgentsSettingsView />);
    await waitFor(() => expect(screen.getAllByTestId('managed-switch-row')).toHaveLength(5));
    for (const name of ['dot', 'hal', 'ivy', 'jo']) expect(screen.queryByText(name)).toBeNull();
    expect(row('ada')).toHaveTextContent('alpha · Researcher persona');
    expect(row('bea')).toHaveTextContent('alpha · Quality Assurance persona');
    expect(row('bea')).toHaveTextContent('Running: the switch applies at its next start.');
    expect(row('cal')).toHaveTextContent('alpha · Plain');
    expect(row('eve')).toHaveTextContent("Beta · Quality Assurance persona");
    expect(row('eve')).toHaveTextContent("Works in the project folder, so it can't be managed.");
    // bea is running, so it starts unticked; it can still be ticked.
    expect([box('ada').checked, box('bea').checked, box('cal').checked, box('eve').checked, box('fay').checked]).toEqual([true, false, false, false, false]);
    expect(box('bea').disabled).toBe(false);
    expect(box('eve').disabled).toBe(true);
    expect(screen.getByTestId('managed-switch-run')).toHaveTextContent('Switch 1 to managed');
  });

  it('disables an agent that is waking, and drops its tick', async () => {
    useAgentStore.setState({ agents: { ada: { id: 'ada', status: 'waking' } as Agent } });
    render(<SwitchAgentsSettingsView />);
    await waitFor(() => expect(screen.getAllByTestId('managed-switch-row')).toHaveLength(5));
    expect(box('ada').disabled).toBe(true);
    expect(box('ada').checked).toBe(false);
    expect(row('ada')).toHaveTextContent('Waking. Switch it once it has started.');
    expect(within(row('ada')).getByRole('button', { name: 'Preview' })).toBeTruthy();
  });

  it('previews a row from previewConvert', async () => {
    const preview = vi.spyOn(m(), 'previewConvert').mockResolvedValue({ ok: true, value: { blocks: ['ada notes'], skills: ['ship'], mcps: [], notes: ['Its .mcp.json is copied aside.'] } });
    render(<SwitchAgentsSettingsView />);
    await waitFor(() => expect(screen.getAllByTestId('managed-switch-row')).toHaveLength(5));
    fireEvent.click(within(row('ada')).getByRole('button', { name: 'Preview' }));
    const shown = await within(row('ada')).findByTestId('managed-switch-preview');
    await waitFor(() => expect(shown).toHaveTextContent('Becomes: 1 block, skill ship.'));
    expect(shown).toHaveTextContent('Its .mcp.json is copied aside.');
    expect(preview).toHaveBeenCalledWith('alpha', 'ada');
  });

  it('switches each ticked agent with keep, one at a time, and reports failures by agent', async () => {
    const order: string[] = [];
    const convert = vi.spyOn(m(), 'convertAgent').mockImplementation(async (_p, id) => {
      order.push(id);
      return id === 'bea' ? { ok: false, code: 'invalid', message: 'Skill folder is a link.' } : { ok: true, value: { version: 1, blocks: [], skills: [], mcps: [] } };
    });
    render(<SwitchAgentsSettingsView />);
    await waitFor(() => expect(screen.getAllByTestId('managed-switch-row')).toHaveLength(5));
    fireEvent.click(box('bea'));
    fireEvent.click(box('fay'));
    expect(screen.getByTestId('managed-switch-run')).toHaveTextContent('Switch 3 to managed');
    fireEvent.click(screen.getByTestId('managed-switch-run'));

    const result = await screen.findByTestId('managed-switch-result');
    expect(order).toEqual(['ada', 'bea', 'fay']);
    expect(convert).toHaveBeenCalledWith('alpha', 'ada', true);
    expect(convert).toHaveBeenCalledWith('alpha', 'bea', true);
    expect(convert).toHaveBeenCalledWith('beta', 'fay', true);
    expect(convert.mock.calls.every((c) => c[2] === true && c[3] === undefined)).toBe(true);
    expect(result).toHaveTextContent('Switched 2 agents.');
    expect(within(result).getByTestId('managed-switch-failures')).toHaveTextContent("bea wasn't switched. Skill folder is a link.");
  });

  it('switches nothing until asked', async () => {
    const convert = vi.spyOn(m(), 'convertAgent');
    render(<SwitchAgentsSettingsView />);
    await waitFor(() => expect(screen.getAllByTestId('managed-switch-row')).toHaveLength(5));
    fireEvent.click(box('ada'));
    expect(screen.getByTestId('managed-switch-run')).toBeDisabled();
    expect(convert).not.toHaveBeenCalled();
  });
});
