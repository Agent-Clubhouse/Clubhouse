import * as os from 'os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrantRequest } from '../../shared/grant-requests';
import { listPending } from './annex-permission-queue';
import { listGrantRequests } from './grant-requests';
import { personWaitingCount } from './person-waiting';

vi.mock('os', () => ({ hostname: vi.fn() }));
vi.mock('./grant-requests', () => ({ listGrantRequests: vi.fn() }));
vi.mock('./annex-permission-queue', () => ({ listPending: vi.fn() }));

const iso = (ms: number) => new Date(ms).toISOString();
function grant(requestId: string, agentId: string, expires = 1500): GrantRequest {
  return {
    requestId, agentId, createdAt: iso(700), expiresAt: iso(expires), kind: 'call',
    agentName: 'private', projectPath: 'private-project', actions: [], where: 'app', details: 'private call',
  };
}
function permission(requestId: string, agentId: string, timeoutMs = 900) {
  return {
    requestId, agentId, createdAt: 600, timeoutMs,
    toolName: 'private', toolInput: { command: 'private command' }, message: 'private message',
  };
}

beforeEach(() => {
  vi.mocked(listGrantRequests).mockReturnValue([]);
  vi.mocked(listPending).mockReturnValue([]);
  vi.mocked(os.hostname).mockReturnValue('  local-host  ');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('personWaitingCount', () => {
  it('projects only safe metadata in source order, keeping overlapping request IDs distinct', () => {
    vi.mocked(listGrantRequests).mockReturnValue([grant(' same ', 'chat'), grant('g', 'other')]);
    vi.mocked(listPending).mockReturnValue([permission('p', 'other'), permission('same', 'lead')]);
    const result = personWaitingCount(['chat', 'chat', 'lead'], { now: 1000, host: '  remote  ' });

    const common = { host: 'remote', expiresAt: 1500, snapshotAt: 1000 };
    const app = { ...common, createdAt: 700, requester: 'Clubhouse', action: 'Review app request' };
    const perm = { ...common, createdAt: 600, action: 'Review permission' };
    expect(result).toStrictEqual({
      mine: 2, others: 2,
      items: [
        { ...app, id: 'grant:same', scope: 'dispatcher' },
        { ...app, id: 'grant:g', scope: 'elsewhere' },
        { ...perm, id: 'perm:p', scope: 'elsewhere', requester: 'Agent' },
        { ...perm, id: 'perm:same', scope: 'dispatcher', requester: 'Dispatcher' },
      ],
    });
    expect(Object.isFrozen(result.items)).toBe(true);
    expect(result.items?.every(Object.isFrozen)).toBe(true);
    expect(os.hostname).not.toHaveBeenCalled();
    expect(listGrantRequests).toHaveBeenCalledWith(1000);
  });

  it('drops grants and permissions at or past expiry before counting them', () => {
    vi.mocked(listGrantRequests).mockReturnValue([grant('old', 'a', 999), grant('exact', 'b', 1000), grant('live', 'a', 1001)]);
    vi.mocked(listPending).mockReturnValue([permission('past', 'b', 399), permission('edge', 'a', 400), permission('next', 'a', 401)]);
    const result = personWaitingCount(['a'], { now: 1000 });
    expect(result).toMatchObject({ mine: 2, others: 0 });
    expect(result.items?.map(item => item.id)).toEqual(['grant:live', 'perm:next']);
  });

  it('uses the clock and trimmed local hostname, then reflects resolved queue entries on the next read', () => {
    vi.spyOn(Date, 'now').mockReturnValue(800);
    vi.mocked(listPending).mockReturnValueOnce([permission('live', 'a')]);
    expect(personWaitingCount([])).toMatchObject({
      mine: 0, others: 1, items: [{ host: 'local-host', snapshotAt: 800 }],
    });
    expect(personWaitingCount([])).toStrictEqual({ mine: 0, others: 0, items: [] });
  });

  it('counts unprojectable requests but omits malformed IDs and invalid creation times', () => {
    vi.mocked(listGrantRequests).mockReturnValue([{ ...grant('bad', 'a'), createdAt: 'invalid' }]);
    vi.mocked(listPending).mockReturnValue([permission('  ', 'b'), permission(null, 'b')]);
    expect(personWaitingCount(['a'], { now: 1000 })).toStrictEqual({ mine: 1, others: 2, items: [] });
  });

  it('honors epoch zero as both the snapshot and creation time and expires a zero timeout immediately', () => {
    vi.mocked(listPending).mockReturnValue([
      { ...permission('expired', 'a', 0), createdAt: 0 },
      { ...permission('live', 'a', 1), createdAt: 0 },
    ]);
    expect(personWaitingCount(['a'], { now: 0 })).toMatchObject({
      mine: 1, others: 0, items: [{ id: 'perm:live', createdAt: 0, expiresAt: 1, snapshotAt: 0 }],
    });
  });

  it('retains requests with unknown expiry and falls back when both host names are blank', () => {
    vi.mocked(os.hostname).mockReturnValue('  ');
    vi.mocked(listGrantRequests).mockReturnValue([{ ...grant('g', 'b'), expiresAt: 'invalid' }]);
    vi.mocked(listPending).mockReturnValue([permission('p', 'b', NaN)]);
    const result = personWaitingCount([], { host: ' ', now: 1000 });
    expect(result).toMatchObject({
      mine: 0, others: 2, items: [
        { id: 'grant:g', host: 'this-computer', expiresAt: null },
        { id: 'perm:p', host: 'this-computer', expiresAt: null },
      ],
    });
  });

  it('propagates a queue failure instead of presenting a partial count', () => {
    vi.mocked(listGrantRequests).mockReturnValue([grant('g', 'a')]);
    vi.mocked(listPending).mockImplementation(() => { throw new Error('queue unavailable'); });
    expect(() => personWaitingCount([], { now: 1000 })).toThrow('queue unavailable');
  });
});
