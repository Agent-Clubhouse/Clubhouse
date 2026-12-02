import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AgentProviderSkillsField, ProviderSkillsInventoryField, RemoteAgentProviderSkillsDraft, type RemoteProviderSkillsSource } from './RemoteAgentProviderSkills';
const source: RemoteProviderSkillsSource = { revision: 'original-read', content: '\uFEFFCustom literal skills\n', provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'agent-worktree', editable: true };

it('keeps the complete literal draft and emits one explicit save without treating its return as persistence', () => {
  const save = vi.fn(), dirty = vi.fn();
  render(<RemoteAgentProviderSkillsDraft source={source} scopeId="original-owner" active onDirty={dirty} onSave={save} />);
  expect(screen.getByLabelText('Skill file')).toHaveValue(source.content); expect(save).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: '\uFEFFHuman draft🙂\n' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
  expect(save).toHaveBeenCalledExactlyOnceWith('\uFEFFHuman draft🙂\n', source.revision);
  expect(screen.getByText(/Unsaved skills/)).toBeInTheDocument(); expect(dirty).toHaveBeenLastCalledWith(true);
});
it('retires drafts on original lifetime/read changes and clears private text on retirement', () => {
  const dirty = vi.fn(), save = vi.fn();
  const view = render(<RemoteAgentProviderSkillsDraft source={source} scopeId="old-owner" active onDirty={dirty} onSave={save} />);
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Retired draft' } });
  const next = { ...source, revision: 'new-read', content: 'New selected skills' };
  view.rerender(<RemoteAgentProviderSkillsDraft source={next} scopeId="new-owner" active onDirty={dirty} onSave={save} />);
  expect(screen.getByLabelText('Skill file')).toHaveValue(next.content); expect(dirty).toHaveBeenLastCalledWith(false);
  view.rerender(<RemoteAgentProviderSkillsDraft source={next} scopeId="new-owner" active={false} onDirty={dirty} onSave={save} />);
  expect(screen.queryByLabelText('Skill file')).not.toBeInTheDocument(); expect(screen.queryByDisplayValue('Retired draft')).not.toBeInTheDocument(); expect(save).not.toHaveBeenCalled();
});
it('refuses an oversized multibyte draft without truncating or calling a write', () => {
  const save = vi.fn(), text = '🙂'.repeat(8193);
  render(<RemoteAgentProviderSkillsDraft source={source} scopeId="owner" active onDirty={vi.fn()} onSave={save} />);
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: text } });
  expect(screen.getByLabelText('Skill file')).toHaveValue(text);
  expect(screen.getByRole('button', { name: 'Save skills' })).toBeDisabled(); expect(screen.getByRole('alert')).toHaveTextContent('has not been shortened');
  expect(save).not.toHaveBeenCalled();
});
it('discloses shared-root ownership and honors host locks and an in-flight operation', () => {
  const dirty = vi.fn(), save = vi.fn(), shared = { ...source, scope: 'shared-project-root' as const, editable: false };
  const view = render(<RemoteAgentProviderSkillsDraft source={shared} scopeId="owner" active onDirty={dirty} onSave={save} />);
  expect(screen.getByText(/shared project root/)).toBeInTheDocument(); expect(screen.getByLabelText('Skill file')).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Never' } });
  expect(screen.getByLabelText('Skill file')).toHaveValue(source.content); expect(save).not.toHaveBeenCalled();
  view.rerender(<RemoteAgentProviderSkillsDraft source={source} scopeId="owner" active busy onDirty={dirty} onSave={save} />);
  expect(screen.getByLabelText('Skill file')).toBeDisabled(); expect(screen.getByRole('button', { name: 'Save skills' })).toBeDisabled();
});
it('discards only its local draft and requires a fresh source to confirm a save', () => {
  const dirty = vi.fn(), save = vi.fn();
  render(<RemoteAgentProviderSkillsDraft source={source} scopeId="owner" active onDirty={dirty} onSave={save} />);
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Not saved' } });
  fireEvent.click(screen.getByRole('button', { name: 'Discard skills' }));
  expect(screen.getByLabelText('Skill file')).toHaveValue(source.content); expect(dirty).toHaveBeenLastCalledWith(false); expect(save).not.toHaveBeenCalled();
});

const target = { projectId: 'project', agentId: 'selected', name: 'review' };
const fullView = (content = 'Host original skills') => ({ version: 1 as const, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64),
  provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'shared-project-root' as const, editable: true, content });
const ticket = { operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { content: 'Human proposal', provider: 'codex-cli', relative: '.agents/skills/review/SKILL.md', scope: 'shared-project-root' as const } };
const receipt = { operation: ticket.operation, subject: target, state: 'settled' as const, applied: true, result: { saved: true as const } };
const inventory = { version: 1, target: { projectId: target.projectId, agentId: target.agentId }, provider: 'codex-cli', relative: '.agents/skills', scope: 'agent-worktree',
  rows: [{ name: 'review', managed: false }, { name: 'managed-entry', managed: true }], total: 2, omitted: 0 };
function controller() {
  const api = { read: vi.fn(async () => fullView()), review: vi.fn(async () => ticket), submit: vi.fn(async () => receipt), status: vi.fn(async () => receipt) };
  const dirty = vi.fn(), busy = vi.fn();
  return { api, dirty, busy, props: { host: 'original-host', target, generation: 'original-owner', connected: true, onDirty: dirty, onBusy: busy, api } };
}
it('the selected-host controller sends the original full review/proof once and confirms persistence only with a matching fresh read', async () => {
  const c = controller(); c.api.read.mockResolvedValueOnce(fullView()).mockResolvedValueOnce({ ...fullView('\uFEFFHuman proposal🙂'), revision: 'd'.repeat(64) });
  const proposed = { ...ticket, summary: { ...ticket.summary, content: '\uFEFFHuman proposal🙂' } }; c.api.review.mockResolvedValueOnce(proposed);
  render(<AgentProviderSkillsField {...c.props} />);
  expect(screen.getByRole('heading', { name: 'Skill file on the host' })).toBeInTheDocument();
  expect(await screen.findByLabelText('Skill file')).toHaveValue('Host original skills'); expect(c.api.review).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: '\uFEFFHuman proposal🙂' } });
  expect(c.dirty).toHaveBeenLastCalledWith(true); fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
  await screen.findByText('The host applied the skills change.');
  await waitFor(() => expect(c.dirty).toHaveBeenLastCalledWith(false));
  expect(screen.getByLabelText('Skill file')).toHaveValue('\uFEFFHuman proposal🙂');
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('original-host', { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), content: '\uFEFFHuman proposal🙂' });
  expect(c.api.submit).toHaveBeenCalledExactlyOnceWith('original-host', target, proposed); expect(c.api.read).toHaveBeenCalledTimes(2);
  expect(c.busy).toHaveBeenLastCalledWith(false);
});
it('preserves a draft after an uncertain submit, disables Save and reconciles only the original id with GET', async () => {
  const c = controller(); c.api.submit.mockRejectedValueOnce(new Error('PRIVATE_AMBIGUOUS_NATIVE_DETAIL'));
  render(<AgentProviderSkillsField {...c.props} />); await screen.findByLabelText('Skill file');
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Human proposal' } }); fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Check its original outcome');
  expect(screen.getByLabelText('Skill file')).toHaveValue('Human proposal'); expect(screen.getByRole('button', { name: 'Save skills' })).toBeDisabled();
  expect(screen.queryByText(/PRIVATE_AMBIGUOUS_NATIVE_DETAIL/)).not.toBeInTheDocument();
  c.api.read.mockResolvedValueOnce({ ...fullView('Human proposal'), revision: 'd'.repeat(64) });
  fireEvent.click(screen.getByRole('button', { name: 'Check original skills outcome' }));
  await screen.findByText('The host applied the skills change.');
  expect(c.api.status).toHaveBeenCalledExactlyOnceWith('original-host', target, ticket.operation);
  expect(c.api.submit).toHaveBeenCalledTimes(1); expect(c.api.review).toHaveBeenCalledTimes(1);
});
it('keeps a refused draft until an explicit discard/read and never submits a rejected review', async () => {
  const c = controller(); c.api.review.mockRejectedValueOnce(new Error('agent_provider_skills_stale: PRIVATE_OLD_TEXT'));
  render(<AgentProviderSkillsField {...c.props} />); await screen.findByLabelText('Skill file');
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Keep custom text' } }); fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('changed on the host');
  expect(screen.getByLabelText('Skill file')).toHaveValue('Keep custom text'); expect(c.api.submit).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Save skills' })).toBeDisabled();
  c.api.read.mockResolvedValueOnce({ ...fullView('Fresh host text'), revision: 'd'.repeat(64) });
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft and read current skills' }));
  await waitFor(() => expect(screen.getByLabelText('Skill file')).toHaveValue('Fresh host text'));
  expect(c.api.review).toHaveBeenCalledTimes(1); expect(c.api.status).not.toHaveBeenCalled(); expect(c.dirty).toHaveBeenLastCalledWith(false);
});
it('retires an in-flight review with its selected host/agent and cannot submit or render its late result', async () => {
  const c = controller(); let release!: (value: typeof ticket) => void;
  c.api.review.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const view = render(<AgentProviderSkillsField {...c.props} />); await screen.findByLabelText('Skill file');
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Retired private draft' } }); fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
  const nextTarget = { ...target, agentId: 'different' };
  c.api.read.mockResolvedValueOnce({ ...fullView('New selected file'), target: nextTarget });
  view.rerender(<AgentProviderSkillsField {...c.props} host="next-host" target={nextTarget} generation="next-owner" />);
  await waitFor(() => expect(screen.getByLabelText('Skill file')).toHaveValue('New selected file'));
  await act(async () => { release(ticket); });
  expect(c.api.submit).not.toHaveBeenCalled(); expect(c.api.status).not.toHaveBeenCalled();
  expect(screen.queryByDisplayValue('Retired private draft')).not.toBeInTheDocument(); expect(screen.queryByText('The host applied the skills change.')).not.toBeInTheDocument();
});
it('discards an old read reply after equal-host renewal and removes private text immediately on disconnection', async () => {
  const c = controller(); let old!: (value: ReturnType<typeof fullView>) => void;
  c.api.read.mockImplementationOnce(() => new Promise(resolve => { old = resolve; }));
  const view = render(<AgentProviderSkillsField {...c.props} />);
  c.api.read.mockResolvedValueOnce(fullView('Fresh same-host read'));
  view.rerender(<AgentProviderSkillsField {...c.props} generation="renewed-epoch" />);
  await screen.findByLabelText('Skill file');
  await act(async () => { old(fullView('Retired original private reply')); });
  expect(screen.getByLabelText('Skill file')).toHaveValue('Fresh same-host read');
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'New private draft' } });
  view.rerender(<AgentProviderSkillsField {...c.props} generation="renewed-epoch" connected={false} />);
  expect(screen.queryByLabelText('Skill file')).not.toBeInTheDocument(); expect(screen.queryByDisplayValue('New private draft')).not.toBeInTheDocument(); expect(c.api.review).not.toHaveBeenCalled();
});
it('keeps uncertainty locked across an explicit fresh read and a failed status lookup without re-POST', async () => {
  const c = controller(); c.api.submit.mockResolvedValueOnce({ ...receipt, applied: null, result: undefined } as never);
  render(<AgentProviderSkillsField {...c.props} />); await screen.findByLabelText('Skill file');
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Human proposal' } }); fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
  await screen.findByText('The host could not confirm the skills change. It may or may not have been applied.');
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft and read current skills' }));
  await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: 'Save skills' })).toBeDisabled();
  c.api.status.mockRejectedValueOnce(new Error('retired original document'));
  fireEvent.click(screen.getByRole('button', { name: 'Check original skills outcome' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was sent again');
  expect(c.api.review).toHaveBeenCalledTimes(1); expect(c.api.submit).toHaveBeenCalledTimes(1);
});
it.each(['unsupported', 'truncated', 'wrong-target'] as const)('hides edit controls for an %s host response, without local hooks or writes', async kind => {
  const c = controller();
  if (kind === 'unsupported') c.api.read.mockRejectedValueOnce(new Error('agent_provider_skills_not_supported_or_outcome_unknown'));
  else c.api.read.mockResolvedValueOnce({ ...fullView('PRIVATE_UNSUPPORTED_PREFIX'), ...(kind === 'truncated' ? { truncated: true } : { target: { ...target, agentId: 'other' } }) } as never);
  render(<AgentProviderSkillsField {...c.props} />);
  await screen.findByText(/Complete skills are unavailable/);
  expect(screen.queryByLabelText('Skill file')).not.toBeInTheDocument(); expect(screen.queryByDisplayValue('PRIVATE_UNSUPPORTED_PREFIX')).not.toBeInTheDocument();
  expect(c.api.review).not.toHaveBeenCalled(); expect(c.api.submit).not.toHaveBeenCalled();
});
it('separates a real host running lock from a local pending/disabled state and preserves unsaved text', async () => {
  const c = controller(), view = render(<AgentProviderSkillsField {...c.props} />); await screen.findByLabelText('Skill file');
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Keep while other settings save' } });
  view.rerender(<AgentProviderSkillsField {...c.props} disabled />);
  expect(screen.getByLabelText('Skill file')).toHaveValue('Keep while other settings save'); expect(screen.getByLabelText('Skill file')).toBeDisabled();
  expect(screen.queryByText('The host currently locks skills editing.')).not.toBeInTheDocument();
  c.api.read.mockResolvedValueOnce({ ...fullView(), editable: false, reason: 'agent_running' } as never);
  view.rerender(<AgentProviderSkillsField {...c.props} generation="host-lock-read" />);
  await screen.findByText('The host currently locks skills editing.'); expect(c.api.review).not.toHaveBeenCalled();
});
it('never applies a late original status receipt or read to a new selection', async () => {
  const c = controller(); c.api.submit.mockRejectedValueOnce(new Error('uncertain'));
  const view = render(<AgentProviderSkillsField {...c.props} />); await screen.findByLabelText('Skill file');
  fireEvent.change(screen.getByLabelText('Skill file'), { target: { value: 'Human proposal' } }); fireEvent.click(screen.getByRole('button', { name: 'Save skills' }));
  await screen.findByRole('alert');
  let release!: (value: typeof receipt) => void;
  c.api.status.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Check original skills outcome' }));
  const next = { ...target, agentId: 'next' }; c.api.read.mockResolvedValueOnce({ ...fullView('Next selection file'), target: next });
  view.rerender(<AgentProviderSkillsField {...c.props} target={next} generation="next-selection" />);
  await waitFor(() => expect(screen.getByLabelText('Skill file')).toHaveValue('Next selection file'));
  await act(async () => { release(receipt); });
  expect(screen.getByLabelText('Skill file')).toHaveValue('Next selection file');
  expect(screen.queryByText('The host applied the skills change.')).not.toBeInTheDocument();
  expect(c.api.read).toHaveBeenCalledTimes(2); expect(c.api.submit).toHaveBeenCalledTimes(1);
});

it('opens only the selected host/name from its disk inventory and never offers managed editing or local fallback', async () => {
  const previous = window.clubhouse.annexClient, local = window.clubhouse.agentSettings;
  const read = vi.fn(async () => fullView()), list = vi.fn(async () => inventory), review = vi.fn();
  window.clubhouse.annexClient = { ...previous, agentProviderSkillsInventory: list, agentProviderSkillsRead: read, agentProviderSkillsReview: review } as never;
  const deny = vi.fn(() => { throw new Error('No local fallback'); });
  window.clubhouse.agentSettings = { listSkills: deny, readSkillContent: deny, writeSkillContent: deny } as never;
  try {
    render(<ProviderSkillsInventoryField host="original-host" target={inventory.target} generation="original" connected current={() => true} disabled={false} onDirty={vi.fn()} onBusy={vi.fn()} />);
    const open = await screen.findByRole('button', { name: 'review' });
    expect(screen.getByRole('button', { name: 'managed-entry' })).toBeDisabled();
    expect(read).not.toHaveBeenCalled(); expect(review).not.toHaveBeenCalled();
    expect(screen.getByText(/do not prove loading, use or execution/)).toBeInTheDocument();
    fireEvent.click(open); await screen.findByLabelText('Skill file');
    expect(list).toHaveBeenCalledExactlyOnceWith('original-host', inventory.target);
    expect(read).toHaveBeenCalledExactlyOnceWith('original-host', target);
    expect(deny).not.toHaveBeenCalled(); expect(review).not.toHaveBeenCalled();
  } finally { window.clubhouse.annexClient = previous; window.clubhouse.agentSettings = local; }
});

it('withholds a deferred old-host inventory and refuses a mismatched selected target without showing edit controls', async () => {
  const previous = window.clubhouse.annexClient;
  let release!: (value: unknown) => void;
  const list = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue({ ...inventory, target: { projectId: 'foreign', agentId: target.agentId } });
  window.clubhouse.annexClient = { ...previous, agentProviderSkillsInventory: list } as never;
  const props = { host: 'old-host', target: inventory.target, generation: 'original', connected: true, current: () => true, disabled: false, onDirty: vi.fn(), onBusy: vi.fn() };
  try {
    const view = render(<ProviderSkillsInventoryField {...props} />);
    await waitFor(() => expect(release).toBeTypeOf('function'));
    view.rerender(<ProviderSkillsInventoryField {...props} host="new-host" generation="replacement" />);
    await act(async () => release(inventory));
    expect(await screen.findByText(/The host cannot share/)).toHaveTextContent('cannot share');
    expect(screen.queryByRole('button', { name: 'review' })).not.toBeInTheDocument(); expect(screen.queryByLabelText('Skill file')).not.toBeInTheDocument();
    expect(list.mock.calls.map(call => call[0])).toEqual(['old-host', 'new-host']);
  } finally { window.clubhouse.annexClient = previous; }
});

it('shows typed unsupported/refused inventory as unavailable instead of an empty folder', async () => {
  const previous = window.clubhouse.annexClient;
  window.clubhouse.annexClient = { ...previous, agentProviderSkillsInventory: vi.fn(async () => { throw new Error('agent_provider_skills_not_supported_or_outcome_unknown'); }) } as never;
  try {
    render(<ProviderSkillsInventoryField host="old-host" target={inventory.target} generation="current" connected current={() => true} disabled={false} onDirty={vi.fn()} onBusy={vi.fn()} />);
    expect(await screen.findByText(/The host cannot share/)).toHaveTextContent('No local inventory was substituted');
    expect(screen.queryByText('The host shared an empty skills folder.')).not.toBeInTheDocument();
  } finally { window.clubhouse.annexClient = previous; }
});
