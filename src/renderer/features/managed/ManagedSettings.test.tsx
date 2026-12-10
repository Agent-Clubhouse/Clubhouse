import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedPartConsumer, ManagedPartSummary, ManagedTemplate } from '../../../shared/managed-agents-types';
import { HELPER_ROUTING_LABELS } from '../../../shared/helper-routing';
import { HelpersSettingsView } from '../settings/HelpersSettingsView';
import { SmartSelectionSettingsView } from '../settings/SmartSelectionSettingsView';
import { OrchestrationSettingsView } from './OrchestrationSettingsView';
import { useUIStore } from '../../stores/uiStore';
import { PartLibraryView } from './PartLibraryView';
import { TemplatesSettingsView } from './TemplatesSettingsView';
import { changeText, noteText } from './TemplatePushDialog';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

const m = () => window.clubhouse.managed;

const consumer = (agentId: string, running = false): ManagedPartConsumer => ({
  projectPath: '/p', projectName: 'Clubhouse', agentId, agentName: agentId, color: 'indigo', running,
});

function part(id: string, over: Partial<ManagedPartSummary> = {}): ManagedPartSummary {
  return {
    id, kind: 'block', name: id, description: '', builtin: false, revision: 3, updatedAt: new Date().toISOString(), usedBy: [], templates: [], preview: '',
    ...over,
  };
}

function template(id: string, over: Partial<ManagedTemplate> = {}): ManagedTemplate & { usedBy: number } {
  return { id, name: id, description: '', builtin: false, setup: { blocks: [], skills: [], mcps: [] }, settings: {}, usedBy: 0, ...over };
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('Agent parts library page', () => {
  const parts = [
    part('coding', { name: 'Coding standards', usedBy: [consumer('ada'), consumer('scout'), consumer('lead'), consumer('qa')] }),
    part('identity', { name: 'Identity', builtin: true, usedBy: [consumer('ada')] }),
    part('fork', { name: 'Coding standards, ada', usedBy: [consumer('ada')], updatedBy: 'Dispatcher' }),
  ];

  it('lists parts and hides custom parts used by one agent until the switch is on', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: parts });
    render(<PartLibraryView kind="block" />);
    const rows = await screen.findAllByTestId('managed-library-row');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('Coding standards'), expect.stringContaining('Identity')]);
    expect(rows[0].textContent).toContain('Custom');
    expect(rows[1].textContent).toContain('Built-in');
    expect(within(rows[0]).getByLabelText('Used by 4 agents')).toBeTruthy();
    expect(screen.getByTestId('managed-library-hidden').textContent).toBe('1 hidden');
    expect(screen.getByText('Agent parts your agents use. Built-in parts update with Clubhouse.')).toBeTruthy();

    fireEvent.click(screen.getByRole('switch', { name: 'Show parts used by one agent' }));
    const all = screen.getAllByTestId('managed-library-row');
    expect(all).toHaveLength(3);
    expect(all[2].textContent).toContain('by Dispatcher');
    expect(screen.queryByTestId('managed-library-hidden')).toBeNull();
  });

  it('hides retired built-ins (D71)', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [...parts, part('pm', { name: 'Project manager', builtin: true, retired: true, usedBy: [consumer('ada'), consumer('lead')] })] });
    render(<PartLibraryView kind="block" />);
    const rows = await screen.findAllByTestId('managed-library-row');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('Coding standards'), expect.stringContaining('Identity')]);
    fireEvent.click(screen.getByRole('switch', { name: 'Show parts used by one agent' }));
    expect(screen.queryByText('Project manager')).toBeNull();
    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), { target: { value: 'builtin' } });
    expect(screen.getAllByTestId('managed-library-row').map((r) => r.textContent)).toEqual([expect.stringContaining('Identity')]);
  });

  it('shows the copy of a retired built-in even when one agent uses it, and says what it is (D99)', async () => {
    const copy = part('copy', { name: 'Project manager', fromRetiredBuiltin: true, description: 'Plans and tracks.', usedBy: [consumer('ada')] });
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [...parts, copy] });
    vi.spyOn(m(), 'getPart').mockResolvedValue({ ok: true, value: { ...copy, content: { kind: 'block', content: 'Plan the work.' } } } as never);
    render(<PartLibraryView kind="block" />);
    const rows = await screen.findAllByTestId('managed-library-row');
    const row = rows.find((r) => r.textContent?.includes('Project manager'))!;
    expect(row.textContent).toContain('Custom, from a retired built-in');
    expect(screen.getByTestId('managed-library-hidden').textContent).toBe('1 hidden');
    fireEvent.click(within(row).getByRole('button', { expanded: false }));
    expect((await screen.findByTestId('managed-part-retired-copy')).textContent).toBe('Your copy of a built-in Clubhouse no longer ships. Edit it like any of your parts.');
  });

  it('filters by source and search', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: parts });
    render(<PartLibraryView kind="block" />);
    await screen.findAllByTestId('managed-library-row');
    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), { target: { value: 'builtin' } });
    expect(screen.getAllByTestId('managed-library-row').map((r) => r.textContent)).toEqual([expect.stringContaining('Identity')]);
    fireEvent.change(screen.getByRole('combobox', { name: 'Source' }), { target: { value: 'all' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search instruction blocks' }), { target: { value: 'coding' } });
    expect(screen.getAllByTestId('managed-library-row')).toHaveLength(1);
  });

  it('opens a part with its text and who uses it, and offers only a copy for a built-in', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [...parts, part('core', { name: 'Core', builtin: true, usedBy: [consumer('lead', true)], templates: [{ id: 't1', name: 'Orchestrator' }] })] });
    vi.spyOn(m(), 'getPart').mockResolvedValue({ ok: true, value: { ...part('core', { builtin: true }), content: { kind: 'block', content: 'Be kind.' } } });
    render(<PartLibraryView kind="block" />);
    const row = (await screen.findAllByTestId('managed-library-row')).find((r) => r.textContent?.includes('Core'))!;
    fireEvent.click(within(row).getByRole('button', { expanded: false }));
    const detail = screen.getByTestId('managed-part-detail');
    expect((await within(detail).findByTestId('managed-part-text')).textContent).toBe('Be kind.');
    expect(within(detail).getByTestId('managed-part-consumers').textContent).toMatch(/lead.*Running.*Orchestrator.*Template/);
    expect(within(detail).queryByRole('button', { name: /^Edit/ })).toBeNull();
    expect(within(detail).queryByRole('button', { name: /^Delete/ })).toBeNull();
    expect(within(detail).getByRole('button', { name: 'Make your copy of Core' })).toBeTruthy();
  });

  it('says to set env values a part was stored with in the environment (D46)', async () => {
    const mcp = part('old', { kind: 'mcp', name: 'Old server', usedBy: [consumer('ada'), consumer('scout')], droppedEnvValues: ['MODE'] });
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: [mcp] });
    vi.spyOn(m(), 'getPart').mockResolvedValue({ ok: true, value: { ...mcp, content: { kind: 'mcp', serverKey: 'old', transport: 'stdio', command: 'old', envVars: ['MODE'] } } });
    render(<PartLibraryView kind="mcp" />);
    const [row] = await screen.findAllByTestId('managed-library-row');
    fireEvent.click(within(row).getByRole('button', { expanded: false }));
    const detail = screen.getByTestId('managed-part-detail');
    expect(within(detail).getByTestId('managed-part-dropped-env').textContent).toBe('Set MODE in your environment. Clubhouse no longer stores this value.');
  });

  it('deletes a part in use with the chosen outcome', async () => {
    vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: parts });
    vi.spyOn(m(), 'getPart').mockResolvedValue({ ok: true, value: { ...parts[0], content: { kind: 'block', content: 'x' } } });
    const del = vi.spyOn(m(), 'deletePart').mockResolvedValue({ ok: true, value: undefined });
    render(<PartLibraryView kind="block" />);
    const [row] = await screen.findAllByTestId('managed-library-row');
    fireEvent.click(within(row).getByRole('button', { expanded: false }));

    fireEvent.click(screen.getByRole('button', { name: 'Delete Coding standards' }));
    let dialog = screen.getByTestId('managed-delete-dialog');
    expect((within(dialog).getByRole('radio', { name: /Give each agent its own copy/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByTestId('managed-delete-confirm'));
    await waitFor(() => expect(del).toHaveBeenCalledWith('coding', 3, 'copy'));
    await waitFor(() => expect(screen.queryByTestId('managed-delete-dialog')).toBeNull());

    fireEvent.click(within(screen.getAllByTestId('managed-library-row')[0]).getByRole('button', { expanded: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Coding standards' }));
    dialog = screen.getByTestId('managed-delete-dialog');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Remove it from those agents/ }));
    fireEvent.click(within(dialog).getByTestId('managed-delete-confirm'));
    await waitFor(() => expect(del).toHaveBeenLastCalledWith('coding', 3, 'remove'));
  });

  /** The library with one part open, and main's "something changed" listener to reload it with. */
  const openLibrary = async () => {
    let changed: () => void = () => {};
    vi.spyOn(m(), 'onChanged').mockImplementation((cb) => { changed = cb; return () => {}; });
    const list = vi.spyOn(m(), 'listParts').mockResolvedValue({ ok: true, value: parts });
    vi.spyOn(m(), 'getPart').mockResolvedValue({ ok: true, value: { ...parts[0], content: { kind: 'block', content: 'x' } } });
    render(<PartLibraryView kind="block" />);
    const [row] = await screen.findAllByTestId('managed-library-row');
    fireEvent.click(within(row).getByRole('button', { expanded: false }));
    return { list, reload: (value: ManagedPartSummary[]) => { list.mockResolvedValue({ ok: true, value }); changed(); } };
  };
  const failure = (message?: string) => ({ ok: false, code: 'failed', message }) as never;

  it('names the copy a failed fork left, so it is checked before forking again (#5393)', async () => {
    const { reload } = await openLibrary();
    const fork = vi.spyOn(m(), 'forkPart').mockResolvedValue(failure());
    fireEvent.click(screen.getByRole('button', { name: 'Fork Coding standards' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
    reload([...parts, part('left', { name: 'Coding standards copy' })]);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The copy didn\'t finish, but Coding standards copy is in the library. Check it before you copy again.'));
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it('doesn\'t call a copy that was there before the fork its leftover (#5393)', async () => {
    const { reload } = await openLibrary();
    const earlier = part('earlier', { name: 'Coding standards copy' });
    reload([...parts, earlier]);
    await screen.findByText('Coding standards copy');
    vi.spyOn(m(), 'forkPart').mockResolvedValue(failure());
    fireEvent.click(screen.getByRole('button', { name: 'Fork Coding standards' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Try again.');
    reload([...parts, earlier, part('left', { name: 'Coding standards copy 2' })]);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Coding standards copy 2 is in the library'));
  });

  it('keeps what a part-way delete said, and offers no second delete once the part is gone (#5393)', async () => {
    const { reload } = await openLibrary();
    const message = 'Coding standards was deleted from the library, but the cleanup didn\'t finish.';
    const del = vi.spyOn(m(), 'deletePart').mockResolvedValue(failure(message));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Coding standards' }));
    const dialog = screen.getByTestId('managed-delete-dialog');
    fireEvent.click(within(dialog).getByTestId('managed-delete-confirm'));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(message);
    reload(parts.slice(1));
    await waitFor(() => expect(within(dialog).queryByTestId('managed-delete-confirm')).toBeNull());
    expect(within(dialog).getByRole('alert').textContent).toBe(message);
    // The footer's button; the title bar's X is named Close too.
    fireEvent.click(within(dialog).getByText('Close'));
    await waitFor(() => expect(screen.queryByTestId('managed-delete-dialog')).toBeNull());
    expect(del).toHaveBeenCalledTimes(1);
  });
});

describe('Templates page', () => {
  it('lists yours and built-in templates with their agent counts', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('mine', { name: 'Release lead', usedBy: 2 }), template('builtin-orch', { name: 'Orchestrator', builtin: true })] });
    const save = vi.spyOn(m(), 'saveTemplate').mockResolvedValue({ ok: true, value: template('copy', { name: 'Orchestrator copy' }) });
    render(<TemplatesSettingsView />);
    const yours = await screen.findByTestId('managed-templates-yours');
    expect(within(yours).getByText('Release lead')).toBeTruthy();
    expect(within(yours).getByText('2 agents')).toBeTruthy();
    const builtin = screen.getByTestId('managed-templates-builtin');
    expect(within(builtin).getByText('No agents')).toBeTruthy();
    fireEvent.click(within(builtin).getByRole('button', { name: 'Make your copy of Orchestrator' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ name: 'Orchestrator copy', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
  });

  it('leaves retired built-in templates out (D71)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [
      template('builtin-orch', { name: 'Orchestrator', builtin: true }),
      template('builtin-template-project-manager', { name: 'Project Manager', builtin: true, retired: true, usedBy: 3 }),
    ] });
    render(<TemplatesSettingsView />);
    const builtin = await screen.findByTestId('managed-templates-builtin');
    expect(within(builtin).getByText('Orchestrator')).toBeTruthy();
    expect(screen.queryByText('Project Manager')).toBeNull();
  });

  it('the template editor\'s Access and Helper access are separate fields, each with its own label (#2999)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('mine', { name: 'Release lead', settings: { orchestration: { orchestrate: true } } })] });
    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Release lead' }));
    const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    expect(screen.getByLabelText('Access')).not.toBe(screen.getByLabelText('Helper access'));
  });

  it('says when a template is the copy of a retired built-in (D99)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [
      template('copy', { name: 'Project Manager', fromRetiredBuiltin: 'builtin-template-project-manager', usedBy: 2 }),
    ] });
    render(<TemplatesSettingsView />);
    expect((await screen.findByTestId('managed-template-retired-copy')).textContent).toBe('Your copy of a built-in template Clubhouse no longer ships. Edit it like any of your templates.');
  });

  it('saving lists the changes and agents, and applies to the ticked agents only', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('mine', { name: 'Release lead', usedBy: 2, settings: { orchestration: { orchestrate: true, maxHelpers: 5 } } })] });
    const preview = vi.spyOn(m(), 'previewTemplatePush').mockResolvedValue({ ok: true, value: {
      changes: [
        { kind: 'add', part: 'skill', id: 's1', name: 'changelog-check' },
        { kind: 'remove', part: 'mcp', id: 'm1', name: 'Playwright' },
        { kind: 'setting', key: 'orchestration.maxHelpers', from: '5', to: '3' },
      ],
      targets: [
        { projectPath: '/p', agentId: 'ada', agentName: 'ada', color: 'indigo', running: false, applicable: 2, total: 3, note: 'already has no Playwright' },
        { projectPath: '/p', agentId: 'scout', agentName: 'scout', color: 'teal', running: true, applicable: 3, total: 3 },
      ],
    } });
    const push = vi.spyOn(m(), 'pushTemplate').mockResolvedValue({ ok: true, value: { failed: [] } });
    const save = vi.spyOn(m(), 'saveTemplate').mockResolvedValue({ ok: true, value: template('mine') });
    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Release lead' }));
    const max = screen.getByLabelText('Helpers at once');
    fireEvent.change(max, { target: { value: '3' } });
    fireEvent.blur(max);
    fireEvent.click(screen.getByTestId('managed-template-save'));

    const dialog = await screen.findByTestId('managed-template-push-dialog');
    const next = { setup: { blocks: [], skills: [], mcps: [] }, settings: { orchestration: { orchestrate: true, maxHelpers: 3 } } };
    expect(preview).toHaveBeenCalledWith('mine', next);
    expect(within(dialog).getByTestId('managed-template-changes').textContent).toBe('+ Skill changelog-check− MCP server Playwright~ Helpers at once 5 → 3');
    const targets = within(dialog).getByTestId('managed-template-targets');
    expect(targets.textContent).toContain('2 of 3 changes apply · already has no Playwright');
    expect(targets.textContent).toContain('3 of 3 changes apply · applies on restart');
    expect(within(dialog).getByTestId('managed-template-save-apply').textContent).toBe('Save and apply to 2');

    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Apply to ada' }));
    fireEvent.click(within(dialog).getByTestId('managed-template-save-apply'));
    await waitFor(() => expect(push).toHaveBeenCalledWith('mine', next, [{ projectPath: '/p', agentId: 'scout' }]));
    await waitFor(() => expect(save).toHaveBeenCalledWith({ id: 'mine', name: 'Release lead', description: '', ...next }));
    expect((await screen.findByTestId('managed-template-notice')).textContent).toBe('Saved Release lead and applied it to 1 agent.');
  });

  it('save template only saves without pushing, and failed pushes are reported', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('mine', { name: 'Release lead', usedBy: 1 })] });
    vi.spyOn(m(), 'previewTemplatePush').mockResolvedValue({ ok: true, value: {
      changes: [{ kind: 'setting', key: 'orchestration.orchestrate', from: 'unset', to: 'true' }],
      targets: [{ projectPath: '/p', agentId: 'ada', agentName: 'ada', color: 'indigo', running: false, applicable: 1, total: 1 }],
    } });
    const push = vi.spyOn(m(), 'pushTemplate').mockResolvedValue({ ok: true, value: { failed: [{ agentId: 'ada', message: 'Skill folder clash' }] } });
    const save = vi.spyOn(m(), 'saveTemplate').mockResolvedValue({ ok: true, value: template('mine') });
    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Release lead' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Orchestration' }));
    fireEvent.click(screen.getByTestId('managed-template-save'));
    let dialog = await screen.findByTestId('managed-template-push-dialog');
    expect(within(dialog).getByTestId('managed-template-changes').textContent).toBe('~ Orchestration unset → on');
    fireEvent.click(within(dialog).getByTestId('managed-template-save-only'));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(push).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Release lead' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Orchestration' }));
    fireEvent.click(screen.getByTestId('managed-template-save'));
    dialog = await screen.findByTestId('managed-template-push-dialog');
    fireEvent.click(within(dialog).getByTestId('managed-template-save-apply'));
    expect((await screen.findByTestId('managed-template-notice')).textContent).toBe("Saved Release lead. Couldn't apply it to ada (Skill folder clash).");
  });

  it('a template carries effort, helper selection, helper template, approvals, Dispatcher and auto-sleep, and sets only what it names (#2898)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('mine', { name: 'Release lead' }), template('qa', { name: 'QA helper' })] });
    vi.spyOn(m(), 'modelEfforts').mockResolvedValue({ ok: true, value: { default: ['low', 'high'] } });
    const save = vi.spyOn(m(), 'saveTemplate').mockResolvedValue({ ok: true, value: template('new') });
    useOrchestratorStore.setState({ allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code', capabilities: { permissions: true } }] as never });
    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByTestId('managed-template-new'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Lead' } });
    vi.spyOn(window.clubhouse.agent, 'getContextWindowOptions').mockResolvedValue({ configurable: true, kind: 'tier', label: 'Context', description: 'Catalog tier', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context' }], defaultTokens: null, maxTokens: null, costNote: '', applies: ['launch', 'resume'] });
    // Without a CLI there is no model or effort to set.
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'claude-code' } });
    await waitFor(() => expect((screen.getByLabelText('Effort') as HTMLSelectElement).disabled).toBe(false));
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
    fireEvent.change(await screen.findByLabelText('Context'), { target: { value: 'long_context' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Orchestration' }));
    fireEvent.change(screen.getByLabelText('Helper selection'), { target: { value: 'fixed' } });
    const helperTemplate = screen.getByLabelText('Helper template') as HTMLSelectElement;
    await waitFor(() => expect([...helperTemplate.options].map((o) => o.textContent)).toContain('QA helper'));
    fireEvent.change(helperTemplate, { target: { value: 'qa' } });
    fireEvent.change(screen.getByLabelText('Approvals'), { target: { value: 'ask-everything' } });
    fireEvent.click(screen.getByRole('switch', { name: 'Connect new agents to the Dispatcher' }));
    fireEvent.change(screen.getByLabelText('Auto-sleep'), { target: { value: '30' } });
    // Back to the app setting takes the key out again.
    fireEvent.change(screen.getByLabelText('Helper selection'), { target: { value: 'smart' } });
    fireEvent.click(screen.getByTestId('managed-template-save'));
    await waitFor(() => expect(save).toHaveBeenCalledWith({
      name: 'Lead', description: '', setup: { blocks: [], skills: [], mcps: [] },
      settings: {
        orchestrator: 'claude-code', effort: 'high', contextWindow: 'long_context', helperTemplateId: 'qa', idleSleep: 30,
        orchestration: { orchestrate: true, autoHelpers: true, control: 'ask-everything', connectToDispatcher: false },
      },
    }));
  });

  it('says what a pushed model change does to the effort (D81)', () => {
    expect(changeText({ kind: 'setting', key: 'effort', from: 'reset by the new model', to: 'high', followsModel: true })).toBe('~ Effort high goes with the new model');
    expect(changeText({ kind: 'setting', key: 'effort', from: 'reset by the new model', to: 'CLI default', followsModel: true })).toBe('~ Effort goes back to the CLI default with the new model');
    expect(changeText({ kind: 'setting', key: 'helperTemplateId', from: 'app default', to: 'QA helper' })).toBe('~ Helper template app default → QA helper');
  });

  it('names an Access change by its levels (#2761)', () => {
    expect(changeText({ kind: 'setting', key: 'access', from: 'Ask first', to: 'Auto' })).toBe('~ Access Ask first → Auto');
    expect(changeText({ kind: 'setting', key: 'orchestration.autoHelpers', from: 'Fixed', to: 'Smart' })).toBe('~ Smart routing Fixed → Smart');
    expect(noteText('access already Auto, orchestration.access already same, already has access-review'))
      .toBe('Access already Auto, Helper access already same, already has access-review');
  });

  it('a template sets an Access level, or leaves it to the Default access (#2761)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('old', { name: 'Old lead', settings: { orchestrator: 'claude-code', freeAgentMode: true } })] });
    const save = vi.spyOn(m(), 'saveTemplate').mockResolvedValue({ ok: true, value: template('new') });
    useOrchestratorStore.setState({ allOrchestrators: [
      { id: 'claude-code', displayName: 'Claude Code', capabilities: { permissions: true } },
      { id: 'other', displayName: 'Other CLI', capabilities: { permissions: false } },
    ] as never });
    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByTestId('managed-template-new'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Lead' } });
    const access = screen.getByLabelText('Access') as HTMLSelectElement;
    expect(access.value).toBe('');
    expect(screen.getByText('Not set, so an agent made from it starts at the Default access.')).toBeTruthy();
    expect([...access.options].map((o) => o.textContent)).toEqual(['Not set', 'Plan', 'Ask first', 'Auto-accept edits', 'Auto', 'Full access']);
    expect(screen.queryByText(/Free Agent/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'other' } });
    expect(access.disabled).toBe(true);
    expect(screen.getByText("Other CLI doesn't support it.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Runs on'), { target: { value: 'claude-code' } });
    fireEvent.change(access, { target: { value: 'auto' } });
    expect(screen.getByText('A check decides what needs your approval. It can be wrong.')).toBeTruthy();
    fireEvent.click(screen.getByTestId('managed-template-save'));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ settings: { orchestrator: 'claude-code', access: 'auto' } })));
  });

  it('a template saved with only Free Agent Mode shows its level, and a new level replaces the legacy flag', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('old', { name: 'Old lead', settings: { orchestrator: 'claude-code', freeAgentMode: true } })] });
    const save = vi.spyOn(m(), 'saveTemplate').mockResolvedValue({ ok: true, value: template('old') });
    vi.spyOn(m(), 'previewTemplatePush').mockResolvedValue({ ok: true, value: { changes: [], targets: [] } } as never);
    useOrchestratorStore.setState({ allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code', capabilities: { permissions: true } }] as never });
    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Old lead' }));
    const access = screen.getByLabelText('Access') as HTMLSelectElement;
    expect(access.value).toBe('auto');
    fireEvent.change(access, { target: { value: 'plan' } });
    fireEvent.click(screen.getByTestId('managed-template-save'));
    await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ settings: { orchestrator: 'claude-code', access: 'plan' } })));
  });

  it('deletes one of yours from its menu', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('mine', { name: 'Release lead' })] });
    const del = vi.spyOn(m(), 'deleteTemplate').mockResolvedValue({ ok: true, value: undefined });
    render(<TemplatesSettingsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'More for Release lead' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(del).toHaveBeenCalledWith('mine'));
  });
});

describe('Helpers page with managed agents', () => {
  beforeEach(() => {
    window.clubhouse.app.getHelperRouting = vi.fn(async () => ({ revision: 'r0.0', serverTime: '2026-11-01T00:00:00.000Z', labels: HELPER_ROUTING_LABELS, providers: {}, auto: { effective: false, source: 'default', scopes: { app: { value: false, editable: true } } } })) as never;
  });

  it('saves the default helper template, with Smart routing moved to its own page (#3186)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('builtin-template-helper', { name: 'Helper', builtin: true }), template('qa', { name: 'Quality Assurance', builtin: true })] });
    const set = vi.spyOn(m(), 'setDefaultHelperTemplate').mockResolvedValue({ ok: true, value: undefined });
    render(<HelpersSettingsView />);
    const select = await screen.findByTestId('helpers-default-template') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('builtin-template-helper'));
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(screen.getByText('Used when an orchestrator starts a helper without naming one. Helpers are always Clubhouse managed.')).toBeTruthy();
    fireEvent.change(select, { target: { value: 'qa' } });
    await waitFor(() => expect(set).toHaveBeenCalledWith('qa'));
    expect(select.value).toBe('qa');
    expect(screen.queryByTestId('helper-presets-auto')).toBeNull();
    expect(screen.queryByTestId('helper-presets-footer')).toBeNull();
  });

  it('opens Helpers or Smart routing from the Orchestration page (#3186)', () => {
    render(<OrchestrationSettingsView />);
    fireEvent.click(screen.getByTestId('managed-orchestration-open-smart-selection'));
    expect(useUIStore.getState().settingsSubPage).toBe('smart-selection');
    fireEvent.click(screen.getByTestId('managed-orchestration-open-helpers'));
    expect(useUIStore.getState().settingsSubPage).toBe('helpers');
  });

  it('shows Smart routing and the difficulty presets on its page (#3186)', async () => {
    render(<SmartSelectionSettingsView />);
    expect(screen.getByRole('heading', { name: 'Smart routing' })).toBeTruthy();
    expect(await screen.findByTestId('helper-presets-auto')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Smart routing and presets' })).toBeTruthy();
    expect(screen.getByTestId('helper-presets-footer').textContent).toBe('Smart routing balances plan use across your CLIs for orchestrators and built-in templates.');
  });

  it('offers no retired template for the default, but keeps one already chosen (D71)', async () => {
    const list = [
      template('builtin-template-helper', { name: 'Helper', builtin: true }),
      template('builtin-template-project-manager', { name: 'Project Manager', builtin: true, retired: true }),
    ];
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: list });
    const first = render(<HelpersSettingsView />);
    let select = await screen.findByTestId('helpers-default-template') as HTMLSelectElement;
    await waitFor(() => expect(select.disabled).toBe(false));
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['Helper']);
    first.unmount();

    vi.spyOn(m(), 'getDefaultHelperTemplate').mockResolvedValue({ ok: true, value: 'builtin-template-project-manager' });
    render(<HelpersSettingsView />);
    select = await screen.findByTestId('helpers-default-template') as HTMLSelectElement;
    await waitFor(() => expect(select.value).toBe('builtin-template-project-manager'));
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['Helper', 'Project Manager']);
  });

  it('lets orchestrators choose helper templates only when turned on, off by default (D31)', async () => {
    vi.spyOn(m(), 'listTemplates').mockResolvedValue({ ok: true, value: [template('builtin-template-helper', { name: 'Helper', builtin: true })] });
    const set = vi.spyOn(m(), 'setHelperTemplateChoice').mockResolvedValue({ ok: true, value: undefined });
    render(<HelpersSettingsView />);
    const toggle = await screen.findByRole('switch', { name: 'Let orchestrators choose helper templates' });
    await waitFor(() => expect(toggle.hasAttribute('disabled')).toBe(false));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('Every helper gets the default helper template. An orchestrator that names another template or changes parts is told to ask you.')).toBeTruthy();
    // Under the Default helper template select, in the Template section.
    const select = screen.getByTestId('helpers-default-template');
    expect(select.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(toggle);
    await waitFor(() => expect(set).toHaveBeenCalledWith(true));
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText('An orchestrator can name any template, and add or leave out parts, for one helper. Nothing it picks is saved.')).toBeTruthy();
  });

  it('puts the toggle back and says why when saving it fails', async () => {
    vi.spyOn(m(), 'getHelperTemplateChoice').mockResolvedValue({ ok: true, value: true });
    vi.spyOn(m(), 'setHelperTemplateChoice').mockResolvedValue({ ok: false, code: 'failed', message: 'disk full' });
    render(<HelpersSettingsView />);
    const toggle = await screen.findByRole('switch', { name: 'Let orchestrators choose helper templates' });
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(toggle);
    expect(await screen.findByTestId('helpers-template-choice-error')).toBeTruthy();
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

});
