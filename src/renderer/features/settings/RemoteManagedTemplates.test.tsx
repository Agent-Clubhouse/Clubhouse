import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ManagedTemplatesField, type TemplatesPort } from './RemoteManagedTemplates';
import type { TemplateDraft, TemplateTarget, TemplateChange, LocalTemplateView, TemplateReceipt } from '../../../shared/remote-managed-templates';
let api: TemplatesPort, saved: TemplateDraft, proposed: TemplateDraft, action: TemplateChange['action'], applied: boolean;
const draft: TemplateDraft = { name: 'Host template', description: 'Original', setup: { blocks: [], skills: [], mcps: ['builtin-mcp-clubhouse'] }, settings: { access: 'ask', sandbox: 'read-only', approvalPolicy: 'never' } };
const consumer = { projectId: 'project', agentId: 'agent', name: 'Consumer', project: 'Project' }, operation = 'a'.repeat(36);
const view = (target: TemplateTarget): LocalTemplateView => ({ version: 1, target, revision: 'a'.repeat(64), readProof: 'b'.repeat(64), templateRevision: target.templateId ? (applied ? 'e' : 'c').repeat(64) : null,
  template: target.templateId ? { ...(applied ? saved : draft), id: target.templateId, builtin: false } : null,
  templates: [{ id: 'template', name: draft.name, builtin: false }, ...(applied && action !== 'save' && action !== 'push' ? [{ id: 'created', name: saved.name, builtin: false }] : [])], parts: [], consumers: target.templateId ? [consumer] : [] });
const receipt = (target: TemplateTarget, complete = true): TemplateReceipt => ({ operation, subject: target, state: 'settled', applied: true, result: { templateId: target.templateId && action !== 'copy' ? target.templateId : 'created', templateRevision: 'e'.repeat(64), complete, template: complete ? 'saved' : 'unknown', consumers: [] } });
beforeEach(() => {
  saved = structuredClone(draft); proposed = saved; action = 'save'; applied = false;
  api = { read: vi.fn(async (_host, target) => view(target)), review: vi.fn(async (_host, change) => { proposed = structuredClone(change.draft); action = change.action; return { operation, admission: 'd'.repeat(64), summary: { action, draft: proposed, consumers: change.action === 'push' ? [consumer] : [], changes: ['Model changes'], requiredAccess: change.action === 'push' ? [{ projectId: 'project', agentId: 'agent', access: 'full_access' }] : [] } }; }),
    submit: vi.fn(async (_host, target) => { applied = true; saved = proposed; return receipt(target); }), status: vi.fn(async (_host, target) => receipt(target)) };
});
afterEach(cleanup);
const ready = async (name: string) => { const button = await screen.findByRole('button', { name }); await waitFor(() => expect(button).toBeEnabled()); return button; };
const existing = async () => { await ready('Read host template again'); fireEvent.change(screen.getByLabelText('Template on Studio'), { target: { value: 'template' } }); await waitFor(() => expect(screen.getByLabelText('Host template name')).toHaveValue(draft.name)); await ready('Copy host template'); };
it('creates a template only on its selected host and reads back the recorded ID without local managed hooks', async () => {
  const local = vi.spyOn(window.clubhouse.managed, 'saveTemplate'); render(<ManagedTemplatesField host="host" name="Studio" api={api} />);
  await ready('Read host template again'); fireEvent.change(screen.getByLabelText('Host template name'), { target: { value: 'Human template' } });
  fireEvent.click(await ready('Create host template')); await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(api.read).toHaveBeenCalledWith('host', { templateId: 'created' })); expect(local).not.toHaveBeenCalled(); expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ action: 'create', target: {} }));
});
it('saves a literal draft and only unlocks after the fresh read matches the recorded native revision', async () => {
  render(<ManagedTemplatesField host="host" name="Studio" api={api} />); await existing(); fireEvent.change(screen.getByLabelText('Host template description'), { target: { value: 'Literal\n🙂 <tag>' } });
  fireEvent.click(await ready('Save host template')); await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1)); await waitFor(() => expect(screen.getByLabelText('Host template description')).toHaveValue('Literal\n🙂 <tag>'));
  expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ action: 'save', draft: expect.objectContaining({ description: 'Literal\n🙂 <tag>' }) }));
});
it('shows the real push preview and requires the human apply click before a single submit', async () => {
  render(<ManagedTemplatesField host="host" name="Studio" api={api} />); await existing(); fireEvent.change(screen.getByLabelText('Template model'), { target: { value: 'new-model' } });
  fireEvent.click(await ready('Preview template push')); await screen.findByRole('region', { name: 'Reviewed template push' }); expect(api.submit).not.toHaveBeenCalled();
  expect(screen.getByText(/required authority: full_access/)).toBeInTheDocument(); fireEvent.click(await ready('Apply reviewed template push'));
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1)); expect(api.review).toHaveBeenCalledTimes(1); expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ action: 'push', consumers: [{ projectId: 'project', agentId: 'agent' }] }));
});
it('editing after a preview retires that admission and retains the new draft', async () => {
  render(<ManagedTemplatesField host="host" name="Studio" api={api} />); await existing(); fireEvent.change(screen.getByLabelText('Template model'), { target: { value: 'first-model' } });
  fireEvent.click(await ready('Preview template push')); await screen.findByRole('region', { name: 'Reviewed template push' });
  fireEvent.change(screen.getByLabelText('Template model'), { target: { value: 'second-model' } }); expect(screen.queryByRole('button', { name: 'Apply reviewed template push' })).not.toBeInTheDocument(); expect(api.submit).not.toHaveBeenCalled();
});
it.each(['create', 'copy'] as const)('never replays an uncertain %s and recovers only the original operation ID', async kind => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('lost reply')); vi.mocked(api.status).mockResolvedValue({ operation, subject: kind === 'copy' ? { templateId: 'template' } : {}, state: 'settled', applied: null, error: 'managed_templates_partial_or_unknown' });
  render(<ManagedTemplatesField host="host" name="Studio" api={api} />); if (kind === 'copy') await existing(); else { await ready('Read host template again'); fireEvent.change(screen.getByLabelText('Host template name'), { target: { value: 'Human template' } }); }
  fireEvent.click(await ready(kind === 'copy' ? 'Copy host template' : 'Create host template')); await screen.findByRole('alert');
  fireEvent.click(await ready('Check original template outcome')); await waitFor(() => expect(api.status).toHaveBeenCalledWith('host', kind === 'copy' ? { templateId: 'template' } : {}, operation));
  expect(api.review).toHaveBeenCalledTimes(1); expect(api.submit).toHaveBeenCalledTimes(1); expect(screen.getByRole('button', { name: /read host template/i })).toBeDisabled();
});
it('keeps an acknowledged partial copy visible and allows inspection instead of another copy', async () => {
  vi.mocked(api.submit).mockImplementation(async (_host, target) => { applied = true; saved = proposed; return receipt(target, false); });
  render(<ManagedTemplatesField host="host" name="Studio" api={api} />); await existing(); fireEvent.click(await ready('Copy host template')); await screen.findByText(/Some native stages remain unconfirmed/);
  expect(screen.getByRole('button', { name: 'Copy host template' })).toBeDisabled(); fireEvent.click(await ready('Inspect recorded template'));
  await waitFor(() => expect(api.read).toHaveBeenCalledWith('host', { templateId: 'created' })); expect(api.submit).toHaveBeenCalledTimes(1);
});
it('does not submit a late review after the original selected-human scope ends', async () => {
  let finish!: (value: Awaited<ReturnType<TemplatesPort['review']>>) => void, alive = true;
  vi.mocked(api.review).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<ManagedTemplatesField host="host" name="Studio" api={api} current={() => alive} />); await ready('Read host template again'); fireEvent.change(screen.getByLabelText('Host template name'), { target: { value: 'Human template' } }); fireEvent.click(await ready('Create host template'));
  await waitFor(() => expect(finish).toBeTypeOf('function')); alive = false;
  await act(async () => finish({ operation, admission: 'd'.repeat(64), summary: { action: 'create', draft: { ...draft, name: 'Human template', description: '', settings: {} }, consumers: [], changes: [], requiredAccess: [] } }));
  expect(api.submit).not.toHaveBeenCalled();
});
it('keeps invalid settings text and validation-refused drafts editable', async () => {
  render(<ManagedTemplatesField host="host" name="Studio" api={api} />); await ready('Read host template again');
  fireEvent.change(screen.getByLabelText('Advanced host template settings'), { target: { value: '{human draft' } }); expect(screen.getByLabelText('Advanced host template settings')).toHaveValue('{human draft'); expect(screen.getByRole('button', { name: 'Create host template' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Advanced host template settings'), { target: { value: '{}' } }); fireEvent.change(screen.getByLabelText('Host template name'), { target: { value: 'Human template' } }); vi.mocked(api.review).mockRejectedValueOnce(new Error('managed_templates_invalid'));
  fireEvent.click(await ready('Create host template')); await screen.findByRole('alert'); expect(screen.getByLabelText('Host template name')).toHaveValue('Human template'); await ready('Create host template'); expect(api.submit).not.toHaveBeenCalled();
});

it('saves a native-valid template description over 2000 characters without truncation', async () => {
  const description = 'd'.repeat(2001);
  render(<ManagedTemplatesField host="host" name="Studio" api={api} />); await existing();
  fireEvent.change(screen.getByLabelText('Host template description'), { target: { value: description } });
  fireEvent.click(await ready('Save host template'));
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
  expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ draft: expect.objectContaining({ description }) }));
});
