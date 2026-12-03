import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ManagedSetupDraft, ManagedSetupField } from './RemoteManagedSetup';
import { CLUBHOUSE_MCP_PART_ID } from '../../../shared/managed-agents-types';
import type { ManagedSetupSelection, ManagedSetupView } from '../../../shared/remote-managed-setup';
vi.mock('../../components/SettingsMonacoEditor', () => ({ SettingsMonacoEditor: ({ value, onChange, readOnly }: { value: string; onChange(value: string): void; readOnly: boolean }) =>
  <textarea aria-label="Text content" value={value} readOnly={readOnly} onChange={event => onChange(event.target.value)} /> }));
const target = { projectId: 'project', agentId: 'agent' };
const setup: ManagedSetupSelection = { blocks: ['first', 'second'], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], templateId: 'retained-template' };
const proposal = { ...setup, blocks: ['second', 'first'] };
const view: ManagedSetupView = { version: 1, target, revision: 'a'.repeat(64), setup, parts: [
  { id: 'first', kind: 'block', name: '<script>First</script>', revision: 1, builtin: false },
  { id: 'second', kind: 'block', name: 'Second', revision: 1, builtin: true },
  { id: 'skill', kind: 'skill', name: 'Host skill', revision: 3, builtin: false, skillName: 'review' },
  { id: CLUBHOUSE_MCP_PART_ID, kind: 'mcp', name: 'Clubhouse', revision: 1, builtin: true },
] };
it('reorders blocks and chooses host library parts only after explicit human changes/save', () => {
  const save = vi.fn(), dirty = vi.fn();
  render(<ManagedSetupDraft source={view} scopeId="owner" active busy={false} onDirty={dirty} onSave={save} />);
  expect(screen.getByText('<script>First</script>')).toBeInTheDocument(); expect(document.querySelector('script')).toBeNull();
  expect(screen.getByRole('button', { name: 'Remove Clubhouse' })).toBeDisabled(); expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Move block 1 down' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add Host skill' }));
  expect(dirty).toHaveBeenLastCalledWith(true); expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save managed setup' }));
  expect(save).toHaveBeenCalledExactlyOnceWith({ ...proposal, skills: ['skill'] }, view.revision);
});
it('retires drafts and private names when the originating lifetime ends', () => {
  const dirty = vi.fn(), save = vi.fn();
  const ui = render(<ManagedSetupDraft source={view} scopeId="owner" active busy={false} onDirty={dirty} onSave={save} />);
  fireEvent.click(screen.getByRole('button', { name: 'Remove Second' }));
  ui.rerender(<ManagedSetupDraft source={view} scopeId="new-owner" active busy={false} onDirty={dirty} onSave={save} />);
  expect(screen.getByRole('button', { name: 'Remove Second' })).toBeInTheDocument(); expect(dirty).toHaveBeenLastCalledWith(false);
  ui.rerender(<ManagedSetupDraft source={view} scopeId="new-owner" active={false} busy={false} onDirty={dirty} onSave={save} />);
  expect(screen.queryByText('<script>First</script>')).not.toBeInTheDocument(); expect(save).not.toHaveBeenCalled();
});
const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { setup: proposal, parts: view.parts } };
const receipt = { operation: admission.operation, subject: target, state: 'settled' as const, applied: true, result: { saved: true as const, persistence: 'observed' as const } };
const fullView = (selection = setup) => ({ ...view, setup: selection, readProof: 'b'.repeat(64) });
function controller() {
  const api = { read: vi.fn(async () => fullView()), review: vi.fn(async () => admission), submit: vi.fn(async () => receipt), status: vi.fn(async () => receipt) };
  const dirty = vi.fn(), busy = vi.fn();
  return { api, dirty, busy, props: { host: 'host', target, generation: 'original', connected: true, api, onDirty: dirty, onBusy: busy } };
}
const edit = async () => { await screen.findByRole('button', { name: 'Move block 1 down' }); fireEvent.click(screen.getByRole('button', { name: 'Move block 1 down' })); fireEvent.click(screen.getByRole('button', { name: 'Save managed setup' })); };
it('reviews and submits once with the original read proof, then confirms against a fresh host read', async () => {
  const c = controller(); c.api.read.mockResolvedValueOnce(fullView()).mockResolvedValueOnce({ ...fullView(proposal), revision: 'd'.repeat(64) });
  render(<ManagedSetupField {...c.props} />); await edit();
  await screen.findByText('The host applied the setup change.'); await waitFor(() => expect(c.dirty).toHaveBeenLastCalledWith(false));
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('host', { target, revision: view.revision, setup: proposal, readProof: 'b'.repeat(64) });
  expect(c.api.submit).toHaveBeenCalledExactlyOnceWith('host', target, admission); expect(c.api.read).toHaveBeenCalledTimes(2);
});
it('recovers a lost submit using only the original operation GET and keeps siblings busy until resolved', async () => {
  const c = controller(); c.api.submit.mockRejectedValueOnce(new Error('private failure'));
  render(<ManagedSetupField {...c.props} />); await edit();
  await screen.findByRole('alert'); expect(c.busy).toHaveBeenLastCalledWith(true);
  expect(screen.getByRole('button', { name: 'Save managed setup' })).toBeDisabled(); expect(screen.queryByText(/private failure/)).not.toBeInTheDocument();
  c.api.read.mockResolvedValueOnce(fullView(proposal));
  fireEvent.click(screen.getByRole('button', { name: 'Check original setup outcome' }));
  await screen.findByText('The host applied the setup change.'); await waitFor(() => expect(c.busy).toHaveBeenLastCalledWith(false));
  expect(c.api.status).toHaveBeenCalledExactlyOnceWith('host', target, admission.operation); expect(c.api.submit).toHaveBeenCalledTimes(1); expect(c.api.review).toHaveBeenCalledTimes(1);
});
it('preserves a refused proposal and requires explicit current read before choosing again', async () => {
  const c = controller(); c.api.review.mockRejectedValueOnce(new Error('managed_setup_stale'));
  render(<ManagedSetupField {...c.props} />); await edit();
  expect(await screen.findByRole('alert')).toHaveTextContent('changed on the host'); expect(c.api.submit).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Save managed setup' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft and read current setup' }));
  await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(c.dirty).toHaveBeenLastCalledWith(false));
});
it('does not confirm an accepted change when readback differs, and reports uncertain persistence', async () => {
  const c = controller(); c.api.submit.mockResolvedValueOnce({ ...receipt, result: { saved: true, persistence: 'unknown' } } as never);
  render(<ManagedSetupField {...c.props} />); await edit();
  expect(await screen.findByRole('alert')).toHaveTextContent('current setup differs');
  expect(screen.getByRole('status')).toHaveTextContent('Persistence could not be confirmed');
  expect(screen.getByRole('button', { name: 'Save managed setup' })).toBeDisabled();
});
it('never submits a deferred review after switching the selected host lifetime', async () => {
  const c = controller(); let release!: (value: typeof admission) => void;
  c.api.review.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const ui = render(<ManagedSetupField {...c.props} />); await edit();
  ui.rerender(<ManagedSetupField {...c.props} host="new-host" generation="new-owner" />);
  await act(async () => release(admission)); expect(c.api.submit).not.toHaveBeenCalled();
});

it('confirms local normalization against the host-reviewed setup rather than an unnormalized draft', async () => {
  const c = controller();
  c.api.read.mockResolvedValueOnce(fullView({ ...setup, blocks: ['first', 'first', 'second'] })).mockResolvedValueOnce(fullView());
  c.api.review.mockResolvedValueOnce({ ...admission, summary: { ...admission.summary, setup } });
  render(<ManagedSetupField {...c.props} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Move block 3 up' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save managed setup' }));
  await screen.findByText('The host applied the setup change.'); await waitFor(() => expect(c.dirty).toHaveBeenLastCalledWith(false));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
it('opens the selected host skill with its original target and locks setup/other editors around a private skill draft', async () => {
  const c = controller(), previous = window.clubhouse.annexClient.managedSkillsRead;
  const read = vi.fn(async (_host: string, selection: { projectId: string; agentId: string; partId?: string }) => ({ version: 1 as const, target: selection, revision: 'c'.repeat(64), readProof: 'd'.repeat(64),
    part: { id: 'skill', name: 'Host skill', description: 'Original skill', revision: 3, builtin: false, content: { skillName: 'review', files: [{ path: 'SKILL.md', content: 'Host literal' }] } }, selected: false, consumers: [], templates: [] }));
  window.clubhouse.annexClient.managedSkillsRead = read;
  try {
    const ui = render(<ManagedSetupField {...c.props} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Inspect Host skill' })).toBeEnabled()); fireEvent.click(screen.getByRole('button', { name: 'Inspect Host skill' }));
    await screen.findByLabelText('Skill description'); await waitFor(() => expect(screen.getByLabelText('Skill description')).toBeEnabled());
    expect(read).toHaveBeenCalledExactlyOnceWith('host', { ...target, partId: 'skill' });
    fireEvent.change(screen.getByLabelText('Skill description'), { target: { value: 'Private skill draft' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Read current setup' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Write a new block' })).toBeDisabled(); expect(screen.getByRole('button', { name: 'Close skill editor' })).toBeDisabled();
    expect(c.api.review).not.toHaveBeenCalled();
    ui.rerender(<ManagedSetupField {...c.props} generation="retired" connected={false} />);
    expect(screen.queryByDisplayValue('Private skill draft')).not.toBeInTheDocument();
  } finally { window.clubhouse.annexClient.managedSkillsRead = previous; }
});

it('opens only the selected host MCP editor and keeps other part callbacks separate', () => {
  const mcp = vi.fn(), skill = vi.fn(), save = vi.fn();
  render(<ManagedSetupDraft source={view} scopeId="owner" active busy={false} onDirty={vi.fn()} onSave={save} onEditMcp={mcp} onEditSkill={skill} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit MCP server' })); expect(mcp).toHaveBeenCalledExactlyOnceWith(CLUBHOUSE_MCP_PART_ID);
  fireEvent.click(screen.getByRole('button', { name: 'Write a new MCP server' })); expect(mcp).toHaveBeenLastCalledWith();
  expect(skill).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
});
