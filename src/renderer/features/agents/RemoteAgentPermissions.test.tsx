import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AgentPermissionsField, RemoteAgentPermissionsDraft, type RemotePermissionsSource, type AgentPermissionsPort } from './RemoteAgentPermissions';
const target = { projectId: 'project', agentId: 'selected' };
const original = '{"allow":["Read"]}', proposed = '{"allow":["Read(**)"]}';
const source: RemotePermissionsSource = { revision: 'a'.repeat(64), content: original, provider: 'claude-code', relative: '.claude/settings.local.json', scope: 'shared-project-root', missing: false, editable: true };
const fullView = (content = original) => ({ ...source, version: 1 as const, target, content, readProof: 'b'.repeat(64) });
const ticket = { operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { ...source, content: proposed } };
const receipt = { operation: ticket.operation, subject: target, state: 'settled' as const, applied: true, result: { saved: true as const } };
const defer = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
function controller() {
  const api = { read: vi.fn<AgentPermissionsPort['read']>(async () => fullView()), review: vi.fn<AgentPermissionsPort['review']>(async () => ticket), submit: vi.fn<AgentPermissionsPort['submit']>(async () => receipt), status: vi.fn<AgentPermissionsPort['status']>(async () => receipt) };
  return { api, props: { host: 'original-host', target, generation: 'original-owner', connected: true, onDirty: vi.fn(), onBusy: vi.fn(), api } };
}
const edit = (text = 'Read(**)') => fireEvent.change(screen.getByLabelText('Allowed tools, one per line'), { target: { value: text } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save permission rules' }));
it('uses local line conversion and preserves the exact read revision', () => {
  const onSave = vi.fn(); render(<RemoteAgentPermissionsDraft source={source} scopeId="original" active onDirty={vi.fn()} onSave={onSave} />);
  edit('  Read(**) \n\nBash(git:*) '); fireEvent.change(screen.getByLabelText('Denied tools, one per line'), { target: { value: ' WebFetch ' } }); save();
  expect(onSave).toHaveBeenCalledExactlyOnceWith('{"allow":["Read(**)","Bash(git:*)"],"deny":["WebFetch"]}', source.revision);
});
it('distinguishes genuinely missing empty rules from read failure', async () => {
  const c = controller(); c.api.read.mockRejectedValue(new Error('PRIVATE_READ_ERROR'));
  render(<AgentPermissionsField {...c.props} />); expect(await screen.findByRole('alert')).toHaveTextContent('unavailable');
  expect(screen.queryByLabelText('Allowed tools, one per line')).not.toBeInTheDocument(); expect(document.body).not.toHaveTextContent('PRIVATE_READ_ERROR');
  c.api.read.mockResolvedValue({ ...fullView('{}'), missing: true }); fireEvent.click(screen.getByRole('button', { name: 'Read current permission rules' }));
  expect(await screen.findByLabelText('Allowed tools, one per line')).toHaveValue(''); expect(screen.getByText(/No local rules file/)).toBeInTheDocument();
});
it.each(['scope', 'read', 'retired'] as const)('retires the old draft synchronously on %s change', kind => {
  const onSave = vi.fn(), props = { source, scopeId: 'original', active: true, onDirty: vi.fn(), onSave };
  const view = render(<RemoteAgentPermissionsDraft {...props} />); edit('PRIVATE_DRAFT');
  view.rerender(<RemoteAgentPermissionsDraft {...props} scopeId={kind === 'scope' ? 'new' : 'original'} source={kind === 'read' ? { ...source, revision: 'b'.repeat(64) } : source} active={kind !== 'retired'} />);
  expect(document.body).not.toHaveTextContent('PRIVATE_DRAFT'); expect(onSave).not.toHaveBeenCalled();
  if (kind !== 'retired') expect(screen.getByLabelText('Allowed tools, one per line')).toHaveValue('Read');
});
it('does one private review and one submit, then confirms only the host readback', async () => {
  const c = controller(); c.api.read.mockResolvedValueOnce(fullView()).mockResolvedValue(fullView(proposed)); render(<AgentPermissionsField {...c.props} />);
  await screen.findByLabelText('Allowed tools, one per line'); edit(); save();
  await waitFor(() => expect(c.api.submit).toHaveBeenCalledOnce());
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('original-host', { target, revision: source.revision, readProof: 'b'.repeat(64), content: proposed });
  await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2)); expect(await screen.findByRole('status')).toHaveTextContent('host applied');
});
it('checks only the original GET outcome after a lost submit reply', async () => {
  const c = controller(); c.api.submit.mockRejectedValue(new Error('PRIVATE_REPLY')); c.api.read.mockResolvedValueOnce(fullView()).mockResolvedValue(fullView(proposed));
  render(<AgentPermissionsField {...c.props} />); await screen.findByLabelText('Allowed tools, one per line'); edit(); save();
  expect(await screen.findByRole('alert')).toHaveTextContent('will not be sent again'); expect(document.body).not.toHaveTextContent('PRIVATE_REPLY');
  fireEvent.click(screen.getByRole('button', { name: 'Check original permission rules outcome' }));
  await waitFor(() => expect(c.api.status).toHaveBeenCalledExactlyOnceWith('original-host', target, ticket.operation)); expect(c.api.submit).toHaveBeenCalledOnce();
});
it('withholds a deferred original review after selection retirement', async () => {
  const c = controller(), deferred = defer<typeof ticket>(); c.api.review.mockReturnValue(deferred.promise);
  const view = render(<AgentPermissionsField {...c.props} />); await screen.findByLabelText('Allowed tools, one per line'); edit(); save();
  await waitFor(() => expect(c.api.review).toHaveBeenCalledOnce()); view.rerender(<AgentPermissionsField {...c.props} generation="replacement" />);
  await act(async () => { deferred.resolve(ticket); }); expect(c.api.submit).not.toHaveBeenCalled();
});
it('keeps full oversized drafts and disables submit without shortening', () => {
  const onSave = vi.fn(); render(<RemoteAgentPermissionsDraft source={source} scopeId="original" active onDirty={vi.fn()} onSave={onSave} />);
  const text = '"'.repeat(140 * 1024); edit(text); expect(screen.getByLabelText('Allowed tools, one per line')).toHaveValue(text);
  expect(screen.getByRole('alert')).toHaveTextContent('transport limit'); save(); expect(onSave).not.toHaveBeenCalled();
});
