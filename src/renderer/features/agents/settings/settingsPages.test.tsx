/** The pages of local agent settings render from their props alone: no stores or bridge to fake (#4352). */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { AccessLevel } from '../../../../shared/agent-access';
import { NO_QUICK_DRAFT } from './quickDefaultsDraft';
import { QuickDefaultsPage } from './QuickDefaultsPage';
import type { QuickDefaultsSettings } from './useQuickDefaults';

const quick = (over: Partial<QuickDefaultsSettings> = {}): QuickDefaultsSettings => ({
  source: 'ready', value: NO_QUICK_DRAFT, dirty: false, saving: false, error: null, edit: vi.fn(), discard: vi.fn(),
  save: vi.fn(), readAttempt: 0, readAgain: vi.fn(), custom: false, customText: '', chooseModel: vi.fn(),
  defaultAccess: 'ask', ...over,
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
