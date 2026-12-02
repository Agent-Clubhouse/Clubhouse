/** list_pending_approvals (#4011): what Needs you shows, read-only, with only the agreed fields. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const registered = vi.hoisted(() => new Map<string, { handler: (agentId: string, args: Record<string, unknown>) => Promise<unknown>; options: unknown }>());
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp' }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('../../agent-config', () => ({ getDurableConfig: vi.fn() }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('../ask-first', () => ({ agentNameOf: () => 'agent' }));
vi.mock('../grant-check', () => ({ callerGrants: () => [] }));
const places = vi.hoisted(() => ({ projects: [{ id: 'p1', path: '/p' }, { id: 'q1', path: '/q' }] }));
vi.mock('../../project-store', () => ({ list: async () => places.projects }));
vi.mock('../../dispatcher/dispatcher-service', () => ({ getDispatcherState: () => ({ enabled: false, running: false }), getDispatcherPath: () => '/dispatcher', getDispatcherChatPath: () => '/dispatcher-chat' }));
const remote = vi.hoisted(() => ({ caller: undefined as unknown, computers: [] as unknown[] }));
vi.mock('../../annex-agent-calls', () => ({ currentRemoteCaller: () => remote.caller }));
vi.mock('./remote-snapshots', () => ({ cachedComputers: () => remote.computers }));
vi.mock('../tool-registry', () => ({
  registerGlobalTool: (name: string, _definition: unknown, handler: (agentId: string, args: Record<string, unknown>) => Promise<unknown>, options: unknown) => registered.set(name, { handler, options }),
}));

import { registerGrantRequestTools } from './grant-request-tools';
import { recordGrantRequest, _resetGrantRequestsForTesting } from '../../grant-requests';
import { GRANT_REQUEST_TTL_MS } from '../../../../shared/grant-requests';

const list = async () => JSON.parse(((await registered.get('list_pending_approvals')!.handler('dispatcher', {})) as { content: Array<{ text: string }> }).content[0].text);

describe('list_pending_approvals', () => {
  beforeEach(() => { remote.caller = undefined; remote.computers = []; registered.clear(); _resetGrantRequestsForTesting(); registerGrantRequestTools(); });
  afterEach(() => { vi.useRealTimers(); _resetGrantRequestsForTesting(); });

  it('needs agent.read on the app in the Dispatcher group', () => {
    expect(registered.get('list_pending_approvals')!.options).toEqual({ group: 'dispatcher', grant: { actions: ['agent.read'], target: 'app' } });
  });

  it('projects only the agreed fields, oldest first', async () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse('2026-12-01T10:00:00Z'));
    recordGrantRequest('first', {
      kind: 'call', agentId: 'a1', agentName: 'Scout', projectPath: '/p', actions: ['agent.create'], where: '/p', toolName: 'start_helper',
      details: 'SECRET-DETAILS', detail: 'Start a helper in Atlas.', argumentsText: '{"SECRET":"ARGS"}', reason: 'SECRET-REASON',
      callerContext: { address: 'x@y', toolName: 'start_helper', argsDigest: 'SECRET-DIGEST' },
    });
    vi.setSystemTime(Date.parse('2026-12-01T10:00:01Z'));
    recordGrantRequest('second', { kind: 'grant', agentId: 'a2', agentName: 'Builder', projectPath: '/q', actions: ['settings.app.read'], where: 'the app', reason: 'SECRET-REASON-2' });
    const { approvals } = await list();
    expect(approvals.map((row: { agentName: string }) => row.agentName)).toEqual(['Scout', 'Builder']);
    expect(Object.keys(approvals[0]).sort()).toEqual(['actions', 'agentName', 'createdAt', 'detail', 'expiresAt', 'kind', 'requestId', 'toolName', 'where']);
    expect(Object.keys(approvals[1]).sort()).toEqual(['actions', 'agentName', 'createdAt', 'expiresAt', 'kind', 'requestId', 'where']);
    expect(JSON.stringify(approvals)).not.toMatch(/SECRET/);
  });

  it('lists only what Needs you shows, and caps each detail', async () => {
    recordGrantRequest('unplaced', { kind: 'grant', agentId: 'a3', agentName: 'Ghost', projectPath: '/not-registered', actions: ['agent.read'], where: '/x' });
    recordGrantRequest('long', { kind: 'call', agentId: 'a1', agentName: 'Scout', projectPath: '/p', actions: ['agent.read'], where: '/p', toolName: 't', detail: 'd'.repeat(2000) });
    const { approvals } = await list();
    expect(approvals.map((row: { agentName: string }) => row.agentName)).toEqual(['Scout']);
    expect(approvals[0].detail.length).toBeLessThanOrEqual(501);
  });

  it('keeps the local expiry sweep: an expired request is not listed', async () => {
    vi.useFakeTimers(); vi.setSystemTime(Date.parse('2026-12-01T10:00:00Z'));
    recordGrantRequest('old', { kind: 'grant', agentId: 'a1', agentName: 'Scout', projectPath: '/p', actions: ['agent.read'], where: '/p' });
    expect((await list()).approvals).toHaveLength(1);
    vi.setSystemTime(Date.parse('2026-12-01T10:00:00Z') + GRANT_REQUEST_TTL_MS + 1);
    expect((await list()).approvals).toEqual([]);
  });

  it('adds each other computer\'s Needs you with its age, unreported as null, expired dropped; never for a remote read', async () => {
    const now = Date.now(), freshness = { connection: 'connected', snapshot: { source: 'connected', as_of: null, age_seconds: null } };
    const row = (requestId: string, expiresAt: string) => ({ requestId, kind: 'call', agent: { agentId: 'x', name: 'Scout' }, where: '/p', actions: ['agent.create'],
      toolName: 'start_helper', detail: 'd'.repeat(900), arguments: '{"SECRET":1}', reason: 'SECRET', requestedAt: new Date(now).toISOString(), expiresAt });
    remote.computers = [
      { machine: { fingerprint: 'aa', name: 'Mini' }, freshness, data: null },
      { machine: { fingerprint: 'bb', name: 'Studio' }, freshness, data: { grantRequests: [row('live', new Date(now + 60_000).toISOString()), row('gone', new Date(now - 1).toISOString())] } },
    ];
    const body = await list();
    expect(body.other_computers[0]).toEqual({ machine: { fingerprint: 'aa', name: 'Mini' }, ...freshness, approvals: null });
    expect(body.other_computers[1].approvals.map((r: { requestId: string }) => r.requestId)).toEqual(['live']);
    expect(body.other_computers[1].approvals[0].detail.length).toBeLessThanOrEqual(501);
    expect(JSON.stringify(body)).not.toMatch(/SECRET/);
    remote.caller = { agentId: 'theirs', machineId: 'bb' };
    expect(await list()).not.toHaveProperty('other_computers');
  });
});
