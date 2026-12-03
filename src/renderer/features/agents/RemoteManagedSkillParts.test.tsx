import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ManagedSkillField, RemoteSkillDraft } from './RemoteManagedSkillParts';
import type { ManagedPartTarget } from '../../../shared/remote-managed-parts';
import { cleanedManagedSkillDraft, type ManagedSkillDraft, type ManagedSkillView, type ManagedSkillAdmission, type ManagedSkillReceipt } from '../../../shared/remote-managed-payloads';
vi.mock('../../components/SettingsMonacoEditor', () => ({ SettingsMonacoEditor: ({ value, onChange, readOnly }: { value: string; onChange(value: string): void; readOnly: boolean }) =>
  <textarea aria-label="Text content" value={value} readOnly={readOnly} onChange={event => onChange(event.target.value)} /> }));
const target = { projectId: 'project', agentId: 'agent', partId: 'original' };
const old: ManagedSkillDraft = { name: 'Original skill', description: 'Original description', content: { skillName: 'skill', files: [
  { path: 'SKILL.md', content: 'Literal <script> bytes\r\n🙂' }, { path: 'assets/icon.bin', content: 'AAH+/w==', encoding: 'base64', executable: true },
] } };
const next = { ...old, description: 'Human description' };
const view = (selection: ManagedPartTarget = target, draft = old): ManagedSkillView => ({ version: 1, target: selection, revision: 'a'.repeat(64), part: selection.partId ? { ...draft, id: selection.partId, revision: 1, builtin: false } : null, selected: !!selection.partId, consumers: [], templates: [] });
it('reuses the pure full-file editor, preserves literal binary/executable members and writes only on a human save', () => {
  const action = vi.fn(), dirty = vi.fn();
  const ui = render(<RemoteSkillDraft source={view()} scopeId="owner" active busy={false} onDirty={dirty} onAction={action} />);
  expect(screen.getByLabelText('Text content')).toHaveValue(old.content.files[0].content.replace(/\r\n/g, '\n')); expect(document.querySelector('script')).toBeNull();
  fireEvent.change(screen.getByLabelText('Skill description'), { target: { value: next.description } }); expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save skill' })); expect(action).toHaveBeenCalledExactlyOnceWith('update', next);
  ui.rerender(<RemoteSkillDraft source={view()} scopeId="retired" active={false} busy={false} onDirty={dirty} onAction={action} />);
  expect(screen.queryByDisplayValue(next.description)).not.toBeInTheDocument(); expect(dirty).toHaveBeenLastCalledWith(false);
});
it('requires the explicit shared-consumer confirmation and leaves built-ins read-only with a separate copy click', async () => {
  const action = vi.fn(), ui = render(<RemoteSkillDraft source={{ ...view(), consumers: [{ name: '<Human>', project: 'Project', running: true }], templates: ['Shared template'] }} scopeId="owner" active busy={false} onDirty={vi.fn()} onAction={action} />);
  fireEvent.change(screen.getByLabelText('Skill description'), { target: { value: next.description } }); fireEvent.click(screen.getByRole('button', { name: 'Save skill' }));
  expect(await screen.findByRole('dialog')).toHaveTextContent('<Human>'); expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Save shared skill' })); expect(action).toHaveBeenCalledExactlyOnceWith('update', next);
  ui.rerender(<RemoteSkillDraft source={{ ...view(), part: { ...view().part!, builtin: true } }} scopeId="builtin" active busy={false} onDirty={vi.fn()} onAction={action} />);
  expect(screen.getByLabelText('Text content')).toHaveAttribute('readonly'); expect(screen.queryByRole('button', { name: 'Save skill' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Make an agent copy' })); expect(action).toHaveBeenLastCalledWith('fork');
});
it('keeps the full local 5 MiB file editable and never truncates an oversized draft', () => {
  render(<RemoteSkillDraft source={view()} scopeId="owner" active busy={false} onDirty={vi.fn()} onAction={vi.fn()} />);
  const text = 'x'.repeat(5 * 1024 * 1024); fireEvent.change(screen.getByLabelText('Text content'), { target: { value: text } });
  expect(screen.getByRole('button', { name: 'Save skill' })).toBeEnabled();
  fireEvent.change(screen.getByLabelText('Text content'), { target: { value: text + '🙂' } });
  expect(screen.getByLabelText('Text content')).toHaveValue(text + '🙂'); expect(screen.getByRole('button', { name: 'Save skill' })).toBeDisabled();
});
const admission = (action: 'update' | 'create' | 'fork' = 'update', draft = next): ManagedSkillAdmission => ({ operation: 'a'.repeat(36), admission: 'c'.repeat(64),
  summary: { action, name: draft.name.trim(), description: draft.description.trim(), skillName: draft.content.skillName, files: draft.content.files.length, bytes: 1, payloadHash: 'd'.repeat(64), shared: action === 'update', ...(action !== 'fork' && { stageDigest: 'e'.repeat(64) }) } });
const receipt = (selection: ManagedPartTarget = target, id = target.partId): ManagedSkillReceipt => ({ operation: 'a'.repeat(36), subject: selection, state: 'settled', applied: true,
  result: { partId: id, complete: true, catalog: 'committed', metadata: 'saved', selection: 'not_requested' } });
function controller(selection: ManagedPartTarget = target) {
  const api = { read: vi.fn(async (_host: string, t: ManagedPartTarget) => ({ ...view(t), readProof: 'b'.repeat(64) })), review: vi.fn(async () => admission()), submit: vi.fn(async () => receipt(selection)), status: vi.fn(async () => receipt(selection)) };
  const saved = vi.fn(), busy = vi.fn();
  return { api, saved, busy, props: { host: 'host', target: selection, generation: 'original', connected: true, disabled: false, current: () => true, onDirty: vi.fn(), onBusy: busy, onSaved: saved, api } };
}
async function edit() { await screen.findByLabelText('Skill description'); await waitFor(() => expect(screen.getByLabelText('Skill description')).toBeEnabled()); fireEvent.change(screen.getByLabelText('Skill description'), { target: { value: next.description } }); fireEvent.click(screen.getByRole('button', { name: 'Save skill' })); }
it('reviews the complete literal draft once and confirms the native normalized readback', async () => {
  const c = controller(); c.api.read.mockResolvedValueOnce({ ...view(), readProof: 'b'.repeat(64) }).mockResolvedValueOnce({ ...view(target, cleanedManagedSkillDraft(next)), readProof: 'd'.repeat(64) });
  render(<ManagedSkillField {...c.props} />); await edit(); await waitFor(() => expect(c.saved).toHaveBeenCalledWith('update', target.partId));
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('host', { target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), action: 'update', draft: next });
  expect(c.api.submit).toHaveBeenCalledOnce(); expect(c.busy).toHaveBeenLastCalledWith(false);
});
it.each(['create', 'fork'] as const)('never replays an uncertain %s, retaining its original GET-only outcome and literal draft', async action => {
  const selection = action === 'create' ? { projectId: 'project', agentId: 'agent' } : target, c = controller(selection);
  c.api.review.mockImplementationOnce(async () => admission(action, action === 'create' ? { name: next.name, description: '', content: { skillName: 'skill', files: [{ path: 'SKILL.md', content: '' }] } } : old));
  c.api.submit.mockRejectedValueOnce(new Error('PRIVATE_NATIVE_OUTCOME'));
  render(<ManagedSkillField {...c.props} />); await screen.findByLabelText('Skill name'); await waitFor(() => expect(screen.getByLabelText('Skill name')).toBeEnabled());
  if (action === 'create') fireEvent.change(screen.getByLabelText('Skill name'), { target: { value: next.name } });
  fireEvent.click(screen.getByRole('button', { name: action === 'create' ? 'Create skill' : 'Make an agent copy' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Check its original outcome'); expect(c.api.review).toHaveBeenCalledOnce(); expect(c.api.submit).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: /read host skill/i })).toBeDisabled(); expect(c.busy).toHaveBeenLastCalledWith(true);
  c.api.status.mockResolvedValueOnce({ ...receipt(selection, 'recorded'), result: { partId: 'recorded', complete: false, catalog: 'committed', metadata: 'unknown', selection: 'unknown' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check original skill outcome' })); await screen.findByText(/Some library, metadata or selection stages remain unconfirmed/);
  expect(c.api.status).toHaveBeenCalledExactlyOnceWith('host', selection, 'a'.repeat(36)); expect(c.api.submit).toHaveBeenCalledOnce(); expect(c.api.review).toHaveBeenCalledOnce();
  expect(screen.queryByText(/PRIVATE_NATIVE_OUTCOME/)).not.toBeInTheDocument();
});
it('retires an in-flight review with its originating human window before any submit', async () => {
  const c = controller(); let resolve!: (value: ManagedSkillAdmission) => void; c.api.review.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  const ui = render(<ManagedSkillField {...c.props} />); await edit(); ui.rerender(<ManagedSkillField {...c.props} generation="retired" connected={false} />);
  await act(async () => resolve(admission())); expect(c.api.submit).not.toHaveBeenCalled(); expect(screen.queryByDisplayValue(next.description)).not.toBeInTheDocument();
});
it('keeps a native payload refusal editable with every literal file intact and never submits', async () => {
  const c = controller(); c.api.review.mockRejectedValueOnce(new Error('managed_skills_invalid_payload: PRIVATE_NATIVE_DETAILS'));
  render(<ManagedSkillField {...c.props} />); await edit();
  expect(await screen.findByRole('alert')).toHaveTextContent('Check its name and bundle files');
  expect(screen.getByLabelText('Skill description')).toHaveValue(next.description); expect(screen.getByLabelText('Skill description')).toBeEnabled();
  expect(c.api.submit).not.toHaveBeenCalled(); expect(screen.queryByText(/PRIVATE_NATIVE_DETAILS/)).not.toBeInTheDocument();
});
it('explains staging resource admission as busy, preserves the draft and performs no automatic retry', async () => {
  const c = controller(); c.api.review.mockRejectedValueOnce(new Error('managed_skills_staging_busy'));
  render(<ManagedSkillField {...c.props} />); await edit();
  expect(await screen.findByRole('alert')).toHaveTextContent('Wait a few minutes'); expect(screen.getByLabelText('Skill description')).toHaveValue(next.description);
  expect(screen.getByRole('button', { name: 'Save skill' })).toBeEnabled(); expect(c.api.review).toHaveBeenCalledOnce(); expect(c.api.submit).not.toHaveBeenCalled();
});

it('allows a human to save a description over 2000 characters without truncation', () => {
  const action = vi.fn(), description = 'd'.repeat(2001);
  render(<RemoteSkillDraft source={view()} scopeId="long-description" active busy={false} onDirty={vi.fn()} onAction={action} />);
  fireEvent.change(screen.getByLabelText('Skill description'), { target: { value: description } });
  fireEvent.click(screen.getByRole('button', { name: 'Save skill' }));
  expect(action).toHaveBeenCalledWith('update', { ...old, description });
});
