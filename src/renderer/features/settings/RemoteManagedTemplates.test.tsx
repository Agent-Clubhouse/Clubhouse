import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ManagedTemplatesField } from './RemoteManagedTemplates';
import type { TemplateDraft, TemplateTarget, TemplateChange, LocalTemplateView, TemplateReceipt } from '../../../shared/remote-managed-templates';
type Client = typeof window.clubhouse.annexClient;
let api: { read: Client['managedTemplatesRead']; review: Client['managedTemplatesReview']; submit: Client['managedTemplatesSubmit']; status: Client['managedTemplatesOutcome'] }, saved: TemplateDraft, proposed: TemplateDraft, action: TemplateChange['action'], applied: boolean;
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
  Object.assign(window.clubhouse.annexClient, { managedTemplatesRead: api.read, managedTemplatesReview: api.review, managedTemplatesSubmit: api.submit, managedTemplatesOutcome: api.status });
});
afterEach(cleanup);
const ready = async (name: string) => { const button = await screen.findByRole('button', { name }); await waitFor(() => expect(button).toBeEnabled()); return button; };
const existing = async () => { await ready('Read host template again'); fireEvent.change(screen.getByLabelText('Template on Studio'), { target: { value: 'template' } }); await waitFor(() => expect(screen.getByLabelText('Host template name')).toHaveValue(draft.name)); await ready('Copy host template'); };
it('creates a template only on its selected host and reads back the recorded ID without local managed hooks', async () => {
  const local = vi.spyOn(window.clubhouse.managed, 'saveTemplate'); render(<ManagedTemplatesField host="host" name="Studio" />);
  await ready('Read host template again'); fireEvent.change(screen.getByLabelText('Host template name'), { target: { value: 'Human template' } });
  fireEvent.click(await ready('Create host template')); await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(api.read).toHaveBeenCalledWith('host', { templateId: 'created' })); expect(local).not.toHaveBeenCalled(); expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ action: 'create', target: {} }));
});
it('saves a literal draft and only unlocks after the fresh read matches the recorded native revision', async () => {
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing(); fireEvent.change(screen.getByLabelText('Host template description'), { target: { value: 'Literal\n🙂 <tag>' } });
  fireEvent.click(await ready('Save host template')); await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1)); await waitFor(() => expect(screen.getByLabelText('Host template description')).toHaveValue('Literal\n🙂 <tag>'));
  expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ action: 'save', draft: expect.objectContaining({ description: 'Literal\n🙂 <tag>' }) }));
});
it('shows the real push preview and requires the human apply click before a single submit', async () => {
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing(); fireEvent.change(screen.getByLabelText('Template model'), { target: { value: 'new-model' } });
  fireEvent.click(await ready('Preview template push')); await screen.findByRole('region', { name: 'Reviewed template push' }); expect(api.submit).not.toHaveBeenCalled();
  expect(screen.getByText(/required authority: full_access/)).toBeInTheDocument(); fireEvent.click(await ready('Apply reviewed template push'));
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1)); expect(api.review).toHaveBeenCalledTimes(1); expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ action: 'push', consumers: [{ projectId: 'project', agentId: 'agent' }] }));
});
it('editing after a preview retires that admission and retains the new draft', async () => {
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing(); fireEvent.change(screen.getByLabelText('Template model'), { target: { value: 'first-model' } });
  fireEvent.click(await ready('Preview template push')); await screen.findByRole('region', { name: 'Reviewed template push' });
  fireEvent.change(screen.getByLabelText('Template model'), { target: { value: 'second-model' } }); expect(screen.queryByRole('button', { name: 'Apply reviewed template push' })).not.toBeInTheDocument(); expect(api.submit).not.toHaveBeenCalled();
});
it.each(['create', 'copy'] as const)('never replays an uncertain %s and recovers only the original operation ID', async kind => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('lost reply')); vi.mocked(api.status).mockResolvedValue({ operation, subject: kind === 'copy' ? { templateId: 'template' } : {}, state: 'settled', applied: null, error: 'managed_templates_partial_or_unknown' });
  render(<ManagedTemplatesField host="host" name="Studio" />); if (kind === 'copy') await existing(); else { await ready('Read host template again'); fireEvent.change(screen.getByLabelText('Host template name'), { target: { value: 'Human template' } }); }
  fireEvent.click(await ready(kind === 'copy' ? 'Copy host template' : 'Create host template')); await screen.findByRole('alert');
  fireEvent.click(await ready('Check original template outcome')); await waitFor(() => expect(api.status).toHaveBeenCalledWith('host', kind === 'copy' ? { templateId: 'template' } : {}, operation));
  expect(api.review).toHaveBeenCalledTimes(1); expect(api.submit).toHaveBeenCalledTimes(1); expect(screen.getByRole('button', { name: /read host template/i })).toBeDisabled();
});
it('keeps an acknowledged partial copy visible and allows inspection instead of another copy', async () => {
  vi.mocked(api.submit).mockImplementation(async (_host, target) => { applied = true; saved = proposed; return receipt(target, false); });
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing(); fireEvent.click(await ready('Copy host template')); await screen.findByText(/Some native stages remain unconfirmed/);
  expect(screen.getByRole('button', { name: 'Copy host template' })).toBeDisabled(); fireEvent.click(await ready('Inspect recorded template'));
  await waitFor(() => expect(api.read).toHaveBeenCalledWith('host', { templateId: 'created' })); expect(api.submit).toHaveBeenCalledTimes(1);
});
it('does not submit a late review after the screen is left', async () => {
  let finish!: (value: Awaited<ReturnType<Client['managedTemplatesReview']>>) => void;
  vi.mocked(api.review).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const { unmount } = render(<ManagedTemplatesField host="host" name="Studio" />); await ready('Read host template again'); fireEvent.change(screen.getByLabelText('Host template name'), { target: { value: 'Human template' } }); fireEvent.click(await ready('Create host template'));
  await waitFor(() => expect(finish).toBeTypeOf('function')); unmount();
  await act(async () => finish({ operation, admission: 'd'.repeat(64), summary: { action: 'create', draft: { ...draft, name: 'Human template', description: '', settings: {} }, consumers: [], changes: [], requiredAccess: [] } }));
  expect(api.submit).not.toHaveBeenCalled();
});
it('keeps invalid settings text and validation-refused drafts editable', async () => {
  render(<ManagedTemplatesField host="host" name="Studio" />); await ready('Read host template again');
  fireEvent.change(screen.getByLabelText('Advanced host template settings'), { target: { value: '{human draft' } }); expect(screen.getByLabelText('Advanced host template settings')).toHaveValue('{human draft'); expect(screen.getByRole('button', { name: 'Create host template' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Advanced host template settings'), { target: { value: '{}' } }); fireEvent.change(screen.getByLabelText('Host template name'), { target: { value: 'Human template' } }); vi.mocked(api.review).mockRejectedValueOnce(new Error('managed_templates_invalid'));
  fireEvent.click(await ready('Create host template')); await screen.findByRole('alert'); expect(screen.getByLabelText('Host template name')).toHaveValue('Human template'); await ready('Create host template'); expect(api.submit).not.toHaveBeenCalled();
});

const APPLIED_NOT_REFRESHED = 'The host applied this action, but the refresh failed. Check the original outcome to refresh again. Nothing will be sent again.';
const NOT_SENT = 'The host review did not finish, so this action was not sent. Read the host template again before you try again.';
const SENT_UNKNOWN = 'This action may have reached the host. Its outcome is unknown. Check the original outcome; it will not be sent again.';
const CHECK_FAILED = 'The outcome check failed. Nothing was sent again.';
const APPLIED_CHECK_FAILED = 'The host applied this action, but the outcome check failed. Nothing was sent again.';
const LOSES_CHECK = 'If you reconnect or leave this screen, you can no longer check this outcome here.';
const unconfirmed: TemplateReceipt = { operation, subject: { templateId: 'template' }, state: 'settled', applied: null, error: 'managed_templates_partial_or_unknown' };
const check = async () => fireEvent.click(await ready('Check original template outcome'));
const edit = (description: string) => fireEvent.change(screen.getByLabelText('Host template description'), { target: { value: description } });
const save = async () => { render(<ManagedTemplatesField host="host" name="Studio" />); await existing(); edit('Changed'); fireEvent.click(await ready('Save host template')); };
/** The next read after the host applied the action fails once. */
const failRefresh = () => vi.mocked(api.submit).mockImplementationOnce(async (_host, target) => { applied = true; saved = proposed; vi.mocked(api.read).mockRejectedValueOnce(new Error('private read text')); return receipt(target); });

it('says an action was not sent when the review fails before an operation ID exists, and offers no outcome check', async () => {
  vi.mocked(api.review).mockRejectedValueOnce(new Error('private review text'));
  await save();
  expect(await screen.findByRole('alert')).toHaveTextContent(NOT_SENT);
  expect(screen.queryByRole('button', { name: 'Check original template outcome' })).not.toBeInTheDocument();
  expect(screen.queryByText(LOSES_CHECK)).not.toBeInTheDocument(); expect(api.submit).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Save host template' })).toBeDisabled();
});
it.each(['lost reply', 'managed_templates_invalid_response', 'Annex request aborted.'])('keeps the outcome check when submit fails after a possible send with %s, and says leaving loses it', async message => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error(message));
  await save();
  expect(await screen.findByRole('alert')).toHaveTextContent(SENT_UNKNOWN);
  expect(screen.getByText(LOSES_CHECK)).toBeInTheDocument(); await ready('Check original template outcome');
  expect(screen.getByRole('button', { name: /read host template/i })).toBeDisabled();
});
/** The shape Electron gives the client's refusal when it crosses IPC. */
const refused = () => new Error("Error invoking remote method 'annex-client:managed-templates': Error: managed_templates_transport_retired");
const notPending = () => {
  expect(screen.queryByRole('button', { name: 'Check original template outcome' })).not.toBeInTheDocument();
  expect(screen.queryByText(LOSES_CHECK)).not.toBeInTheDocument(); expect(api.status).not.toHaveBeenCalled();
};
it('frees the screen when Apply is refused before sending, keeps the draft and sends only after a new preview', async () => {
  vi.mocked(api.submit).mockRejectedValueOnce(refused());
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing(); edit('Changed');
  fireEvent.click(await ready('Preview template push')); fireEvent.click(await ready('Apply reviewed template push'));
  expect(await screen.findByRole('alert')).toHaveTextContent('This push was not sent because its preview is no longer valid. Preview the push again before you apply it.');
  notPending(); expect(screen.queryByRole('button', { name: 'Apply reviewed template push' })).not.toBeInTheDocument();
  await ready('Discard draft and read host template'); expect(screen.getByLabelText('Host template description')).toHaveValue('Changed');
  expect(api.review).toHaveBeenCalledTimes(1); expect(api.submit).toHaveBeenCalledTimes(1);
  fireEvent.click(await ready('Preview template push')); await screen.findByRole('button', { name: 'Apply reviewed template push' });
  expect(api.review).toHaveBeenCalledTimes(2); expect(api.submit).toHaveBeenCalledTimes(1);
  fireEvent.click(await ready('Discard draft and read host template'));
  await waitFor(() => expect(screen.getByLabelText('Template on Studio')).toBeEnabled());
});
it('enables the template picker and read button when a copy is refused before sending', async () => {
  vi.mocked(api.submit).mockRejectedValueOnce(refused());
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing(); fireEvent.click(await ready('Copy host template'));
  expect(await screen.findByRole('alert')).toHaveTextContent('This action was not sent because its review is no longer valid. Choose it again to start a new review.');
  notPending(); await ready('Read host template again'); await ready('Copy host template');
  expect(screen.getByLabelText('Template on Studio')).toBeEnabled(); expect(api.submit).toHaveBeenCalledTimes(1);
});
it('does not claim an action was not sent when the same refusal comes from a status poll after submit', async () => {
  vi.mocked(api.submit).mockResolvedValueOnce({ operation, subject: { templateId: 'template' }, state: 'pending', applied: null });
  vi.mocked(api.status).mockRejectedValueOnce(refused());
  await save();
  expect(await screen.findByRole('alert')).toHaveTextContent(SENT_UNKNOWN);
  expect(screen.getByText(LOSES_CHECK)).toBeInTheDocument(); await ready('Check original template outcome');
});
it('says only that the refresh failed after an applied receipt, then recovers with a status check', async () => {
  failRefresh(); await save();
  expect(await screen.findByRole('alert')).toHaveTextContent(APPLIED_NOT_REFRESHED);
  expect(screen.getByText('The host applied the template change.')).toBeInTheDocument();
  expect(screen.queryByText(/did not confirm|unavailable|unknown/)).not.toBeInTheDocument(); expect(screen.queryByText(LOSES_CHECK)).not.toBeInTheDocument();
  await check(); await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  expect(screen.queryByRole('button', { name: 'Check original template outcome' })).not.toBeInTheDocument(); expect(api.submit).toHaveBeenCalledTimes(1);
});
it('says the refresh failed when a status check finds the action applied but the read fails', async () => {
  vi.mocked(api.submit).mockImplementationOnce(async () => { applied = true; saved = proposed; throw new Error('lost reply'); });
  await save(); await screen.findByText(SENT_UNKNOWN);
  vi.mocked(api.read).mockRejectedValueOnce(new Error('private read text')); await check();
  expect(await screen.findByText(APPLIED_NOT_REFRESHED)).toBeInTheDocument(); expect(screen.getByRole('alert')).toHaveTextContent(APPLIED_NOT_REFRESHED);
  expect(screen.queryByText(SENT_UNKNOWN)).not.toBeInTheDocument(); expect(screen.queryByText(LOSES_CHECK)).not.toBeInTheDocument();
});
it.each([true, false])('reports a known applied result and a failed check, not a failed refresh (complete: %s)', async complete => {
  if (complete) failRefresh(); else vi.mocked(api.submit).mockImplementationOnce(async (_host, target) => receipt(target, false));
  await save(); await screen.findByText(complete ? APPLIED_NOT_REFRESHED : /Some native stages remain unconfirmed/);
  const reads = vi.mocked(api.read).mock.calls.length;
  vi.mocked(api.status).mockRejectedValueOnce(new Error('offline')); await check();
  expect(await screen.findByText(APPLIED_CHECK_FAILED)).toBeInTheDocument(); expect(screen.queryByText(APPLIED_NOT_REFRESHED)).not.toBeInTheDocument();
  expect(api.read).toHaveBeenCalledTimes(reads); expect(api.submit).toHaveBeenCalledTimes(1);
});
it('clears a stale error after a status check succeeds while the outcome stays pending', async () => {
  vi.mocked(api.submit).mockRejectedValueOnce(new Error('lost reply')); vi.mocked(api.status).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(unconfirmed);
  await save(); await screen.findByText(SENT_UNKNOWN);
  await check(); expect(await screen.findByText(CHECK_FAILED)).toBeInTheDocument(); expect(screen.getByText(LOSES_CHECK)).toBeInTheDocument();
  await check(); await screen.findByText(/could not confirm the template change/);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument(); expect(screen.getByText(LOSES_CHECK)).toBeInTheDocument();
  expect(api.review).toHaveBeenCalledTimes(1); expect(api.submit).toHaveBeenCalledTimes(1);
});
it.each(['pending', 'failed'] as const)('removes the earlier push preview and its Apply while a new preview is %s', async kind => {
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing(); edit('Changed');
  fireEvent.click(await ready('Preview template push')); await screen.findByRole('button', { name: 'Apply reviewed template push' });
  vi.mocked(api.review).mockImplementationOnce(() => kind === 'failed' ? Promise.reject(new Error('refused')) : new Promise(() => {}));
  fireEvent.click(await ready('Preview template push'));
  if (kind === 'failed') await screen.findByRole('alert');
  expect(screen.queryByRole('region', { name: 'Reviewed template push' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Apply reviewed template push' })).not.toBeInTheDocument(); expect(api.submit).not.toHaveBeenCalled();
});

it('saves a native-valid template description over 2000 characters without truncation', async () => {
  const description = 'd'.repeat(2001);
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing();
  fireEvent.change(screen.getByLabelText('Host template description'), { target: { value: description } });
  fireEvent.click(await ready('Save host template'));
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
  expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ draft: expect.objectContaining({ description }) }));
});

it.each(['save', 'push', 'copy'] as const)('turns removal in Advanced JSON into a stored view-row null on %s', async action => {
  const stored = { action: 'connection.read', target: { kind: 'self' }, mode: 'off' } as const;
  const manage = { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' } as const;
  vi.mocked(api.read).mockImplementation(async (_host, target) => {
    const result = view(target);
    return !applied && result.template ? { ...result, template: { ...result.template, settings: { ...result.template.settings, grants: [stored, manage] } } } : result;
  });
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing();
  fireEvent.change(screen.getByLabelText('Advanced host template settings'), { target: { value: JSON.stringify({ ...draft.settings, grants: [manage] }) } });
  if (action === 'push') {
    fireEvent.click(await ready('Preview template push')); await ready('Apply reviewed template push');
    expect(api.submit).not.toHaveBeenCalled();
  } else fireEvent.click(await ready(action === 'copy' ? 'Copy host template' : 'Save host template'));
  await waitFor(() => expect(api.review).toHaveBeenCalledTimes(1));
  expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ action, draft: expect.objectContaining({ settings: { ...draft.settings, grants: [manage, { ...stored, mode: null }] } }) }));
  if (action === 'push') fireEvent.click(await ready('Apply reviewed template push'));
  await waitFor(() => expect(api.submit).toHaveBeenCalledTimes(1));
  expect(api.review).toHaveBeenCalledTimes(1);
});

it('sends malformed Advanced grants unchanged and submits nothing after a refused review', async () => {
  const stored = { action: 'connection.read', target: { kind: 'self' }, mode: 'off' } as const;
  vi.mocked(api.read).mockImplementation(async (_host, target) => {
    const result = view(target);
    return result.template ? { ...result, template: { ...result.template, settings: { grants: [stored] } } } : result;
  });
  vi.mocked(api.review).mockRejectedValueOnce(new Error('managed_templates_invalid'));
  render(<ManagedTemplatesField host="host" name="Studio" />); await existing();
  fireEvent.change(screen.getByLabelText('Advanced host template settings'), { target: { value: '{"grants":{}}' } });
  fireEvent.click(await ready('Save host template'));
  await screen.findByRole('alert');
  expect(api.review).toHaveBeenCalledWith('host', expect.objectContaining({ draft: expect.objectContaining({ settings: { grants: {} } }) }));
  expect(api.submit).not.toHaveBeenCalled();
});
