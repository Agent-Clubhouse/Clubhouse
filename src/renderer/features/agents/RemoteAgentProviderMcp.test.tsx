import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AgentProviderMcpField, RemoteAgentProviderMcpDraft, type RemoteProviderMcpSource, type AgentProviderMcpPort } from './RemoteAgentProviderMcp';
import { MISSING_PROVIDER_MCP_JSON } from '../../../shared/remote-agent-provider-mcp';
const target = { projectId: 'project', agentId: 'selected' };
const json = (text: string) => JSON.stringify({ mcpServers: { fixture: { command: text } } });
const original = json('original'), proposed = json('human next start');
const source: RemoteProviderMcpSource = { revision: 'a'.repeat(64), content: original, provider: 'copilot-cli', relative: '.github/mcp.json', scope: 'shared-project-root', missing: false, editable: true };
const fullView = (content = original) => ({ ...source, version: 1 as const, target, content, readProof: 'b'.repeat(64) });
const ticket = { operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { ...source, content: proposed } };
const receipt = { operation: ticket.operation, subject: target, state: 'settled' as const, applied: true, result: { saved: true as const, created: false, cleanupFailed: false } };
const defer = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
function controller() {
  const api = { read: vi.fn<AgentProviderMcpPort['read']>(async () => fullView()), review: vi.fn<AgentProviderMcpPort['review']>(async () => ticket), submit: vi.fn<AgentProviderMcpPort['submit']>(async () => receipt), status: vi.fn<AgentProviderMcpPort['status']>(async () => receipt) };
  const dirty = vi.fn(), busy = vi.fn(); return { api, dirty, busy, props: { host: 'original-host', target, generation: 'original-owner', connected: true, onDirty: dirty, onBusy: busy, api } };
}
const edit = (text = proposed) => { fireEvent.change(screen.getByLabelText('MCP JSON'), { target: { value: text } }); };
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save MCP definition' }));
it('preserves invalid original JSON for repair, full text above 32 KiB and the exact original revision', () => {
  const onSave = vi.fn(); render(<RemoteAgentProviderMcpDraft source={{ ...source, content: '{ invalid original' }} scopeId="original" active onDirty={vi.fn()} onSave={onSave} />);
  expect(screen.getByLabelText('MCP JSON')).toHaveValue('{ invalid original'); expect(screen.getByRole('alert')).toHaveTextContent('valid MCP JSON');
  expect(screen.getByRole('button', { name: 'Save MCP definition' })).toBeDisabled();
  const large = json('x'.repeat(48 * 1024)); edit(large); save(); expect(onSave).toHaveBeenCalledExactlyOnceWith(large, source.revision);
  expect(screen.getByText(/Unsaved MCP definition/)).toBeInTheDocument();
});
it('refuses encoded oversize without shortening the draft or dispatching, and explains computer-side editing', () => {
  const onSave = vi.fn(); render(<RemoteAgentProviderMcpDraft source={source} scopeId="original" active onDirty={vi.fn()} onSave={onSave} />);
  const text = json('"'.repeat(90 * 1024)); edit(text); expect(screen.getByLabelText('MCP JSON')).toHaveValue(text);
  expect(screen.getByRole('alert')).toHaveTextContent('too large to edit remotely; edit it on that computer'); save(); expect(onSave).not.toHaveBeenCalled();
});
it('discloses missing-file creation, shared-root scope, inherited override and the exact Copilot warning without claiming loading', () => {
  render(<RemoteAgentProviderMcpDraft source={{ ...source, missing: true, content: MISSING_PROVIDER_MCP_JSON, warning: 'Exact local shadow warning' }} scopeId="original" active onDirty={vi.fn()} onSave={vi.fn()} />);
  expect(screen.getByLabelText('MCP JSON')).toHaveValue(MISSING_PROVIDER_MCP_JSON); expect(screen.getByText(/saving creates the file/)).toHaveTextContent('takes precedence over inherited project defaults');
  expect(screen.getByText(/shared project root/)).toBeInTheDocument(); expect(screen.getByRole('status')).toHaveTextContent('Exact local shadow warning'); expect(screen.getByText(/does not show whether servers are loaded or connected/)).toBeInTheDocument();
});
it.each(['read', 'scope', 'retired', 'locked'] as const)('retires a draft or locks editing on %s changes with zero write', kind => {
  const onSave = vi.fn(), props = { source, scopeId: 'original', active: true, onDirty: vi.fn(), onSave };
  const view = render(<RemoteAgentProviderMcpDraft {...props} />); edit();
  view.rerender(<RemoteAgentProviderMcpDraft {...props} {...(kind === 'read' ? { source: { ...source, revision: 'd'.repeat(64), content: json('new source') } } : kind === 'scope' ? { scopeId: 'replacement' } : kind === 'retired' ? { active: false } : { source: { ...source, editable: false } })} />);
  if (kind === 'retired') expect(screen.queryByLabelText('MCP JSON')).not.toBeInTheDocument(); else { if (kind === 'locked') expect(screen.getByLabelText('MCP JSON')).toBeDisabled(); else expect(screen.getByLabelText('MCP JSON')).not.toHaveValue(proposed); save(); }
  expect(onSave).not.toHaveBeenCalled();
});
it('reviews and submits once on the original host/document, confirming save only through a matching new read', async () => {
  const c = controller(); c.api.read.mockResolvedValueOnce(fullView()).mockResolvedValue(fullView(proposed));
  render(<AgentProviderMcpField {...c.props} />); await screen.findByLabelText('MCP JSON'); edit(); save();
  await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2)); await waitFor(() => expect(c.dirty).toHaveBeenLastCalledWith(false));
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('original-host', { target, revision: source.revision, content: proposed, readProof: 'b'.repeat(64) });
  expect(c.api.submit).toHaveBeenCalledExactlyOnceWith('original-host', target, ticket); expect(screen.getByRole('status')).toHaveTextContent('host applied');
});
it.each(['oversize', 'linked', 'old-host'] as const)('shows bounded %s read refusal without mounting an editable local fallback or exposing private text', async kind => {
  const c = controller(), code = kind === 'oversize' ? 'too_large' : kind === 'linked' ? 'linked_file' : 'not_supported_or_outcome_unknown';
  c.api.read.mockRejectedValue(new Error('agent_provider_mcp_' + code + ': PRIVATE_NATIVE_VALUE'));
  render(<AgentProviderMcpField {...c.props} />); if (kind === 'old-host') await screen.findByText(/complete MCP definition is unavailable/); else await screen.findByRole('alert'); expect(screen.queryByLabelText('MCP JSON')).not.toBeInTheDocument();
  if (kind === 'oversize') expect(screen.getByRole('alert')).toHaveTextContent('too large to edit remotely; edit it on that computer');
  if (kind === 'linked') expect(screen.getByRole('alert')).toHaveTextContent('refuses linked files');
  expect(document.body).not.toHaveTextContent('PRIVATE_NATIVE_VALUE'); expect(c.api.review).not.toHaveBeenCalled();
});
it.each(['selection', 'provider', 'pairing', 'disconnect'] as const)('withholds a late private read and old draft after %s retirement', async kind => {
  const c = controller(), delayed = defer<ReturnType<typeof fullView>>(); c.api.read.mockReturnValueOnce(delayed.promise);
  const view = render(<AgentProviderMcpField {...c.props} />);
  view.rerender(<AgentProviderMcpField {...c.props} {...(kind === 'selection' ? { target: { ...target, agentId: 'replacement' } } : kind === 'disconnect' ? { connected: false } : { generation: kind + '-renewed' })} />);
  await act(async () => { delayed.resolve(fullView(json('PRIVATE_RETIRED_READ'))); });
  expect(screen.queryByDisplayValue(json('PRIVATE_RETIRED_READ'))).not.toBeInTheDocument(); expect(c.api.review).not.toHaveBeenCalled();
});
it('retires a deferred review before submit when the selected scope changes', async () => {
  const c = controller(), pending = defer<typeof ticket>(); c.api.review.mockReturnValueOnce(pending.promise);
  const view = render(<AgentProviderMcpField {...c.props} />); await screen.findByLabelText('MCP JSON'); edit(); save();
  view.rerender(<AgentProviderMcpField {...c.props} generation="same-pin-renewal" />); await act(async () => { pending.resolve(ticket); });
  expect(c.api.submit).not.toHaveBeenCalled(); expect(c.api.status).not.toHaveBeenCalled();
});
it('preserves a directory-only partial and cleanup warning, and never replays the original submit', async () => {
  const c = controller(); c.api.submit.mockResolvedValue({ ...receipt, applied: null, error: 'agent_provider_mcp_directory_created_file_unwritten', result: { saved: false, directoriesCreated: true, fileWritten: false, cleanupFailed: true } });
  render(<AgentProviderMcpField {...c.props} />); await screen.findByLabelText('MCP JSON'); edit(); save();
  expect(await screen.findByRole('status')).toHaveTextContent('created a parent folder but did not write'); expect(screen.getByRole('status')).toHaveTextContent('could not be safely cleaned up');
  expect(screen.getByRole('button', { name: 'Save MCP definition' })).toBeDisabled(); expect(c.api.submit).toHaveBeenCalledOnce(); expect(c.api.read).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Discard draft and read current MCP definition' }));
  await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2)); await waitFor(() => expect(c.dirty).toHaveBeenLastCalledWith(false));
  expect(c.api.submit).toHaveBeenCalledOnce();
});
it('retains the original intent after an uncertain submit and only checks its original GET outcome', async () => {
  const c = controller(); c.api.submit.mockRejectedValue(new Error('PRIVATE_REPLY')); c.api.read.mockResolvedValueOnce(fullView()).mockResolvedValue(fullView(proposed));
  render(<AgentProviderMcpField {...c.props} />); await screen.findByLabelText('MCP JSON'); edit(); save();
  expect(await screen.findByRole('alert')).toHaveTextContent('will not be sent again'); expect(document.body).not.toHaveTextContent('PRIVATE_REPLY');
  fireEvent.click(screen.getByRole('button', { name: 'Check original MCP definition outcome' }));
  await waitFor(() => expect(c.api.status).toHaveBeenCalledExactlyOnceWith('original-host', target, ticket.operation));
  expect(c.api.submit).toHaveBeenCalledOnce();
});

it.each(['\n', '\r\n'])('reviews a Codex TOML diff with %j line endings before the human save and submits the original read proof once', async eol => {
  const c = controller(), toml = '# human comment\nmodel="keep"\n[mcp_servers.native]\ncommand="inert" # keep suffix\n'.replace(/\n/g, eol);
  const next = toml.replace('"inert"', '"approved"');
  c.api.read.mockResolvedValueOnce({ ...fullView(toml), provider: 'codex-cli', relative: '.codex/config.toml' })
    .mockResolvedValue({ ...fullView(next), provider: 'codex-cli', relative: '.codex/config.toml' });
  render(<AgentProviderMcpField {...c.props} />); await screen.findByLabelText('MCP TOML');
  fireEvent.change(screen.getByLabelText('MCP TOML'), { target: { value: next } });
  expect(screen.getByRole('region', { name: 'Review MCP changes' })).toHaveTextContent('- command="inert" # keep suffix');
  expect(screen.getByRole('region', { name: 'Review MCP changes' })).toHaveTextContent('+ command="approved" # keep suffix');
  expect(c.api.review).not.toHaveBeenCalled(); expect(c.api.submit).not.toHaveBeenCalled(); save();
  await waitFor(() => expect(c.api.read).toHaveBeenCalledTimes(2));
  expect(c.api.review).toHaveBeenCalledExactlyOnceWith('original-host', { target, revision: source.revision, content: next, readProof: 'b'.repeat(64) });
  expect(c.api.submit).toHaveBeenCalledOnce();
});
it.each(['invalid', 'unrelated', 'comment'] as const)('refuses %s Codex draft edits without dispatching private parser errors', kind => {
  const toml = '# keep comment\nmodel="saved"\n[mcp_servers.native]\ncommand="inert"\n', onSave = vi.fn();
  render(<RemoteAgentProviderMcpDraft source={{ ...source, provider: 'codex-cli', relative: '.codex/config.toml', content: toml }} scopeId="original" active onDirty={vi.fn()} onSave={onSave} />);
  const next = kind === 'invalid' ? toml + 'PRIVATE_VALUE = [' : kind === 'unrelated' ? toml.replace('saved', 'new model') : toml.replace('keep comment', 'changed comment');
  fireEvent.change(screen.getByLabelText('MCP TOML'), { target: { value: next } });
  expect(screen.getByRole('button', { name: 'Save MCP definition' })).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('Only existing MCP values may change'); save(); expect(onSave).not.toHaveBeenCalled();
});
