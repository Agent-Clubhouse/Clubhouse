import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RemoteAgentInstructionsDraft, type RemoteInstructionsSource } from './RemoteAgentInstructions';
const source: RemoteInstructionsSource = { revision: 'original-read', content: '\uFEFFCustom literal instructions\n', provider: 'codex-cli', relative: 'AGENTS.md', scope: 'agent-worktree', editable: true };

it('keeps the complete literal draft and emits one explicit save without treating its return as persistence', () => {
  const save = vi.fn(), dirty = vi.fn();
  render(<RemoteAgentInstructionsDraft source={source} scopeId="original-owner" active onDirty={dirty} onSave={save} />);
  expect(screen.getByLabelText('Instructions')).toHaveValue(source.content); expect(save).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: '\uFEFFHuman draft🙂\n' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save instructions' }));
  expect(save).toHaveBeenCalledExactlyOnceWith('\uFEFFHuman draft🙂\n', source.revision);
  expect(screen.getByText(/Unsaved instructions/)).toBeInTheDocument(); expect(dirty).toHaveBeenLastCalledWith(true);
});
it('retires drafts on original lifetime/read changes and clears private text on retirement', () => {
  const dirty = vi.fn(), save = vi.fn();
  const view = render(<RemoteAgentInstructionsDraft source={source} scopeId="old-owner" active onDirty={dirty} onSave={save} />);
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Retired draft' } });
  const next = { ...source, revision: 'new-read', content: 'New selected instructions' };
  view.rerender(<RemoteAgentInstructionsDraft source={next} scopeId="new-owner" active onDirty={dirty} onSave={save} />);
  expect(screen.getByLabelText('Instructions')).toHaveValue(next.content); expect(dirty).toHaveBeenLastCalledWith(false);
  view.rerender(<RemoteAgentInstructionsDraft source={next} scopeId="new-owner" active={false} onDirty={dirty} onSave={save} />);
  expect(screen.queryByLabelText('Instructions')).not.toBeInTheDocument(); expect(screen.queryByDisplayValue('Retired draft')).not.toBeInTheDocument(); expect(save).not.toHaveBeenCalled();
});
it('refuses an oversized multibyte draft without truncating or calling a write', () => {
  const save = vi.fn(), text = '🙂'.repeat(8193);
  render(<RemoteAgentInstructionsDraft source={source} scopeId="owner" active onDirty={vi.fn()} onSave={save} />);
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: text } });
  expect(screen.getByLabelText('Instructions')).toHaveValue(text);
  expect(screen.getByRole('button', { name: 'Save instructions' })).toBeDisabled(); expect(screen.getByRole('alert')).toHaveTextContent('has not been shortened');
  expect(save).not.toHaveBeenCalled();
});
it('discloses shared-root ownership and honors host locks and an in-flight operation', () => {
  const dirty = vi.fn(), save = vi.fn(), shared = { ...source, scope: 'shared-project-root' as const, editable: false };
  const view = render(<RemoteAgentInstructionsDraft source={shared} scopeId="owner" active onDirty={dirty} onSave={save} />);
  expect(screen.getByText(/shared project root/)).toBeInTheDocument(); expect(screen.getByLabelText('Instructions')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Never' } });
  expect(screen.getByLabelText('Instructions')).toHaveValue(source.content); expect(save).not.toHaveBeenCalled();
  view.rerender(<RemoteAgentInstructionsDraft source={source} scopeId="owner" active busy onDirty={dirty} onSave={save} />);
  expect(screen.getByLabelText('Instructions')).toBeDisabled(); expect(screen.getByRole('button', { name: 'Save instructions' })).toBeDisabled();
});
it('discards only its local draft and requires a fresh source to confirm a save', () => {
  const dirty = vi.fn(), save = vi.fn();
  render(<RemoteAgentInstructionsDraft source={source} scopeId="owner" active onDirty={dirty} onSave={save} />);
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Not saved' } });
  fireEvent.click(screen.getByRole('button', { name: 'Discard instructions' }));
  expect(screen.getByLabelText('Instructions')).toHaveValue(source.content); expect(dirty).toHaveBeenLastCalledWith(false); expect(save).not.toHaveBeenCalled();
});
