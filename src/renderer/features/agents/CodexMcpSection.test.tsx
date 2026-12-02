import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { CodexMcpSection } from './CodexMcpSection';
import type { CodexMcpValuesView } from '../../../shared/codex-mcp-values';
const id = JSON.stringify(['mcp_servers', 'a', 'command']);
const row = { id, path: ['mcp_servers', 'a', 'command'], value: '"node"', kind: 'string' as const, editable: true };
const view = (value = '"node"') => ({ token: 'a'.repeat(64), values: [{ ...row, value }] });
const props = { worktreePath: '/agent', projectPath: '/project', agentId: 'agent', disabled: false, refreshKey: 0 };
const read = () => vi.mocked(window.clubhouse.agentSettings.readCodexMcpValues);
const save = () => vi.mocked(window.clubhouse.agentSettings.saveCodexMcpValues);
beforeEach(() => {
  window.clubhouse.agentSettings.readCodexMcpValues = vi.fn(async () => view());
  window.clubhouse.agentSettings.saveCodexMcpValues = vi.fn(async () => ({ status: 'saved' }));
});
const edit = async () => { fireEvent.change(await screen.findByLabelText('"a" / "command"'), { target: { value: '"next"' } }); };
const privateView = (container: string): CodexMcpValuesView => ({ ...view(), values: [...view().values,
  { id: JSON.stringify(['mcp_servers', 'a', container, 'API_TOKEN']), path: ['mcp_servers', 'a', container, 'API_TOKEN'], value: '', kind: 'string', editable: true, replaceOnly: true }] });
it('edits native value tokens only, saves once with original token and reads back without JSON calls', async () => {
  const dirty = vi.fn(), json = vi.spyOn(window.clubhouse.agentSettings, 'readMcpRawJson');
  render(<CodexMcpSection {...props} onDirtyChange={dirty} />); await edit(); read().mockResolvedValue(view('"next"'));
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP values' }));
  await screen.findByText('The MCP change was saved.');
  expect(save()).toHaveBeenCalledExactlyOnceWith('a'.repeat(64), [{ id, value: '"next"' }]);
  expect(read()).toHaveBeenCalledTimes(2); expect(await screen.findByLabelText('"a" / "command"')).toHaveValue('"next"'); expect(json).not.toHaveBeenCalled(); expect(dirty).toHaveBeenLastCalledWith(false);
});
it.each(['unknown', 'stale', 'not_applied', 'read_retired'] as const)('preserves draft and blocks automatic replay on %s', async status => {
  save().mockResolvedValue({ status }); render(<CodexMcpSection {...props} />); await edit();
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP values' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(status === 'unknown' ? 'uncertain' : 'not applied');
  expect(screen.getByLabelText('"a" / "command"')).toHaveValue('"next"'); expect(screen.getByRole('button', { name: 'Save MCP values' })).toBeDisabled();
  expect(read()).toHaveBeenCalledOnce(); expect(save()).toHaveBeenCalledOnce();
});
it('keeps commented values and running-agent edits read-only', async () => {
  read().mockResolvedValue({ token: 'a'.repeat(64), values: [{ ...row, editable: false, reason: 'contains_comments' }] });
  const rendered = render(<CodexMcpSection {...props} />); expect(await screen.findByLabelText('"a" / "command"')).toHaveAttribute('readonly'); expect(screen.getByText(/contains comments/)).toBeInTheDocument();
  rendered.rerender(<CodexMcpSection {...props} disabled />); expect(screen.getByRole('button', { name: 'Save MCP values' })).toBeDisabled(); expect(save()).not.toHaveBeenCalled();
});
it('shows a bounded unavailable state without native error text or JSON fallback', async () => {
  read().mockRejectedValue(new Error('PRIVATE_HOST_FILE')); render(<CodexMcpSection {...props} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('values are unavailable'); expect(document.body).not.toHaveTextContent('PRIVATE_HOST_FILE'); expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});
it.each(['selection', 'unmount'] as const)('withholds a late original read on %s retirement', async kind => {
  let release!: (v: ReturnType<typeof view>) => void;
  read().mockReturnValueOnce(new Promise(r => { release = r; }));
  const rendered = render(<CodexMcpSection {...props} />);
  if (kind === 'unmount') rendered.unmount(); else rendered.rerender(<CodexMcpSection {...props} agentId="other" />);
  await act(async () => { release(view('"PRIVATE_OLD_SCOPE"')); }); expect(document.body).not.toHaveTextContent('PRIVATE_OLD_SCOPE'); expect(save()).not.toHaveBeenCalled();
});
it('does not duplicate a pending save and withholds a retired save result', async () => {
  let release!: (v: { status: 'unknown' }) => void;
  save().mockReturnValueOnce(new Promise(r => { release = r; }));
  const rendered = render(<CodexMcpSection {...props} />); await edit();
  const button = screen.getByRole('button', { name: 'Save MCP values' }); fireEvent.click(button); fireEvent.click(button); await waitFor(() => expect(save()).toHaveBeenCalledOnce());
  rendered.rerender(<CodexMcpSection {...props} agentId="other" />); await act(async () => { release({ status: 'unknown' }); });
  expect(screen.queryByText(/save outcome is uncertain/)).not.toBeInTheDocument();
});
it.each(['env', 'http_headers', 'env_http_headers'])('keeps %s unchanged and out of the DOM and patch when another field changes', async container => {
  read().mockResolvedValue(privateView(container)); render(<CodexMcpSection {...props} />);
  const input = await screen.findByLabelText(`"a" / "${container}" / "API_TOKEN"`); expect(input).toHaveValue(''); expect(input).toHaveAttribute('placeholder', 'Stored value unchanged');
  expect(document.body.outerHTML).not.toContain('REVIEW_EXISTING_SECRET'); expect(screen.getByRole('button', { name: 'Save MCP values' })).toBeDisabled();
  await edit(); fireEvent.click(screen.getByRole('button', { name: 'Save MCP values' })); await screen.findByText('The MCP change was saved.');
  expect(save()).toHaveBeenCalledExactlyOnceWith('a'.repeat(64), [{ id, value: '"next"' }]);
  expect(JSON.stringify(save().mock.calls)).not.toContain('Stored value unchanged'); expect(document.body.outerHTML).not.toContain('REVIEW_EXISTING_SECRET');
});
it.each(['replacement-value', ''])('submits only an explicitly typed replacement, including an intentional empty value: %j', async replacement => {
  const source = privateView('env'); read().mockResolvedValue(source); render(<CodexMcpSection {...props} />);
  const input = await screen.findByLabelText('"a" / "env" / "API_TOKEN"');
  fireEvent.change(input, { target: { value: 'start-replacement' } }); fireEvent.change(input, { target: { value: replacement } });
  fireEvent.click(screen.getByRole('button', { name: 'Save MCP values' })); await screen.findByText('The MCP change was saved.');
  expect(save()).toHaveBeenCalledExactlyOnceWith(source.token, [{ id: source.values[1].id, value: JSON.stringify(replacement) }]);
  expect(document.body.outerHTML).not.toContain('REVIEW_EXISTING_SECRET');
});
it('refuses an unmasked private value DTO rather than rendering a stored secret', async () => {
  const source = privateView('env'); source.values[1] = { ...source.values[1], value: '"REVIEW_EXISTING_SECRET"', replaceOnly: undefined };
  read().mockResolvedValue(source); render(<CodexMcpSection {...props} />); await screen.findByRole('alert');
  expect(document.body.outerHTML).not.toContain('REVIEW_EXISTING_SECRET'); expect(screen.queryByLabelText('"a" / "env" / "API_TOKEN"')).not.toBeInTheDocument();
});
