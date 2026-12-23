import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ScribeRun } from '../../../shared/scribe';
import { defaultGrants } from '../../../shared/default-grants';
import type { Grant } from '../../../shared/agent-grants';

const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  storeExists: true,
  enabled: true,
  grants: [] as unknown[],
  known: new Map<string, { projectPath: string; name?: string; parentAgentId?: string; scribe?: true; quick?: true }>(),
}));
vi.mock('../agent-config', () => ({ listDurable: async () => h.rows }));
vi.mock('../fs-utils', () => ({ pathExists: async () => h.storeExists }));
vi.mock('../dispatcher/dispatcher-paths', () => ({ getDispatcherHelpersPath: () => '/helpers' }));
vi.mock('../dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => 'disp', isDispatcherEnabled: () => h.enabled }));
vi.mock('../agent-grants-service', () => ({ grantsFromFacts: () => h.grants }));
vi.mock('../app-event-sources', () => ({ knownAgents: () => h.known }));
vi.mock('../project-store', () => ({ list: async () => [{ id: 'p1', name: 'one', displayName: 'One', path: '/one' }, { id: 'p2', name: 'two', path: '/two' }] }));
vi.mock('../persisted-bindings', () => ({ startingTools: (tools: object) => tools }));

import { CONNECTION_TOOLS } from '../../../shared/connection-grants';
import { dispatcherMayRead, isLiveScribe, scribeBindings, scribeBindingSource, storedScribes } from './scribe-watch';

const run = (over: Partial<ScribeRun> = {}): ScribeRun => ({
  title: 'Night', brief: 'Watch', agentIds: ['lead'], projectIds: [], remoteAgents: [], wakeMinutes: 30, startedAt: 1, endsAt: Date.now() + 60_000, ...over,
});
const row = (id: string, over: Partial<DurableAgentConfig> = {}): DurableAgentConfig => ({
  id, name: `scribe-${id}`, color: 'indigo', createdAt: '2026-12-23T00:00:00Z', parentAgentId: 'disp', controllerHelper: true, scribe: true, scribeRun: run(), ...over,
}) as DurableAgentConfig;
const pairs = async () => (await scribeBindings()).map((binding) => `${binding.agentId}>${binding.targetId}`).sort();
const GRANTS = defaultGrants({ dispatcher: true, helper: false, orchestrates: true, crossProject: true });

beforeEach(() => {
  h.rows = [row('s1')];
  h.storeExists = true;
  h.enabled = true;
  h.grants = GRANTS;
  h.known.clear();
  h.known.set('lead', { projectPath: '/one', name: 'Lead' });
  h.known.set('dev', { projectPath: '/one', name: 'Dev' });
  h.known.set('far', { projectPath: '/two', name: 'Far' });
});

describe('what a Scribe may read', () => {
  it('is only the agents it watches, with only the read tools on', async () => {
    const [binding, ...rest] = await scribeBindings();
    expect(rest).toEqual([]);
    expect(binding).toMatchObject({ agentId: 's1', targetId: 'lead', targetKind: 'agent', targetName: 'Lead', projectName: 'One' });
    expect(CONNECTION_TOOLS.map(({ tool }) => tool).filter((tool) => !binding.disabledTools?.includes(tool))).toEqual(['get_status', 'read_output', 'check_connectivity']);
    // Wake is off unless named.
    expect(binding.enabledTools).toEqual([]);
  });

  it('follows a watched project: an agent that joins is read, one that leaves is not', async () => {
    h.rows = [row('s1', { scribeRun: run({ agentIds: [], projectIds: ['p1'] }) })];
    expect(await pairs()).toEqual(['s1>dev', 's1>lead']);
    h.known.set('new', { projectPath: '/one', name: 'New' });
    h.known.set('dev', { projectPath: '/two', name: 'Dev' });
    expect(await pairs()).toEqual(['s1>lead', 's1>new']);
  });

  it('is never a Scribe or a quick agent', async () => {
    h.rows = [row('s1', { scribeRun: run({ agentIds: ['s1', 's2', 'q'], projectIds: ['p1'] }) })];
    h.known.clear();
    h.known.set('s1', { projectPath: '/one', scribe: true });
    h.known.set('s2', { projectPath: '/one', scribe: true });
    h.known.set('q', { projectPath: '/one', quick: true });
    expect(await pairs()).toEqual([]);
  });

  it.each([
    ['its time is up', () => { h.rows = [row('s1', { scribeRun: run({ endsAt: Date.now() - 1 }) })]; }],
    ['it was disposed', () => { h.rows = [row('s1', { disposedAt: '2026-12-23T00:00:00Z' })]; }],
    ['it has no owner', () => { h.rows = [row('s1', { parentAgentId: undefined })]; }],
    ['its creation failed', () => { h.rows = [row('s1', { creation: { state: 'failed', startedAt: '' } as DurableAgentConfig['creation'] })]; }],
    ['it is from the first version', () => { h.rows = [row('s1', { scribeRun: undefined })]; }],
    ['its saved list can\'t be read', () => { h.rows = [row('s1', { scribeRun: run({ agentIds: 'lead' as never }) })]; }],
    ['it isn\'t a Scribe', () => { h.rows = [row('s1', { scribe: undefined })]; }],
    ['the Dispatcher is off', () => { h.enabled = false; }],
    ['the Dispatcher may no longer read', () => { h.grants = (GRANTS as Grant[]).filter((grant) => grant.action !== 'agent.read'); }],
    ['the Dispatcher has no helpers', () => { h.storeExists = false; }],
  ])('is nothing once %s', async (_why, change) => {
    expect(await pairs()).toEqual(['s1>lead']);
    change();
    expect(await pairs()).toEqual([]);
  });

  it('is taken away when it is no longer derived', () => {
    expect(scribeBindingSource).toMatchObject({ id: 'scribes', prune: true });
  });
});

describe('the saved Scribes', () => {
  it('include ended ones, so they can still be cleaned up, but not deleted ones or other helpers', async () => {
    h.rows = [row('live'), row('ended', { scribeRun: run({ endsAt: 1 }) }), row('gone', { disposedAt: '2026-12-23T00:00:00Z' }), row('helper', { scribe: undefined })];
    const rows = await storedScribes();
    expect(rows.map(({ id }) => id)).toEqual(['live', 'ended']);
    expect(rows.map((r) => isLiveScribe(r))).toEqual([true, false]);
  });

  it('need the Dispatcher\'s own right to read a project', () => {
    expect(dispatcherMayRead('project.read', { kind: 'project', projectPath: '/one' })).toBe(true);
    h.grants = [];
    expect(dispatcherMayRead('project.read', { kind: 'project', projectPath: '/one' })).toBe(false);
  });
});
