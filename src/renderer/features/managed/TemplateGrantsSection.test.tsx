import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { TemplateGrantsSection, withTemplateRow } from './TemplateGrantsSection';
import { changeText } from './TemplatePushDialog';
import { builderSettings, copySeed, templateSeed } from '../../chrome/pages/NewManagedAgentSteps';

const msg = { action: 'agent.message' as const, target: { kind: 'connected' as const } };

describe('a template\'s Clubhouse permissions (#2971)', () => {
  it('a row set away from its default is kept; set back, it goes', () => {
    const row = { ...msg, mode: 'allow' as const, defaultMode: 'allow' as const, source: 'every_agent' as const, fixed: false };
    const off = withTemplateRow(undefined, row, 'off', 'allow');
    expect(off).toEqual([{ ...msg, mode: 'off' }]);
    expect(withTemplateRow(off, row, 'allow', 'allow')).toBeUndefined();
  });

  it('shows the defaults with the template\'s changes, and Approvals\' rows can\'t be changed here', () => {
    const onChange = vi.fn();
    render(<TemplateGrantsSection settings={{ orchestration: { orchestrate: true }, grants: [{ ...msg, mode: 'off' }] }} onChange={onChange} />);
    const message = screen.getByRole('radiogroup', { name: 'Send messages and files (Connected agents)' });
    expect(within(message).getByRole('radio', { name: 'Off' })).toBeChecked();
    expect(screen.getAllByText('From its template').length).toBeGreaterThan(0);
    const create = screen.getByRole('radiogroup', { name: 'Create agents (Its project)' });
    expect(within(create).getByRole('radio', { name: 'Allow' })).toBeDisabled();
    expect(screen.getAllByText('Follows Approvals.').length).toBe(2);

    fireEvent.click(within(message).getByRole('radio', { name: 'Allow' }));
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it('keeps the existing management Off then Ask first and Use default path', () => {
    const own = { action: 'connection.manage', target: { kind: 'self' } } as const;
    const row = { ...own, mode: 'ask', defaultMode: 'ask', source: 'every_agent', fixed: false } as const;
    const onChange = vi.fn();
    const { rerender } = render(<TemplateGrantsSection settings={{}} onChange={onChange} />);
    const hint = 'Follows Make and remove connections until you set it.';
    expect(screen.getAllByText(hint).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
    const group = () => within(screen.getByRole('radiogroup', { name: 'Make and remove connections (Itself)' }));
    expect(group().getByRole('radio', { name: 'Off' })).toBeEnabled();
    fireEvent.click(group().getByRole('radio', { name: 'Off' }));
    const off = withTemplateRow(undefined, row, 'off', 'ask');
    expect(onChange).toHaveBeenLastCalledWith(off);
    rerender(<TemplateGrantsSection settings={{ grants: off }} onChange={onChange} />);
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
    expect(screen.getAllByText(hint).length).toBeGreaterThan(0);
    fireEvent.click(group().getByRole('radio', { name: 'Ask first' }));
    const ask = withTemplateRow(off, row, 'ask', 'ask');
    expect(ask).toEqual([{ ...own, mode: 'ask' }]);
    expect(onChange).toHaveBeenLastCalledWith(ask);
    rerender(<TemplateGrantsSection settings={{ grants: ask }} onChange={onChange} />);
    expect(group().getByRole('radio', { name: 'Ask first' })).toBeChecked();
    expect(group().getByRole('radio', { name: 'Off' })).toBeEnabled();
    expect(screen.getAllByText(hint).length).toBeGreaterThan(0);
    const useDefault = screen.getByRole('button', { name: 'Use default' });
    expect(useDefault).toHaveAttribute('data-kind', 'quiet');
    fireEvent.click(useDefault);
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    rerender(<TemplateGrantsSection settings={{}} onChange={onChange} />);
    expect(screen.getAllByText(hint).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
    rerender(<TemplateGrantsSection settings={{ orchestration: { orchestrate: true } }} onChange={onChange} />);
    expect(screen.getAllByText(hint).length).toBeGreaterThan(0);
  });

  it('Use default removes only the explicit own Ask first and leaves other template rows', () => {
    const own = { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' } as const;
    const other = { ...msg, mode: 'ask' } as const;
    const onChange = vi.fn();
    const { rerender } = render(<TemplateGrantsSection settings={{ grants: [own, other] }} onChange={onChange} />);
    expect(screen.getAllByRole('button', { name: 'Use default' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Use default' }));
    expect(onChange).toHaveBeenLastCalledWith([other]);
    rerender(<TemplateGrantsSection settings={{ grants: [other] }} onChange={onChange} />);
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
    rerender(<TemplateGrantsSection settings={{ grants: [{ ...own, mode: 'allow' }, other] }} onChange={onChange} />);
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
  });

  it.each(['off', 'ask', 'allow'] as const)('keeps an explicit view %s and sends a stored-row null for Use default', mode => {
    const own = { action: 'connection.read', target: { kind: 'self' } } as const;
    const onChange = vi.fn();
    const { rerender } = render(<TemplateGrantsSection settings={{}} storedGrants={[]} onChange={onChange} />);
    const group = () => within(screen.getByRole('radiogroup', { name: 'View connections (Itself)' }));
    fireEvent.click(group().getByRole('radio', { name: mode === 'off' ? 'Off' : mode === 'ask' ? 'Ask first' : 'Allow' }));
    const explicit = [{ ...own, mode }];
    expect(onChange).toHaveBeenLastCalledWith(explicit);
    rerender(<TemplateGrantsSection settings={{ grants: explicit }} storedGrants={explicit} onChange={onChange} />);
    expect(screen.queryByText('Follows Make and remove connections until you set it.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use default' }));
    expect(onChange).toHaveBeenLastCalledWith([{ ...own, mode: null }]);
    rerender(<TemplateGrantsSection settings={{ grants: [{ ...own, mode: null }] }} storedGrants={explicit} onChange={onChange} />);
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
    expect(screen.getByText('Follows Make and remove connections until you set it.')).toBeInTheDocument();
    rerender(<TemplateGrantsSection settings={{ grants: explicit }} storedGrants={[]} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use default' }));
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it.each(['connection.manage', 'connection.read'] as const)('locks a template view only under an explicit wider view Allow: %s', action => {
    const onChange = vi.fn();
    render(<TemplateGrantsSection settings={{ grants: [{ action, target: { kind: 'any' }, mode: 'allow' }] }} onChange={onChange} />);
    const group = within(screen.getByRole('radiogroup', { name: 'View connections (Itself)' }));
    if (action === 'connection.read') expect(group.getByRole('radio', { name: 'Off' })).toBeDisabled();
    else {
      expect(group.getByRole('radio', { name: 'Off' })).toBeEnabled();
      fireEvent.click(group.getByRole('radio', { name: 'Off' }));
      expect(onChange).toHaveBeenLastCalledWith([{ action, target: { kind: 'any' }, mode: 'allow' }, { action: 'connection.read', target: { kind: 'self' }, mode: 'off' }]);
    }
  });

  it('the push dialog names the permission', () => {
    expect(changeText({ kind: 'setting', key: 'grants.agent.message@connected', from: 'Off', to: 'default', label: 'Clubhouse permission: Send messages and files (Connected agents)' }))
      .toBe('~ Clubhouse permission: Send messages and files (Connected agents) Off → default');
  });

  it('a template\'s and a copied agent\'s permissions go to the new agent', () => {
    const grants = [{ ...msg, mode: 'off' as const }, { action: 'connection.manage' as const, target: { kind: 'self' as const }, mode: 'ask' as const }, { action: 'connection.read' as const, target: { kind: 'self' as const }, mode: 'off' as const }];
    const seed = templateSeed({ id: 't', name: 'T', description: '', builtin: false, usedBy: 0, setup: { blocks: [], skills: [], mcps: [] }, settings: { grants } });
    const draft = { orchestrate: false, model: 'default', idleSleep: 'inherit' } as unknown as Parameters<typeof builderSettings>[0];
    expect(builderSettings(draft, seed, { orchestrator: 'claude-code', supportsPermissions: true, defaultAccess: 'ask', limit: 3 }).grants).toEqual(grants);
    const copied = copySeed({ agent: { id: 'a', name: 'A' } as never, setup: { blocks: [], skills: [], mcps: [] }, config: { grants } });
    expect(copied.settings.grants).toEqual(grants);
  });
});
