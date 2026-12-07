/** The pages of local agent settings render from their props alone: no stores or bridge to fake (#4352). */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AccessLevel } from '../../../../shared/agent-access';
import { InstructionsPage } from './InstructionsPage';
import { LaunchWrapperSection } from './LaunchWrapperSection';
import { PermissionsPage } from './PermissionsPage';
import { NO_QUICK_DRAFT } from './quickDefaultsDraft';
import { QuickDefaultsPage } from './QuickDefaultsPage';
import type { InstructionsSettings } from './useInstructionsSettings';
import type { LaunchWrapperSettings } from './useLaunchWrapper';
import type { PermissionRulesSettings } from './usePermissionRules';
import type { QuickDefaultsSettings } from './useQuickDefaults';

const instructions = (over: Partial<InstructionsSettings> = {}): InstructionsSettings => ({
  source: 'ready', value: 'Saved text', dirty: false, saving: false, saveError: undefined, readError: null,
  edit: vi.fn(), discard: vi.fn(), save: vi.fn(), readAgain: vi.fn(), openFolder: vi.fn(), ...over,
});

const permissions = (over: Partial<PermissionRulesSettings> = {}): PermissionRulesSettings => ({
  source: 'ready', value: { allow: 'Edit', deny: '' }, dirty: false, saving: false, error: null,
  edit: vi.fn(), discard: vi.fn(), save: vi.fn(), ...over,
});

const quick = (over: Partial<QuickDefaultsSettings> = {}): QuickDefaultsSettings => ({
  source: 'ready', value: NO_QUICK_DRAFT, dirty: false, saving: false, error: null, edit: vi.fn(), discard: vi.fn(),
  save: vi.fn(), readAttempt: 0, readAgain: vi.fn(), custom: false, customText: '', chooseModel: vi.fn(),
  defaultAccess: 'ask', ...over,
});

const wrapper = (over: Partial<LaunchWrapperSettings> = {}): LaunchWrapperSettings => ({
  loaded: true,
  catalog: [{ id: 'search', name: 'Search', description: 'Searches', args: [{ name: '--root', description: 'Folder to search' }, { name: '--fast', description: 'Enable fast mode' }] }],
  ids: [], configs: {}, readError: false, writable: true, reload: vi.fn(), toggle: vi.fn(), setParameter: vi.fn(), idsStatus: undefined, configsStatus: undefined, ...over,
});

describe('InstructionsPage', () => {
  const page = (model: InstructionsSettings, disabled = false, ownFolder = true) => render(
    <InstructionsPage instructions={model} disabled={disabled} ownFolder={ownFolder} folderLabel="agents/falcon" />,
  );

  it('shows nothing while loading', () => {
    expect(page(instructions({ source: 'loading' })).container).toBeEmptyDOMElement();
  });

  it('passes edits on, and names the folder it writes', () => {
    const model = instructions();
    page(model);
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'New text' } });
    expect(model.edit).toHaveBeenCalledWith('New text');
    expect(screen.getByText('Written to the selected agent folder at')).toBeInTheDocument();
    expect(screen.getByText('agents/falcon')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open in Finder' }));
    expect(model.openFolder).toHaveBeenCalledOnce();
  });

  it('names the project root when the agent has no folder of its own', () => {
    page(instructions(), false, false);
    expect(screen.getByText('Written to the shared project root at')).toBeInTheDocument();
  });

  it('cannot be edited while disabled', () => {
    page(instructions(), true);
    expect(screen.getByLabelText('Instructions')).toBeDisabled();
  });

  it('shows a failed read and a refused save, each with a way to read again', () => {
    const model = instructions({ source: 'failed', readError: 'No access.', saveError: 'Instructions were not saved.' });
    page(model);
    expect(screen.getByText('Could not read instructions: No access.')).toBeInTheDocument();
    expect(screen.getByText('Instructions were not saved.')).toBeInTheDocument();
    expect(screen.getByLabelText('Instructions')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Read instructions again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Read current instructions' }));
    expect(model.readAgain).toHaveBeenCalledTimes(2);
  });
});

describe('PermissionsPage', () => {
  it('edits each list of rules', () => {
    const model = permissions({ error: 'Not saved.' });
    render(<PermissionsPage supported permissions={model} disabled={false} />);
    expect(screen.getByLabelText('Allowed tools, one per line')).toHaveValue('Edit');
    fireEvent.change(screen.getByLabelText('Denied tools, one per line'), { target: { value: 'WebFetch' } });
    expect(model.edit).toHaveBeenCalledWith({ deny: 'WebFetch' });
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved.');
  });

  it('offers no editor for unread rules or a CLI without them', () => {
    const { rerender, container } = render(<PermissionsPage supported permissions={permissions({ source: 'loading' })} disabled={false} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<PermissionsPage supported permissions={permissions({ source: 'failed' })} disabled={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Permission rules are unavailable.');
    expect(screen.queryByRole('textbox')).toBeNull();
    rerender(<PermissionsPage supported={false} permissions={permissions()} disabled={false} />);
    expect(screen.getByText(/not supported by this CLI/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});

describe('QuickDefaultsPage', () => {
  const page = (model: QuickDefaultsSettings, agentAccess: AccessLevel = 'ask') => render(
    <QuickDefaultsPage
      quick={model} agentName="falcon" agentAccess={agentAccess} providerId="claude-code" cliName="Claude Code"
      permissionsSupported models={[{ id: 'default', label: 'Default' }, { id: 'sonnet', label: 'Sonnet' }]} disabled={false}
    />,
  );
  const access = () => screen.getByLabelText('Quick agent access');

  it('passes model and text edits on', () => {
    const model = quick();
    page(model);
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'sonnet' } });
    expect(model.chooseModel).toHaveBeenCalledWith('sonnet');
    fireEvent.change(screen.getByLabelText('Extra instructions'), { target: { value: 'Be brief' } });
    expect(model.edit).toHaveBeenCalledWith({ systemPrompt: 'Be brief' });
    expect(screen.queryByLabelText('Custom quick agent model')).toBeNull();
    expect(screen.getByRole('option', { name: 'Custom...' })).toHaveValue('custom');
  });

  it('shows the custom text when the model is Custom', () => {
    const model = quick({ custom: true, customText: 'my-model' });
    page(model);
    expect(screen.getByLabelText('Custom quick agent model')).toHaveValue('my-model');
    fireEvent.change(screen.getByLabelText('Custom quick agent model'), { target: { value: 'other' } });
    expect(model.edit).toHaveBeenCalledWith({ custom: true, customModel: 'other' });
  });

  it('shows the app default when no level is saved, and says when one is', () => {
    const { unmount } = page(quick({ defaultAccess: 'plan' }));
    expect(access()).toHaveValue('plan');
    expect(screen.getByText("Not set, so quick agents start at the app's Default access. Reads and plans. Makes no changes.")).toBeInTheDocument();
    unmount();
    page(quick({ value: { ...NO_QUICK_DRAFT, access: 'full_access' }, defaultAccess: 'plan' }));
    expect(screen.getByText('Quick agents start at this level. Runs everything without asking.')).toBeInTheDocument();
  });

  it('reads a legacy on/off save against the agent level', () => {
    page(quick({ value: { ...NO_QUICK_DRAFT, freeAgentMode: true } }), 'full_access');
    expect(access()).toHaveValue('full_access');
  });

  it('offers a retry in place of the form after a failed read', () => {
    const model = quick({ source: 'failed' });
    page(model);
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Read defaults again' }));
    expect(model.readAgain).toHaveBeenCalledOnce();
  });
});

describe('LaunchWrapperSection', () => {
  it('shows the launch wrapper states as plain words', () => {
    render(<LaunchWrapperSection wrapper={wrapper()} disabled={false} />);
    const section = screen.getByTestId('agent-settings-launch-wrapper');
    expect(section).toHaveTextContent('Launch wrapper');
    expect(section).toHaveTextContent('Search');
    expect(section.querySelector('.uppercase')).toBeNull();
  });

  it('shows nothing before its read or without a catalog', () => {
    const { container, rerender } = render(<LaunchWrapperSection wrapper={wrapper({ loaded: false })} disabled={false} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<LaunchWrapperSection wrapper={wrapper({ catalog: [] })} disabled={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('toggles a server and sets its text and on/off parameters', () => {
    const model = wrapper({ ids: ['search'] });
    render(<LaunchWrapperSection wrapper={model} disabled={false} />);
    const server = screen.getByRole('checkbox', { name: 'Search' });
    expect(server).toBeChecked();
    fireEvent.click(server);
    expect(model.toggle).toHaveBeenCalledWith('search');
    fireEvent.click(screen.getByRole('button', { name: 'Parameters for Search' }));
    fireEvent.change(screen.getByPlaceholderText('Folder to search'), { target: { value: '/src' } });
    expect(model.setParameter).toHaveBeenCalledWith('search', '--root', '/src');
    fireEvent.click(screen.getByRole('checkbox', { name: 'fast' }));
    expect(model.setParameter).toHaveBeenCalledWith('search', '--fast', 'true');
  });

  it('shows the line for a failed save', () => {
    render(<LaunchWrapperSection wrapper={wrapper({ idsStatus: { pending: false, failed: true, text: 'Not saved.' } })} disabled={false} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Not saved.');
  });
});
