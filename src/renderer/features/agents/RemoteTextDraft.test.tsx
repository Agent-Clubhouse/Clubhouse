import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentType } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { deferred } from '../../../../test/deferred';
import type { AgentFileSource, AgentFileSummary, AgentFileTarget, AgentFileView } from '../../../shared/remote-agent-file';
import type { HostOperationAdmission, HostOperationReceipt } from '../../../shared/remote-host-operation';
import { AgentInstructionsField, RemoteAgentInstructionsDraft } from './RemoteAgentInstructions';
import { AgentProviderSkillsField, ProviderSkillsInventoryField, RemoteAgentProviderSkillsDraft } from './RemoteAgentProviderSkills';
import type { RemoteDraftProps, RemoteDraftSource, RemoteFileFieldProps, RemoteFilePort } from './RemoteFileEditor';

const agent = { projectId: 'project', agentId: 'selected' };
const skill = { ...agent, name: 'review' };
const skillPath = '.agents/skills/review/SKILL.md';

type View<T> = AgentFileView<T, AgentFileSource, 'agent_running'> & { readProof: string };
type Receipt<T> = HostOperationReceipt<T, { saved: true }>;
type Port<T> = RemoteFilePort<T, View<T>, HostOperationAdmission<AgentFileSummary<AgentFileSource>>, Receipt<T>>;

function hostView<T>(target: T, relative: string, content: string): View<T> {
  return { version: 1, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64),
    provider: 'codex-cli', relative, scope: 'shared-project-root', editable: true, content };
}

describe('instructions', () => textEditorCases({
  target: agent, relative: 'AGENTS.md', noun: 'instructions', label: 'Instructions', prefix: 'agent_instructions',
  Draft: RemoteAgentInstructionsDraft, Field: AgentInstructionsField,
}));
describe('skills', () => textEditorCases({
  target: skill, relative: skillPath, noun: 'skills', label: 'Skill file', prefix: 'agent_provider_skills',
  Draft: RemoteAgentProviderSkillsDraft, Field: AgentProviderSkillsField,
}));

function textEditorCases<T extends AgentFileTarget>({ target, relative, noun, label, prefix, Draft, Field }: {
  target: T; relative: string; noun: string; label: string; prefix: string;
  Draft: ComponentType<RemoteDraftProps<RemoteDraftSource>>;
  Field: ComponentType<RemoteFileFieldProps<T, Port<T>>>;
}) {
  const box = () => screen.getByLabelText(label);
  const button = (name: string) => screen.getByRole('button', { name });
  const saveButton = () => button(`Save ${noun}`);
  const readButton = () => button(`Discard draft and read current ${noun}`);
  const checkButton = () => button(`Check original ${noun} outcome`);
  const source: RemoteDraftSource = { revision: 'original-read', content: `\uFEFFCustom literal ${noun}\n`, provider: 'codex-cli', relative, scope: 'agent-worktree', editable: true };

  it('keeps the complete literal draft and emits one explicit save without treating its return as persistence', () => {
    const save = vi.fn(), dirty = vi.fn();
    render(<Draft source={source} scopeId="original-owner" active onDirty={dirty} onSave={save} />);
    expect(box()).toHaveValue(source.content);
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(box(), { target: { value: '\uFEFFHuman draft🙂\n' } });
    fireEvent.click(saveButton());
    expect(save).toHaveBeenCalledExactlyOnceWith('\uFEFFHuman draft🙂\n', source.revision);
    expect(screen.getByText(new RegExp(`Unsaved ${noun}`))).toBeInTheDocument();
    expect(dirty).toHaveBeenLastCalledWith(true);
  });

  it('retires drafts on original lifetime/read changes and clears private text on retirement', () => {
    const dirty = vi.fn(), save = vi.fn();
    const view = render(<Draft source={source} scopeId="old-owner" active onDirty={dirty} onSave={save} />);
    fireEvent.change(box(), { target: { value: 'Retired draft' } });
    const next = { ...source, revision: 'new-read', content: `New selected ${noun}` };
    view.rerender(<Draft source={next} scopeId="new-owner" active onDirty={dirty} onSave={save} />);
    expect(box()).toHaveValue(next.content);
    expect(dirty).toHaveBeenLastCalledWith(false);
    view.rerender(<Draft source={next} scopeId="new-owner" active={false} onDirty={dirty} onSave={save} />);
    expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('Retired draft')).not.toBeInTheDocument();
    expect(save).not.toHaveBeenCalled();
  });

  it('refuses an oversized multibyte draft without truncating or calling a write', () => {
    const save = vi.fn(), text = '🙂'.repeat(8193);
    render(<Draft source={source} scopeId="owner" active onDirty={vi.fn()} onSave={save} />);
    fireEvent.change(box(), { target: { value: text } });
    expect(box()).toHaveValue(text);
    expect(saveButton()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('has not been shortened');
    expect(save).not.toHaveBeenCalled();
  });

  it('discloses shared-root ownership and honors host locks and an in-flight operation', () => {
    const dirty = vi.fn(), save = vi.fn(), shared = { ...source, scope: 'shared-project-root' as const, editable: false };
    const view = render(<Draft source={shared} scopeId="owner" active onDirty={dirty} onSave={save} />);
    expect(screen.getByText(/shared project root/)).toBeInTheDocument();
    expect(box()).toBeDisabled();
    fireEvent.change(box(), { target: { value: 'Never' } });
    expect(box()).toHaveValue(source.content);
    expect(save).not.toHaveBeenCalled();
    view.rerender(<Draft source={source} scopeId="owner" active busy onDirty={dirty} onSave={save} />);
    expect(box()).toBeDisabled();
    expect(saveButton()).toBeDisabled();
  });

  it('discards only its local draft and requires a fresh source to confirm a save', () => {
    const dirty = vi.fn(), save = vi.fn();
    render(<Draft source={source} scopeId="owner" active onDirty={dirty} onSave={save} />);
    fireEvent.change(box(), { target: { value: 'Not saved' } });
    fireEvent.click(button(`Discard ${noun}`));
    expect(box()).toHaveValue(source.content);
    expect(dirty).toHaveBeenLastCalledWith(false);
    expect(save).not.toHaveBeenCalled();
  });

  const fullView = (content = `Host original ${noun}`) => hostView(target, relative, content);
  const ticket = { operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { content: 'Human proposal', provider: 'codex-cli', relative, scope: 'shared-project-root' as const } };
  const receipt: Receipt<T> = { operation: ticket.operation, subject: target, state: 'settled', applied: true, result: { saved: true } };
  function controller() {
    const api = { read: vi.fn(async () => fullView()), review: vi.fn(async () => ticket), submit: vi.fn(async () => receipt), status: vi.fn(async () => receipt) };
    const dirty = vi.fn(), busy = vi.fn();
    return { api, dirty, busy, props: { host: 'original-host', target, generation: 'original-owner', connected: true, onDirty: dirty, onBusy: busy, api } };
  }

  async function requestSave(c: ReturnType<typeof controller>, value = 'Human proposal') {
    const view = render(<Field {...c.props} />);
    fireEvent.change(await screen.findByLabelText(label), { target: { value } });
    await act(async () => { fireEvent.click(saveButton()); });
    return view;
  }

  it('the selected-host controller sends the original full review/proof once and confirms persistence only with a matching fresh read', async () => {
    const c = controller();
    c.api.read.mockResolvedValueOnce(fullView()).mockResolvedValueOnce({ ...fullView('\uFEFFHuman proposal🙂'), revision: 'd'.repeat(64) });
    const proposed = { ...ticket, summary: { ...ticket.summary, content: '\uFEFFHuman proposal🙂' } };
    c.api.review.mockResolvedValueOnce(proposed);
    render(<Field {...c.props} />);
    expect(await screen.findByLabelText(label)).toHaveValue(`Host original ${noun}`);
    expect(screen.getByRole('heading', { name: `${label} on the host` })).toBeInTheDocument();
    expect(c.api.review).not.toHaveBeenCalled();
    fireEvent.change(box(), { target: { value: '\uFEFFHuman proposal🙂' } });
    expect(c.dirty).toHaveBeenLastCalledWith(true);
    fireEvent.click(saveButton());
    await screen.findByText(`The host applied the ${noun} change.`);
    await waitFor(() => expect(c.dirty).toHaveBeenLastCalledWith(false));
    expect(box()).toHaveValue('\uFEFFHuman proposal🙂');
    expect(c.api.review).toHaveBeenCalledExactlyOnceWith('original-host', { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), content: '\uFEFFHuman proposal🙂' });
    expect(c.api.submit).toHaveBeenCalledExactlyOnceWith('original-host', target, proposed);
    expect(c.api.read).toHaveBeenCalledTimes(2);
    expect(c.busy).toHaveBeenLastCalledWith(false);
  });

  it('preserves a draft after an uncertain submit, disables Save and reconciles only the original id with GET', async () => {
    const c = controller();
    c.api.submit.mockRejectedValueOnce(new Error('PRIVATE_AMBIGUOUS_NATIVE_DETAIL'));
    await requestSave(c);
    expect(await screen.findByRole('alert')).toHaveTextContent('Check its original outcome');
    expect(box()).toHaveValue('Human proposal');
    expect(saveButton()).toBeDisabled();
    expect(screen.queryByText(/PRIVATE_AMBIGUOUS_NATIVE_DETAIL/)).not.toBeInTheDocument();
    c.api.read.mockResolvedValueOnce({ ...fullView('Human proposal'), revision: 'd'.repeat(64) });
    fireEvent.click(checkButton());
    await screen.findByText(`The host applied the ${noun} change.`);
    expect(c.api.status).toHaveBeenCalledExactlyOnceWith('original-host', target, ticket.operation);
    expect(c.api.submit).toHaveBeenCalledTimes(1);
    expect(c.api.review).toHaveBeenCalledTimes(1);
  });

  it('keeps a refused draft until an explicit discard/read and never submits a rejected review', async () => {
    const c = controller();
    c.api.review.mockRejectedValueOnce(new Error(`${prefix}_stale: PRIVATE_OLD_TEXT`));
    await requestSave(c, 'Keep custom text');
    expect(await screen.findByRole('alert')).toHaveTextContent('changed on the host');
    expect(box()).toHaveValue('Keep custom text');
    expect(c.api.submit).not.toHaveBeenCalled();
    expect(saveButton()).toBeDisabled();
    c.api.read.mockResolvedValueOnce({ ...fullView('Fresh host text'), revision: 'd'.repeat(64) });
    fireEvent.click(readButton());
    await waitFor(() => expect(box()).toHaveValue('Fresh host text'));
    expect(c.api.review).toHaveBeenCalledTimes(1);
    expect(c.api.status).not.toHaveBeenCalled();
    expect(c.dirty).toHaveBeenLastCalledWith(false);
  });

  it('retires an in-flight review with its selected host/agent and cannot submit or render its late result', async () => {
    const c = controller(), review = deferred<typeof ticket>();
    c.api.review.mockReturnValueOnce(review.promise);
    const view = await requestSave(c, 'Retired private draft');
    expect(c.api.review).toHaveBeenCalledOnce();
    const nextTarget = { ...target, agentId: 'different' };
    c.api.read.mockResolvedValueOnce({ ...fullView('New selected file'), target: nextTarget });
    view.rerender(<Field {...c.props} host="next-host" target={nextTarget} generation="next-owner" />);
    await waitFor(() => expect(box()).toHaveValue('New selected file'));
    await act(async () => review.resolve(ticket));
    expect(c.api.submit).not.toHaveBeenCalled();
    expect(c.api.status).not.toHaveBeenCalled();
    expect(screen.queryByDisplayValue('Retired private draft')).not.toBeInTheDocument();
    expect(screen.queryByText(`The host applied the ${noun} change.`)).not.toBeInTheDocument();
  });

  it('discards an old read reply after equal-host renewal and removes private text immediately on disconnection', async () => {
    const c = controller(), old = deferred<View<T>>();
    c.api.read.mockReturnValueOnce(old.promise);
    const view = render(<Field {...c.props} />);
    expect(c.api.read).toHaveBeenCalledOnce();
    c.api.read.mockResolvedValueOnce(fullView('Fresh same-host read'));
    view.rerender(<Field {...c.props} generation="renewed-epoch" />);
    await screen.findByLabelText(label);
    await act(async () => old.resolve(fullView('Retired original private reply')));
    expect(box()).toHaveValue('Fresh same-host read');
    fireEvent.change(box(), { target: { value: 'New private draft' } });
    view.rerender(<Field {...c.props} generation="renewed-epoch" connected={false} />);
    expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('New private draft')).not.toBeInTheDocument();
    expect(c.api.review).not.toHaveBeenCalled();
  });

  it('keeps uncertainty locked across an explicit fresh read and a failed status lookup without re-POST', async () => {
    const c = controller();
    c.api.submit.mockResolvedValueOnce({ ...receipt, applied: null, result: undefined });
    await requestSave(c);
    await screen.findByText(`The host could not confirm the ${noun} change. It may or may not have been applied.`);
    const reread = deferred<View<T>>();
    c.api.read.mockReturnValueOnce(reread.promise);
    fireEvent.click(readButton());
    await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2));
    expect(checkButton()).toBeDisabled();
    expect(c.api.status).not.toHaveBeenCalled();
    expect(saveButton()).toBeDisabled();
    await act(async () => reread.resolve(fullView()));
    c.api.status.mockRejectedValueOnce(new Error('retired original document'));
    await waitFor(() => expect(checkButton()).toBeEnabled());
    expect(saveButton()).toBeDisabled();
    fireEvent.click(checkButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Nothing was sent again');
    expect(c.api.status).toHaveBeenCalledExactlyOnceWith('original-host', target, ticket.operation);
    expect(c.api.review).toHaveBeenCalledTimes(1);
    expect(c.api.submit).toHaveBeenCalledTimes(1);
  });

  it.each(['unsupported', 'truncated', 'wrong-target'] as const)('hides edit controls for an %s host response, without local hooks or writes', async kind => {
    const c = controller();
    if (kind === 'unsupported') c.api.read.mockRejectedValueOnce(new Error(`${prefix}_not_supported_or_outcome_unknown`));
    else c.api.read.mockResolvedValueOnce({ ...fullView('PRIVATE_UNSUPPORTED_PREFIX'), ...(kind === 'truncated' ? { truncated: true } : { target: { ...target, agentId: 'other' } }) });
    render(<Field {...c.props} />);
    await screen.findByText(new RegExp(`Complete ${noun} are unavailable`));
    expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('PRIVATE_UNSUPPORTED_PREFIX')).not.toBeInTheDocument();
    expect(c.api.review).not.toHaveBeenCalled();
    expect(c.api.submit).not.toHaveBeenCalled();
  });

  it('separates a real host running lock from a local pending/disabled state and preserves unsaved text', async () => {
    const c = controller(), view = render(<Field {...c.props} />);
    await screen.findByLabelText(label);
    fireEvent.change(box(), { target: { value: 'Keep while other settings save' } });
    view.rerender(<Field {...c.props} disabled />);
    expect(box()).toHaveValue('Keep while other settings save');
    expect(box()).toBeDisabled();
    expect(screen.queryByText(`The host currently locks ${noun} editing.`)).not.toBeInTheDocument();
    c.api.read.mockResolvedValueOnce({ ...fullView(), editable: false, reason: 'agent_running' });
    view.rerender(<Field {...c.props} generation="host-lock-read" />);
    await screen.findByText(`The host currently locks ${noun} editing.`);
    expect(c.api.review).not.toHaveBeenCalled();
  });

  it('never applies a late original status receipt or read to a new selection', async () => {
    const c = controller();
    c.api.submit.mockRejectedValueOnce(new Error('uncertain'));
    const view = await requestSave(c);
    await screen.findByRole('alert');
    const status = deferred<Receipt<T>>();
    c.api.status.mockReturnValueOnce(status.promise);
    fireEvent.click(checkButton());
    expect(c.api.status).toHaveBeenCalledExactlyOnceWith('original-host', target, ticket.operation);
    const next = { ...target, agentId: 'next' };
    c.api.read.mockResolvedValueOnce({ ...fullView('Next selection file'), target: next });
    view.rerender(<Field {...c.props} target={next} generation="next-selection" />);
    await waitFor(() => expect(box()).toHaveValue('Next selection file'));
    await act(async () => status.resolve(receipt));
    expect(box()).toHaveValue('Next selection file');
    expect(screen.queryByText(`The host applied the ${noun} change.`)).not.toBeInTheDocument();
    expect(c.api.read).toHaveBeenCalledTimes(2);
    expect(c.api.submit).toHaveBeenCalledTimes(1);
  });
}

describe('skill inventory', () => {
  const target = skill;
  const inventory = { version: 1, target: agent, provider: 'codex-cli', relative: '.agents/skills', scope: 'agent-worktree',
    rows: [{ name: 'review', managed: false }, { name: 'managed-entry', managed: true }], total: 2, omitted: 0 };

  it('opens only the selected host/name from its disk inventory and never offers managed editing or local fallback', async () => {
    const previous = window.clubhouse.annexClient, local = window.clubhouse.agentSettings;
    const read = vi.fn(async () => hostView(target, skillPath, 'Host original skills')), list = vi.fn(async () => inventory), review = vi.fn();
    window.clubhouse.annexClient = { ...previous, agentProviderSkillsInventory: list, agentProviderSkillsRead: read, agentProviderSkillsReview: review } as never;
    window.clubhouse.agentSettings = {} as never; // No local fallback: any use would throw.
    try {
      render(<ProviderSkillsInventoryField host="original-host" target={inventory.target} generation="original" connected current={() => true} disabled={false} onDirty={vi.fn()} onBusy={vi.fn()} />);
      const open = await screen.findByRole('button', { name: 'review' });
      expect(screen.getByRole('button', { name: 'managed-entry' })).toBeDisabled();
      expect(read).not.toHaveBeenCalled(); expect(review).not.toHaveBeenCalled();
      expect(screen.getByText(/do not prove loading, use or execution/)).toBeInTheDocument();
      fireEvent.click(open); await screen.findByLabelText('Skill file');
      expect(list).toHaveBeenCalledExactlyOnceWith('original-host', inventory.target);
      expect(read).toHaveBeenCalledExactlyOnceWith('original-host', target);
      expect(review).not.toHaveBeenCalled();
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
});
