import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AgentInstructionsField, RemoteAgentInstructionsDraft, type RemoteInstructionsSource } from './RemoteAgentInstructions';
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

const target = { projectId: 'project', agentId: 'selected' };
const fullView = (content = 'Host original instructions') => ({ version: 1 as const, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64),
  provider: 'codex-cli', relative: 'AGENTS.md', scope: 'shared-project-root' as const, editable: true, content });
const ticket = { operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { content: 'Human proposal', provider: 'codex-cli', relative: 'AGENTS.md', scope: 'shared-project-root' as const } };
const receipt = { operation: ticket.operation, subject: target, state: 'settled' as const, applied: true, result: { saved: true as const } };
function controller() {
  const api = { read: vi.fn(async () => fullView()), review: vi.fn(async () => ticket), submit: vi.fn(async () => receipt), status: vi.fn(async () => receipt) };
  const dirty = vi.fn(), busy = vi.fn();
  return { api, dirty, busy, props: { host: 'original-host', target, generation: 'original-owner', connected: true, onDirty: dirty, onBusy: busy, api } };
}
it('the selected-host controller sends the original full review/proof once and confirms persistence only with a matching fresh read', async () => {
  const c = controller(); c.api.read.mockResolvedValueOnce(fullView()).mockResolvedValueOnce({ ...fullView('\uFEFFHuman proposal🙂'), revision: 'd'.repeat(64) });
  const proposed = { ...ticket, summary: { ...ticket.summary, content: '\uFEFFHuman proposal🙂' } }; c.api.review.mockResolvedValueOnce(proposed);
  render(<AgentInstructionsField {...c.props} />);
  expect(await screen.findByLabelText('Instructions')).toHaveValue('Host original instructions'); expect(c.api.review).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: '\uFEFFHuman proposal🙂' } });
  expect(c.dirty).toHaveBeenLastCalledWith(true); fireEvent.click(screen.getByRole('button', { name: 'Save instructions' }));
  await screen.findByText('The host applied the instructions change.');
  await waitFor(() => expect(c.dirty).toHaveBeenLastCalledWith(false));
  expect(screen.getByLabelText('Instructions')).toHaveValue('\uFEFFHuman proposal🙂');
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('original-host', { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), content: '\uFEFFHuman proposal🙂' });
  expect(c.api.submit).toHaveBeenCalledExactlyOnceWith('original-host', target, proposed); expect(c.api.read).toHaveBeenCalledTimes(2);
  expect(c.busy).toHaveBeenLastCalledWith(false);
});
it('preserves a draft after an uncertain submit, disables Save and reconciles only the original id with GET', async () => {
  const c = controller(); c.api.submit.mockRejectedValueOnce(new Error('PRIVATE_AMBIGUOUS_NATIVE_DETAIL'));
  render(<AgentInstructionsField {...c.props} />); await screen.findByLabelText('Instructions');
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Human proposal' } }); fireEvent.click(screen.getByRole('button', { name: 'Save instructions' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Check its original outcome');
  expect(screen.getByLabelText('Instructions')).toHaveValue('Human proposal'); expect(screen.getByRole('button', { name: 'Save instructions' })).toBeDisabled();
  expect(screen.queryByText(/PRIVATE_AMBIGUOUS_NATIVE_DETAIL/)).not.toBeInTheDocument();
  c.api.read.mockResolvedValueOnce({ ...fullView('Human proposal'), revision: 'd'.repeat(64) });
  fireEvent.click(screen.getByRole('button', { name: 'Check original instructions outcome' }));
  await screen.findByText('The host applied the instructions change.');
  expect(c.api.status).toHaveBeenCalledExactlyOnceWith('original-host', target, ticket.operation);
  expect(c.api.submit).toHaveBeenCalledTimes(1); expect(c.api.review).toHaveBeenCalledTimes(1);
});
it('keeps a refused draft until an explicit discard/read and never submits a rejected review', async () => {
  const c = controller(); c.api.review.mockRejectedValueOnce(new Error('agent_instructions_stale: PRIVATE_OLD_TEXT'));
  render(<AgentInstructionsField {...c.props} />); await screen.findByLabelText('Instructions');
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Keep custom text' } }); fireEvent.click(screen.getByRole('button', { name: 'Save instructions' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('changed on the host');
  expect(screen.getByLabelText('Instructions')).toHaveValue('Keep custom text'); expect(c.api.submit).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Save instructions' })).toBeDisabled();
  c.api.read.mockResolvedValueOnce({ ...fullView('Fresh host text'), revision: 'd'.repeat(64) });
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft and read current instructions' }));
  await waitFor(() => expect(screen.getByLabelText('Instructions')).toHaveValue('Fresh host text'));
  expect(c.api.review).toHaveBeenCalledTimes(1); expect(c.api.status).not.toHaveBeenCalled(); expect(c.dirty).toHaveBeenLastCalledWith(false);
});
it('retires an in-flight review with its selected host/agent and cannot submit or render its late result', async () => {
  const c = controller(); let release!: (value: typeof ticket) => void;
  c.api.review.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const view = render(<AgentInstructionsField {...c.props} />); await screen.findByLabelText('Instructions');
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Retired private draft' } }); fireEvent.click(screen.getByRole('button', { name: 'Save instructions' }));
  const nextTarget = { ...target, agentId: 'different' };
  c.api.read.mockResolvedValueOnce({ ...fullView('New selected file'), target: nextTarget });
  view.rerender(<AgentInstructionsField {...c.props} host="next-host" target={nextTarget} generation="next-owner" />);
  await waitFor(() => expect(screen.getByLabelText('Instructions')).toHaveValue('New selected file'));
  await act(async () => { release(ticket); });
  expect(c.api.submit).not.toHaveBeenCalled(); expect(c.api.status).not.toHaveBeenCalled();
  expect(screen.queryByDisplayValue('Retired private draft')).not.toBeInTheDocument(); expect(screen.queryByText('The host applied the instructions change.')).not.toBeInTheDocument();
});
it('discards an old read reply after equal-host renewal and removes private text immediately on disconnection', async () => {
  const c = controller(); let old!: (value: ReturnType<typeof fullView>) => void;
  c.api.read.mockImplementationOnce(() => new Promise(resolve => { old = resolve; }));
  const view = render(<AgentInstructionsField {...c.props} />);
  c.api.read.mockResolvedValueOnce(fullView('Fresh same-host read'));
  view.rerender(<AgentInstructionsField {...c.props} generation="renewed-epoch" />);
  await screen.findByLabelText('Instructions');
  await act(async () => { old(fullView('Retired original private reply')); });
  expect(screen.getByLabelText('Instructions')).toHaveValue('Fresh same-host read');
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'New private draft' } });
  view.rerender(<AgentInstructionsField {...c.props} generation="renewed-epoch" connected={false} />);
  expect(screen.queryByLabelText('Instructions')).not.toBeInTheDocument(); expect(screen.queryByDisplayValue('New private draft')).not.toBeInTheDocument(); expect(c.api.review).not.toHaveBeenCalled();
});
it('keeps uncertainty locked across an explicit fresh read and a failed status lookup without re-POST', async () => {
  const c = controller(); c.api.submit.mockResolvedValueOnce({ ...receipt, applied: null, result: undefined } as never);
  render(<AgentInstructionsField {...c.props} />); await screen.findByLabelText('Instructions');
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Human proposal' } }); fireEvent.click(screen.getByRole('button', { name: 'Save instructions' }));
  await screen.findByText('The host could not confirm the instructions change. It may or may not have been applied.');
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft and read current instructions' }));
  await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: 'Save instructions' })).toBeDisabled();
  c.api.status.mockRejectedValueOnce(new Error('retired original document'));
  // The read count above rises when read() is called. The button stays disabled until the read settles.
  const check = screen.getByRole('button', { name: 'Check original instructions outcome' });
  await waitFor(() => expect(check).toBeEnabled());
  fireEvent.click(check);
  expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was sent again');
  expect(c.api.review).toHaveBeenCalledTimes(1); expect(c.api.submit).toHaveBeenCalledTimes(1);
});
it.each(['unsupported', 'truncated', 'wrong-target'] as const)('hides edit controls for an %s host response, without local hooks or writes', async kind => {
  const c = controller();
  if (kind === 'unsupported') c.api.read.mockRejectedValueOnce(new Error('agent_instructions_not_supported_or_outcome_unknown'));
  else c.api.read.mockResolvedValueOnce({ ...fullView('PRIVATE_UNSUPPORTED_PREFIX'), ...(kind === 'truncated' ? { truncated: true } : { target: { ...target, agentId: 'other' } }) } as never);
  render(<AgentInstructionsField {...c.props} />);
  await screen.findByText(/Complete instructions are unavailable/);
  expect(screen.queryByLabelText('Instructions')).not.toBeInTheDocument(); expect(screen.queryByDisplayValue('PRIVATE_UNSUPPORTED_PREFIX')).not.toBeInTheDocument();
  expect(c.api.review).not.toHaveBeenCalled(); expect(c.api.submit).not.toHaveBeenCalled();
});
it('separates a real host running lock from a local pending/disabled state and preserves unsaved text', async () => {
  const c = controller(), view = render(<AgentInstructionsField {...c.props} />); await screen.findByLabelText('Instructions');
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Keep while other settings save' } });
  view.rerender(<AgentInstructionsField {...c.props} disabled />);
  expect(screen.getByLabelText('Instructions')).toHaveValue('Keep while other settings save'); expect(screen.getByLabelText('Instructions')).toBeDisabled();
  expect(screen.queryByText('The host currently locks instructions editing.')).not.toBeInTheDocument();
  c.api.read.mockResolvedValueOnce({ ...fullView(), editable: false, reason: 'agent_running' } as never);
  view.rerender(<AgentInstructionsField {...c.props} generation="host-lock-read" />);
  await screen.findByText('The host currently locks instructions editing.'); expect(c.api.review).not.toHaveBeenCalled();
});
it('never applies a late original status receipt or read to a new selection', async () => {
  const c = controller(); c.api.submit.mockRejectedValueOnce(new Error('uncertain'));
  const view = render(<AgentInstructionsField {...c.props} />); await screen.findByLabelText('Instructions');
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Human proposal' } }); fireEvent.click(screen.getByRole('button', { name: 'Save instructions' }));
  await screen.findByRole('alert');
  let release!: (value: typeof receipt) => void;
  c.api.status.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Check original instructions outcome' }));
  const next = { ...target, agentId: 'next' }; c.api.read.mockResolvedValueOnce({ ...fullView('Next selection file'), target: next });
  view.rerender(<AgentInstructionsField {...c.props} target={next} generation="next-selection" />);
  await waitFor(() => expect(screen.getByLabelText('Instructions')).toHaveValue('Next selection file'));
  await act(async () => { release(receipt); });
  expect(screen.getByLabelText('Instructions')).toHaveValue('Next selection file');
  expect(screen.queryByText('The host applied the instructions change.')).not.toBeInTheDocument();
  expect(c.api.read).toHaveBeenCalledTimes(2); expect(c.api.submit).toHaveBeenCalledTimes(1);
});
