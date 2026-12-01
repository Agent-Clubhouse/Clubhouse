import { beforeEach, expect, it, vi } from 'vitest';
import { RemoteRelationshipClient } from './remote-relationships-client';
import { REMOTE_RELATIONSHIP_CAPABILITY } from '../../shared/remote-relationships';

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
