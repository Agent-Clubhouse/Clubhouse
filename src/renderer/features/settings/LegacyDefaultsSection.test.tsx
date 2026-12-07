/** #5113: a failed refresh, import or copy says what is true now. */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegacyChange, LegacyCopyPreview, LegacyDefaultsSummary, LegacyImportPreview } from '../../../shared/legacy-defaults-types';
import { LegacyDefaultsSection, type PluginItemControls } from './LegacyDefaultsSection';

const SUMMARY: LegacyDefaultsSummary = {
  hasValues: true, instructions: 'Default instructions', pluginInstructions: [], permissions: { allow: [], deny: [] },
  mcpServers: [], mcpJsonValid: true, mcpJson: '', commands: {}, inheritingMcp: [], pluginsWithParts: [],
  plainAgents: [{ id: 'a1', name: 'scout', cli: 'Claude Code' }, { id: 'a2', name: 'pilot', cli: 'Claude Code' }],
};
const NOTHING: LegacyDefaultsSummary = { ...SUMMARY, hasValues: false, instructions: '', plainAgents: [] };
const PLUGINS: PluginItemControls = { breakdown: null, orphanedPluginIds: [], renderItem: () => null };

const refused = () => new Error('Error invoking remote method \'legacy-defaults:x\': Error: the host stopped answering');

type Status = 'new' | 'in_library';
const parts = (block: Status, mcp: Status): LegacyImportPreview => ({
  parts: [{ kind: 'block', name: 'app instructions', status: block }, { kind: 'mcp', name: 'docs', status: mcp }],
  notes: [],
});

const change = (item: LegacyChange['item'], target: string, action: LegacyChange['action']): LegacyChange =>
  ({ item, target, action, detail: `${target} is ${action}` });
const copy = (agentName: string, instructions: LegacyChange['action'], build: LegacyChange['action']): LegacyCopyPreview => ({
  agentName, cli: 'Claude Code', blocked: null,
  changes: [change('instructions', 'CLAUDE.md', instructions), change('buildCommand', 'Build command', build)],
});

const api = () => window.clubhouse.legacyDefaults;

beforeEach(() => {
  api().describe = vi.fn().mockResolvedValue(SUMMARY);
  api().previewImport = vi.fn().mockResolvedValue(parts('new', 'new'));
  api().importAsParts = vi.fn().mockRejectedValue(refused());
  api().previewCopy = vi.fn(async (_p: string, id: string) => copy(id === 'a2' ? 'pilot' : 'scout', 'write', 'set'));
  api().copyIntoAgent = vi.fn().mockRejectedValue(refused());
});

const section = (reloadKey = 0) => <LegacyDefaultsSection projectPath="/project" plugins={PLUGINS} reloadKey={reloadKey} />;

async function open(which: 'import' | 'copy') {
  render(section());
  const button = await screen.findByTestId(`legacy-${which}-open`);
  await act(async () => { fireEvent.click(button); });
  return screen.getByTestId(`legacy-${which}-dialog`);
}

const confirm = async (which: 'import' | 'copy') => {
  await act(async () => { fireEvent.click(screen.getByTestId(`legacy-${which}-confirm`)); });
};

describe('a failed refresh', () => {
  it('is shown beside the old values, and Try again clears it', async () => {
    const view = render(section());
    await screen.findByText('Default instructions');
    api().describe = vi.fn().mockRejectedValueOnce(refused()).mockResolvedValue({ ...SUMMARY, instructions: 'Newer instructions' });
    await act(async () => { view.rerender(section(1)); });

    expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t refresh this project\'s legacy defaults, so this may be out of date. the host stopped answering');
    expect(screen.getByText('Default instructions')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Newer instructions')).toBeInTheDocument();
  });

  it('is shown even when the last read had nothing to show', async () => {
    api().describe = vi.fn().mockResolvedValueOnce(NOTHING).mockRejectedValue(refused());
    const view = render(section());
    await act(async () => {});
    expect(screen.queryByTestId('legacy-defaults-section')).toBeNull();
    await act(async () => { view.rerender(section(1)); });
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t refresh');
  });
});

describe('a failed import', () => {
  it.each([
    ['nothing', parts('new', 'new'), 'Nothing was imported.', false],
    ['some of it', parts('in_library', 'new'), 'Some of it was imported: app instructions. Not imported: docs.', false],
    ['everything', parts('in_library', 'in_library'), 'Everything was imported.', true],
    ['an unclear amount', { parts: [], notes: [] }, 'Couldn\'t tell what was imported.', false],
  ])('reads again and says %s is done', async (_case, now, text, complete) => {
    await importSays(now, text, complete);
  });

  /** The first part of the new list, renamed. */
  const renamed = (name: string, block: Status = 'in_library', mcp: Status = 'in_library'): LegacyImportPreview => {
    const list = parts(block, mcp);
    return { ...list, parts: [{ ...list.parts[0], name }, list.parts[1]] };
  };

  it('counts a part made under a numbered name, because the planned one was taken', async () => {
    await importSays(renamed('app instructions 2'), 'Everything was imported.', true);
  });

  it.each([
    ['a different part', renamed('other instructions')],
    ['a longer name that is not a number', renamed('app instructions copy')],
    ['a numbered name on a part that was not made', renamed('app instructions 2', 'new', 'new')],
  ])('can\'t tell when the new list holds %s', async (_case, now) => {
    await importSays(now, 'Couldn\'t tell what was imported.', false);
  });

  it('allows no number on a part that was already in the library', async () => {
    const before = parts('in_library', 'new');
    api().previewImport = vi.fn().mockResolvedValueOnce(before).mockResolvedValue(renamed('app instructions 2'));
    const dialog = await open('import');
    await confirm('import');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Couldn\'t tell what was imported.');
  });

  async function importSays(now: LegacyImportPreview, text: string, complete: boolean) {
    api().previewImport = vi.fn().mockResolvedValueOnce(parts('new', 'new')).mockResolvedValue(now);
    const dialog = await open('import');
    await confirm('import');

    expect(within(dialog).getByRole('alert')).toHaveTextContent('the host stopped answering');
    expect(within(dialog).getByRole('status')).toHaveTextContent(text);
    expect(api().previewImport).toHaveBeenCalledTimes(2);
    expect(api().describe).toHaveBeenCalledTimes(2);
    expect(api().importAsParts).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Done' }) !== null).toBe(complete);
    expect(screen.queryByTestId('legacy-import-confirm') === null).toBe(complete);
  }

  it('keeps Import off until the new list arrives', async () => {
    let arrive = (_: LegacyImportPreview) => {};
    api().previewImport = vi.fn().mockResolvedValueOnce(parts('new', 'new'))
      .mockReturnValue(new Promise<LegacyImportPreview>((resolve) => { arrive = resolve; }));
    const dialog = await open('import');
    await confirm('import');
    expect(screen.getByTestId('legacy-import-confirm')).toBeDisabled();
    expect(dialog).toHaveTextContent('Checking what was imported…');
    expect(within(dialog).queryByText('docs')).toBeNull();

    await act(async () => { arrive(parts('new', 'new')); });
    expect(screen.getByTestId('legacy-import-confirm')).toBeEnabled();
    await confirm('import');
    expect(api().importAsParts).toHaveBeenCalledTimes(2);
  });

  it('leaves Import off when it can\'t check', async () => {
    api().previewImport = vi.fn().mockResolvedValueOnce(parts('new', 'new')).mockRejectedValue(refused());
    const dialog = await open('import');
    await confirm('import');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Couldn\'t check what was imported. Close this and open it again');
    expect(screen.getByTestId('legacy-import-confirm')).toBeDisabled();
  });
});

describe('a failed copy', () => {
  it.each([
    ['nothing', copy('scout', 'write', 'set'), 'Nothing was copied into scout.', false],
    ['some of it', copy('scout', 'unchanged', 'set'), 'Some of it was copied into scout: CLAUDE.md. Not copied: Build command.', false],
    ['everything', copy('scout', 'unchanged', 'unchanged'), 'Everything was copied into scout.', true],
    ['an unclear amount', copy('scout', 'skip', 'unchanged'), 'Couldn\'t tell everything that was copied into scout.', false],
  ])('reads again and says %s is done', async (_case, now, text, complete) => {
    api().previewCopy = vi.fn().mockResolvedValueOnce(copy('scout', 'write', 'set')).mockResolvedValue(now);
    const dialog = await open('copy');
    await confirm('copy');

    expect(within(dialog).getByRole('alert')).toHaveTextContent('the host stopped answering');
    expect(within(dialog).getByRole('status')).toHaveTextContent(text);
    expect(api().previewCopy).toHaveBeenCalledTimes(2);
    expect(api().describe).toHaveBeenCalledTimes(2);
    expect(api().copyIntoAgent).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Done' }) !== null).toBe(complete);
    expect(screen.queryByTestId('legacy-copy-confirm') === null).toBe(complete);
  });

  it.each([
    // What main sends for a blocked agent.
    ['with no changes', []],
    // The block alone decides, whatever the changes would read as.
    ['even if its changes read as done', copy('scout', 'unchanged', 'unchanged').changes],
  ])('can\'t tell once the agent is blocked, %s', async (_case, changes) => {
    const blocked: LegacyCopyPreview = { agentName: 'scout', cli: 'Claude Code', blocked: 'It\'s still being created.', changes };
    api().previewCopy = vi.fn().mockResolvedValueOnce(copy('scout', 'write', 'set')).mockResolvedValue(blocked);
    const dialog = await open('copy');
    await confirm('copy');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Couldn\'t tell everything that was copied into scout.');
    expect(dialog).toHaveTextContent('It\'s still being created.');
    expect(screen.getByTestId('legacy-copy-confirm')).toBeDisabled();
  });

  it.each(['fails', 'succeeds'])('keeps the agent select off while a copy that %s runs', async (ending) => {
    let settle = () => {};
    api().copyIntoAgent = vi.fn(() => new Promise<LegacyCopyPreview>((resolve, reject) => {
      settle = () => (ending === 'fails' ? reject(refused()) : resolve(copy('scout', 'write', 'set')));
    }));
    const dialog = await open('copy');
    expect(within(dialog).getByLabelText('Agent')).toBeEnabled();
    await confirm('copy');
    expect(within(dialog).getByLabelText('Agent')).toBeDisabled();
    await act(async () => { settle(); });
    // A successful copy replaces the choice with what was done.
    if (ending === 'fails') expect(within(dialog).getByLabelText('Agent')).toBeEnabled();
    else expect(dialog).toHaveTextContent('Copied into scout.');
  });

  it('leaves Copy off when it can\'t check', async () => {
    api().previewCopy = vi.fn().mockResolvedValueOnce(copy('scout', 'write', 'set')).mockRejectedValue(refused());
    const dialog = await open('copy');
    await confirm('copy');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Couldn\'t check what was copied. Close this and open it again');
    expect(screen.getByTestId('legacy-copy-confirm')).toBeDisabled();
  });

  it('is not reported when only the refresh after a good copy fails', async () => {
    api().describe = vi.fn().mockResolvedValueOnce(SUMMARY).mockRejectedValue(refused());
    api().copyIntoAgent = vi.fn().mockResolvedValue(copy('scout', 'write', 'set'));
    const dialog = await open('copy');
    await confirm('copy');
    expect(dialog).toHaveTextContent('Copied into scout.');
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t refresh');
  });

  // The select is off during a copy; these drive the change directly to hold the backstop behind it.
  it.each(['fails', 'succeeds'])('that %s after another agent is selected is ignored', async (ending) => {
    let settle = () => {};
    api().copyIntoAgent = vi.fn(() => new Promise<LegacyCopyPreview>((resolve, reject) => {
      settle = () => (ending === 'fails' ? reject(refused()) : resolve(copy('scout', 'write', 'set')));
    }));
    const dialog = await open('copy');
    await confirm('copy');
    await act(async () => { fireEvent.change(within(dialog).getByLabelText('Agent'), { target: { value: 'a2' } }); });
    await act(async () => { settle(); });

    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).queryByRole('status')).toBeNull();
    expect(dialog).not.toHaveTextContent('Copied into scout');
    expect(dialog).toHaveTextContent('What changes in pilot\'s folder');
    expect(screen.getByTestId('legacy-copy-confirm')).toBeEnabled();
    expect(api().previewCopy).toHaveBeenCalledTimes(2);
    expect(api().describe).toHaveBeenCalledTimes(2);
  });
});
