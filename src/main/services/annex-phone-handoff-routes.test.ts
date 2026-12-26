import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { MOBILE_COMMAND_TYPES } from '../../shared/mobile-control';
import { MOBILE_HANDOFF_COMMANDS } from '../../shared/mobile-handoffs';
import { agentConfigGeneration } from './agent-config';
import { findMobileAgent } from './annex-agent-lookup';
import { callerOf } from './annex-peer-auth';
import {
  handleMobileHandoffsRoute, handleMobileHandoffTargetsRoute, handoffControlAvailable,
} from './annex-phone-handoff-routes';
import type { AnnexRouteContext } from './annex-route';
import { MobileControlError } from './mobile-control';
import { listMobileHandoffs, mobileHandoffTargets } from './mobile-handoff-reads';

const phone = vi.hoisted(() => ({ epoch: 'run-1', waiting: true }));
vi.mock('./annex-sockets', () => ({ mobileCommands: phone }));
vi.mock('./annex-peer-auth', () => ({
  callerOf: vi.fn(() => ({
    whileWaiting: (refuse: () => Error) => () => { if (!phone.waiting) throw refuse(); },
  })),
}));
vi.mock('./agent-config', () => ({ agentConfigGeneration: vi.fn() }));
vi.mock('./annex-agent-lookup', () => ({ findMobileAgent: vi.fn() }));
vi.mock('./mobile-handoff-reads', () => ({ listMobileHandoffs: vi.fn(), mobileHandoffTargets: vi.fn() }));
vi.mock('./mobile-dispatcher', () => import('../../shared/dispatcher-types'));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));

const agentId = 'agent %2F';
const encodedId = 'agent%20%252F';
const agent = {
  project: { id: 'project-1', name: 'Project', path: '/project' },
  config: { id: agentId, name: 'Helper', color: 'blue', createdAt: '2026-01-01' },
};
const envelope = { version: 1, epoch: 'run-1', agentId };
const list: Awaited<ReturnType<typeof listMobileHandoffs>> = {
  revision: 'a'.repeat(64), handoffs: [], nextCursor: 'next', review: undefined,
};
const targets: Awaited<ReturnType<typeof mobileHandoffTargets>> = { revision: 'b'.repeat(64), offers: [] };
const generation = vi.mocked(agentConfigGeneration);
const find = vi.mocked(findMobileAgent);
const readList = vi.mocked(listMobileHandoffs);
const readTargets = vi.mocked(mobileHandoffTargets);

beforeEach(() => {
  phone.waiting = true;
  phone.epoch = envelope.epoch;
  generation.mockReturnValue(7);
  find.mockResolvedValue(agent);
  readList.mockResolvedValue(list);
  readTargets.mockResolvedValue(targets);
});

// Keep the private writer real, including its last check between serialization and end().
function request(query = '') {
  const res = {
    statusCode: 0,
    setHeader: vi.fn<(name: string, value: string) => void>(),
    writeHead(status: number) { this.statusCode = status; },
    end: vi.fn<(body: string) => void>(),
  };
  const recovery = vi.fn<() => void>();
  const ctx = { res, mobilePrincipal: 'phone', assertRecoveryCurrent: recovery } as unknown as AnnexRouteContext;
  async function run(route = handleMobileHandoffsRoute) {
    const endpoint = route === handleMobileHandoffsRoute ? 'handoffs' : 'handoff-targets';
    const path = `/api/v1/mobile/agents/${encodedId}/${endpoint}`;
    ctx.url = path + query;
    await route(ctx, [path, encodedId]);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(res.end).toHaveBeenCalledOnce();
    return { status: res.statusCode, body: JSON.parse(res.end.mock.calls[0][0]) };
  }
  return { ctx, recovery, res, run };
}

const refusal = (status: number, error: string) => ({ status, body: { error } });
const revoked = refusal(403, 'authorization_revoked');
const changed = refusal(409, 'handoffs_changed');

describe('phone handoff availability', () => {
  it('requires an identity and the complete set of authenticated commands', () => {
    expect(handoffControlAvailable(undefined)).toBe(false);
    expect(handoffControlAvailable('')).toBe(false);
    expect(MOBILE_COMMAND_TYPES).toEqual(expect.arrayContaining([...MOBILE_HANDOFF_COMMANDS]));
    expect(handoffControlAvailable('phone')).toBe(true);
  });

  it.each(MOBILE_HANDOFF_COMMANDS)('refuses reads before lookup when %s is unavailable', async command => {
    const index = MOBILE_COMMAND_TYPES.indexOf(command);
    expect(index).toBeGreaterThanOrEqual(0);
    // Simulate an incomplete host inventory without mocking the command checks.
    Array.prototype.splice.call(MOBILE_COMMAND_TYPES, index, 1);
    try {
      expect(handoffControlAvailable('phone')).toBe(false);
      expect(await request().run()).toEqual(refusal(404, 'handoffs_unavailable'));
      expect(find).not.toHaveBeenCalled();
    } finally {
      Array.prototype.splice.call(MOBILE_COMMAND_TYPES, index, 0, command);
    }
  });
});

describe('private handoff reads', () => {
  it.each([
    ['handoffs', handleMobileHandoffsRoute, undefined],
    ['targets', handleMobileHandoffTargetsRoute, ''],
  ] as const)('requires a certificate on the private %s route', async (_name, route, principal) => {
    expect(route.privateRead).toBe(true);
    const { ctx, run } = request();
    ctx.mobilePrincipal = principal;
    expect(await run(route)).toEqual(refusal(403, 'client_certificate_required'));
    expect(callerOf).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  it.each([
    ['project-1', 'project-1'], [DISPATCHER_PROJECT_ID, undefined],
  ])('lists handoffs with the policy scope for %s', async (id, scope) => {
    find.mockResolvedValue({ ...agent, project: { ...agent.project, id } });
    const { run } = request('?cursor=a%3A50');
    expect(await run()).toEqual({ status: 200, body: { ...envelope, ...list } });
    expect(find).toHaveBeenCalledExactlyOnceWith(agentId);
    expect(readList).toHaveBeenCalledExactlyOnceWith(agentId, scope, expect.any(URLSearchParams), expect.any(Function));
    expect([...readList.mock.calls[0][2]]).toEqual([['cursor', 'a:50']]);
    expect(readTargets).not.toHaveBeenCalled();
  });

  it('passes the decoded agent and query to the targets reader and keeps the original epoch', async () => {
    const { ctx, run } = request('?id=a%2Bb');
    delete ctx.assertRecoveryCurrent;
    readTargets.mockImplementation(async () => { phone.epoch = 'run-2'; return targets; });
    expect(await run(handleMobileHandoffTargetsRoute)).toEqual({ status: 200, body: { ...envelope, ...targets } });
    expect(readTargets).toHaveBeenCalledExactlyOnceWith(agentId, expect.any(URLSearchParams), expect.any(Function));
    const [, query, current] = readTargets.mock.calls[0];
    expect([...query]).toEqual([['id', 'a+b']]);
    expect(readList).not.toHaveBeenCalled();
    generation.mockReturnValue(8);
    expect(current).toThrow(expect.objectContaining({ code: 'handoffs_changed', statusCode: 409 }));
  });

  it.each([null, { ...agent, config: { ...agent.config, disposedAt: '2026-02-01' } }])(
    'hides missing and disposed agents before either reader runs (%#)', async info => {
      find.mockResolvedValue(info);
      expect(await request().run()).toEqual(refusal(404, 'agent_not_found'));
      expect(readList).not.toHaveBeenCalled();
      expect(readTargets).not.toHaveBeenCalled();
    });

  it('limits the entire UTF-8 envelope to exactly 2 MiB', async () => {
    const limit = 2 * 1024 * 1024;
    const room = limit - Buffer.byteLength(JSON.stringify({ ...envelope, ...list, nextCursor: 'é' }));
    const full = { ...list, nextCursor: 'é' + 'x'.repeat(room) };
    readList.mockResolvedValueOnce(full).mockResolvedValueOnce({ ...full, nextCursor: full.nextCursor + 'x' });
    const answer = await request().run();
    expect(answer.status).toBe(200);
    expect(Buffer.byteLength(JSON.stringify(answer.body))).toBe(limit);
    expect(await request().run()).toEqual(refusal(413, 'handoffs_too_large'));
  });
});

describe('read lifetime and failures', () => {
  it('checks the original recovery scope before lookup', async () => {
    const { recovery, run } = request();
    recovery.mockImplementation(() => { throw new Error('expired'); });
    expect(await run()).toEqual(revoked);
    expect(find).not.toHaveBeenCalled();
  });

  it('stops before reading when the config changes during lookup', async () => {
    find.mockImplementation(async () => { generation.mockReturnValue(8); return agent; });
    expect(await request().run()).toEqual(changed);
    expect(readList).not.toHaveBeenCalled();
  });

  it('rechecks the waiting caller after lookup and exposes the same refusal to recovery', async () => {
    const { ctx, run } = request();
    find.mockImplementation(async () => { phone.waiting = false; return agent; });
    expect(await run()).toEqual(revoked);
    expect(callerOf).toHaveBeenCalledExactlyOnceWith(ctx);
    expect(readList).not.toHaveBeenCalled();
    expect(ctx.assertRecoveryCurrent).toThrow(expect.objectContaining({ code: 'authorization_revoked', statusCode: 403 }));
  });

  it('checks for drift inside the reader and retains the check for recovery', async () => {
    const { ctx, run } = request();
    readList.mockImplementation(async (_id, _project, _query, current) => {
      generation.mockReturnValue(8);
      current();
      throw new Error('read continued');
    });
    expect(await run()).toEqual(changed);
    expect(ctx.assertRecoveryCurrent).toThrow(expect.objectContaining({ code: 'handoffs_changed', statusCode: 409 }));
  });

  it('checks again after the reader returns and before handing off to the private writer', async () => {
    readTargets.mockImplementation(async () => { generation.mockReturnValue(8); return targets; });
    expect(await request().run(handleMobileHandoffTargetsRoute)).toEqual(changed);
  });

  it('withholds the serialized body if the generation changes at the last write', async () => {
    const { res, run } = request();
    res.setHeader.mockImplementation((name: string) => {
      if (name === 'Content-Type') generation.mockReturnValue(8);
    });
    expect(await run()).toEqual(revoked);
  });

  it('gives lost caller authority precedence over an unrelated store failure', async () => {
    readList.mockImplementation(async () => { phone.waiting = false; throw new Error('store failed'); });
    expect(await request().run()).toEqual(revoked);
  });

  it('preserves duplicate query keys for the reader and returns only its control error', async () => {
    readList.mockRejectedValue(new MobileControlError('invalid_query', 400, 'rejected', 'private detail'));
    expect(await request('?cursor=first&cursor=second').run()).toEqual(refusal(400, 'invalid_query'));
    expect(readList.mock.calls[0][2].getAll('cursor')).toEqual(['first', 'second']);
  });

  it('redacts unexpected failures even when they carry a status and code', async () => {
    find.mockRejectedValue(Object.assign(new Error('private path'), { statusCode: 500, code: 'EACCES' }));
    expect(await request().run()).toEqual(refusal(503, 'handoffs_unavailable'));
  });
});
