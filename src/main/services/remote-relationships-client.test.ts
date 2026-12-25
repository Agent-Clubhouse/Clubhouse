import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteRelationshipClient } from './remote-relationships-client';
import { REMOTE_RELATIONSHIP_CAPABILITY, type RelationshipAction } from '../../shared/remote-relationships';

const admission = { version: 1 as const, epoch: 'original-epoch', id: 'intent-1', expiresAt: 1000, token: 'original-admission' };
const response = (value: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(value)) });
let current: boolean;
let request: ReturnType<typeof vi.fn>;
let client: RemoteRelationshipClient;
beforeEach(() => {
  current = true;
  request = vi.fn(async (_method: string, path: string) => path.endsWith('/capabilities')
    ? response({ version: 1, epoch: 'original-epoch', feature: REMOTE_RELATIONSHIP_CAPABILITY }) : response({ state: 'completed', changed: true }));
  client = new RemoteRelationshipClient({ current: () => current, request });
});
it('issues one mutation after capability proof and never retries a lost response', async () => {
  request.mockImplementationOnce(async () => response({ version: 1, epoch: 'original-epoch', feature: REMOTE_RELATIONSHIP_CAPABILITY }))
    .mockRejectedValueOnce(new Error('disconnected after submission'));
  await expect(client.submit(admission)).rejects.toThrow('disconnected');
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
  expect(request).toHaveBeenLastCalledWith('POST', '/api/v1/relationships/operations', { admission });
});
it('does not submit when the original pinned scope retires during capability I/O', async () => {
  request.mockImplementationOnce(async () => { current = false; return response({ version: 1, epoch: 'original-epoch', feature: REMOTE_RELATIONSHIP_CAPABILITY }); });
  await expect(client.submit(admission)).rejects.toThrow('relationship_host_changed');
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(0);
});
it.each([404, 200])('offers no fallback mutation when an older host lacks the capability (%s)', async status => {
  request.mockResolvedValueOnce(response({}, status));
  await expect(client.submit(admission)).rejects.toThrow(/relationships_not_supported/);
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(0);
});
it('refuses an old process admission under a replacement host epoch before POST', async () => {
  request.mockResolvedValueOnce(response({ version: 1, epoch: 'replacement-epoch', feature: REMOTE_RELATIONSHIP_CAPABILITY }));
  await expect(client.submit(admission)).rejects.toThrow('relationship_host_changed');
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(0);
});
it('looks up the exact old receipt using GET only, even for unknown or expired outcomes', async () => {
  request.mockResolvedValue(response({ state: 'unknown' }));
  expect(await client.status(admission)).toEqual({ state: 'unknown' });
  expect(request.mock.calls[0][0]).toBe('GET');
  expect(request.mock.calls[0][1]).toContain('/operations/intent-1?');
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(0);
});

const selection = { projectId: 'project', agentId: 'agent' };
const view = { version: 1, epoch: 'original-epoch', revision: 'r1', readToken: 'read-1', selection, agentName: 'Agent', directions: [], candidates: [], complete: true, unreadable: [] };
const action: RelationshipAction = { kind: 'set-tools', fromId: 'agent', toId: 'other', allow: ['send_message'] };
/** Answers the capability question, then this once. */
const hostAnswers = (value: unknown, status = 200) => request
  .mockResolvedValueOnce(response({ version: 1, epoch: 'original-epoch', feature: REMOTE_RELATIONSHIP_CAPABILITY }))
  .mockResolvedValueOnce(response(value, status));

it('reads the connections of exactly the selected agent', async () => {
  const odd = { projectId: 'project & co', agentId: 'a/b?c' };
  hostAnswers({ ...view, selection: odd });
  await expect(client.read(odd)).resolves.toMatchObject({ revision: 'r1', readToken: 'read-1' });
  const [method, path] = request.mock.calls[1] as [string, string];
  expect(method).toBe('GET');
  const { pathname, searchParams } = new URL(path, 'http://host');
  expect(pathname).toBe('/api/v1/relationships/view');
  expect(Object.fromEntries(searchParams)).toEqual(odd);
});
it.each([
  ['another agent', { selection: { ...selection, agentId: 'other' } }],
  ['another project', { selection: { ...selection, projectId: 'other' } }],
  ['another run of the host', { epoch: 'replacement-epoch' }],
  ['a newer version', { version: 2 }],
  ['no read token', { readToken: undefined }],
  ['no list of connections', { directions: null }],
])('does not show a reply with %s', async (_what, change) => {
  hostAnswers({ ...view, ...change });
  await expect(client.read(selection)).rejects.toThrow('relationship_response_unconfirmed');
});
it('asks to review one change, from the read it was made on', async () => {
  hostAnswers(admission);
  await expect(client.admit(selection, 'read-1', action)).resolves.toEqual(admission);
  expect(request).toHaveBeenLastCalledWith('POST', '/api/v1/relationships/admission', { selection, readToken: 'read-1', action });
});
it('refuses an admission from another run of the host, or with fields it does not know', async () => {
  hostAnswers({ ...admission, epoch: 'replacement-epoch' });
  await expect(client.admit(selection, 'read-1', action)).rejects.toThrow('relationship_host_changed');
  hostAnswers({ ...admission, extra: true });
  await expect(client.admit(selection, 'read-1', action)).rejects.toThrow('invalid_relationship_admission');
});
it('sends nothing for a change or a read token that cannot be right', async () => {
  await expect(client.admit(selection, '', action)).rejects.toThrow('invalid_relationship_read');
  await expect(client.admit(selection, 'x'.repeat(8193), action)).rejects.toThrow('invalid_relationship_read');
  await expect(client.admit(selection, 'read-1', { ...action, allow: ['no_such_tool'] })).rejects.toThrow('invalid_relationship_action');
  await expect(client.read({ projectId: '', agentId: 'agent' })).rejects.toThrow('invalid_relationship_selection');
  expect(request).not.toHaveBeenCalled();
});
it.each([
  [401, 'relationship_authorization_revoked'],
  [403, 'relationship_authorization_revoked'],
  [404, 'relationships_not_supported_or_outcome_unknown'],
  [500, 'relationship_host_refused'],
])('says what a %s reply means', async (status, message) => {
  hostAnswers({}, status);
  await expect(client.read(selection)).rejects.toThrow(message);
});
it.each([
  ['a refusal that does not say nothing was sent', { state: 'refused', code: 'relationship_revision_changed' }],
  ['a completion that does not say whether anything changed', { state: 'completed' }],
  ['a state it does not know', { state: 'queued' }],
  ['nothing', null],
])('takes %s as unconfirmed', async (_what, outcome) => {
  hostAnswers(outcome);
  await expect(client.submit(admission)).rejects.toThrow('relationship_response_unconfirmed');
});
