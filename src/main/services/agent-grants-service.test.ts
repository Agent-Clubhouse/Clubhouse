import { getDurableConfig } from './agent-config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';

const mocks = vi.hoisted(() => ({
  config: {} as Partial<DurableAgentConfig>,
  setOrchestrationPolicy: vi.fn(async (_p: string, _a: string, patch: Record<string, unknown>) => {
    mocks.config = { ...mocks.config, orchestration: { ...mocks.config.orchestration, ...patch } } as Partial<DurableAgentConfig>;
    return { ok: true, message: '' };
  }),
  changes: undefined as unknown,
}));
vi.mock('./agent-config', () => ({ getDurableConfig: vi.fn(async () => mocks.config) }));
vi.mock('./orchestration-policy', () => ({ setOrchestrationPolicy: mocks.setOrchestrationPolicy }));
vi.mock('./agent-grants-store', () => ({
  getAgentGrantChanges: () => mocks.changes,
  getAgentGrantHistory: () => [],
  readAgentGrantChangesForDisplay: () => ({ state: 'ok', value: mocks.changes, inputs: [] }),
  updateAgentGrantChanges: vi.fn(async (_id: string, fn: (c: unknown, rev: string, hist: readonly unknown[]) => unknown) => {
    mocks.changes = fn(mocks.changes, 'rev-0', []);
    return mocks.changes;
  }),
}));
const changes = vi.hoisted(() => [] as unknown[]);
vi.mock('./grant-telemetry', () => ({ recordGrantChange: (c: unknown) => { changes.push(c); } }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  isDispatcherAgentId: () => false,
  resolveDispatcherIdentity: (projectPath: string, agentId: string) => ({ projectPath, agentId }),
}));

import { agentHoldsAction, applyTemplateGrants, effectiveAgentGrants, readAgentGrants, setAgentGrant } from './agent-grants-service';

const row = (view: Awaited<ReturnType<typeof readAgentGrants>>, action: string, kind: string) =>
  view.rows.find((r) => r.action === action && r.target.kind === kind);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.config = { id: 'o1', name: 'Orch', orchestration: { orchestrate: true, control: 'hands-off' } } as Partial<DurableAgentConfig>;
  mocks.changes = undefined;
});

describe('a template\'s permissions are limited as they are saved', () => {
  const read = { action: 'connection.read', target: { kind: 'any' } } as const;

  it('works the limit out when the save runs, and records what was saved', async () => {
    let limit: 'allow' | 'off' = 'allow';
    const { updateAgentGrantChanges } = await import('./agent-grants-store');
    vi.mocked(updateAgentGrantChanges).mockImplementationOnce(async (_id, fn) => {
      limit = 'off';
      const next = fn(mocks.changes as never, 'rev-0', []);
      mocks.changes = next;
      return next;
    });
    changes.length = 0;
    await applyTemplateGrants('o1', [{ ...read, mode: 'allow' }], undefined, (grants) => grants.map((g) => ({ ...g, mode: limit })));
    expect(mocks.changes).toEqual({ changes: [], template: [{ ...read, mode: 'off' }] });
    expect(changes).toEqual([{ agentId: 'o1', layer: 'template', mode: 'off', actions: ['connection.read'] }]);
  });

  it('saves what it was given when there is no limit', async () => {
    await applyTemplateGrants('o1', [{ ...read, mode: 'allow' }]);
    expect(mocks.changes).toEqual({ changes: [], template: [{ ...read, mode: 'allow' }] });
  });
});

describe('start and dispose rows follow the approval setting (#2970)', () => {
  it('shows the setting\'s modes', async () => {
    mocks.config = { ...mocks.config, orchestration: { orchestrate: true, control: 'ask-before-start' } };
    const view = await readAgentGrants('/p', 'o1');
    expect(row(view, 'agent.create', 'project')?.mode).toBe('ask');
    expect(row(view, 'agent.dispose', 'my_helpers')?.mode).toBe('allow');
  });

  it('Ask first on starting helpers changes the setting, not a saved permission', async () => {
    const view = await setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'ask' });
    expect(mocks.setOrchestrationPolicy).toHaveBeenCalledWith('/p', 'o1', { control: 'ask-before-start' });
    expect(mocks.changes).toBeUndefined();
    expect(row(view, 'agent.create', 'project')?.mode).toBe('ask');
  });

  it('Ask first on removing asks for everything; Allow on both goes back to hands-off', async () => {
    await setAgentGrant('/p', 'o1', { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'ask' });
    expect(mocks.config.orchestration?.control).toBe('ask-everything');
    await setAgentGrant('/p', 'o1', { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'allow' });
    expect(mocks.config.orchestration?.control).toBe('ask-before-start');
    await setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'allow' });
    expect(mocks.config.orchestration?.control).toBe('hands-off');
  });

  it('refuses Allow on starting while removing asks, which has no setting, rather than doing nothing', async () => {
    mocks.config = { ...mocks.config, orchestration: { orchestrate: true, control: 'ask-everything' } };
    await expect(setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'allow' })).rejects.toThrow(/Set Delete agents and remove helpers to Allow first/);
    expect(mocks.setOrchestrationPolicy).not.toHaveBeenCalled();
  });

  it('keeps the template\'s layer when a Helper control row changes (#2971)', async () => {
    mocks.changes = { changes: [], template: [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'off' }] };
    await setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'ask' });
    expect(mocks.changes).toEqual({ changes: [], template: [{ action: 'agent.message', target: { kind: 'connected' }, mode: 'off' }] });
  });

  it('drops a change saved on the row before it followed the setting', async () => {
    mocks.changes = { changes: [
      { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'ask', by: 'user', at: 't' },
      { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow', by: 'user', at: 't' },
    ] };
    await setAgentGrant('/p', 'o1', { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'allow' });
    expect(mocks.changes).toEqual({ changes: [expect.objectContaining({ action: 'settings.app.write' })] });
  });

  it('starting helpers anywhere is the setting\'s row only with cross-project helpers on', async () => {
    await expect(setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'ask' })).resolves.toBeDefined();
    expect(mocks.setOrchestrationPolicy).not.toHaveBeenCalled();
  });

  it('Off is refused: turning off orchestration is how', async () => {
    await expect(setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'off' })).rejects.toThrow(/Let this agent orchestrate/);
    expect(mocks.setOrchestrationPolicy).not.toHaveBeenCalled();
  });

  it('records a change once, and not a save that changes nothing (#2973)', async () => {
    changes.length = 0;
    await setAgentGrant('/p', 'o1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' });
    await setAgentGrant('/p', 'o1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' });
    expect(changes).toEqual([expect.objectContaining({ agentId: 'o1', layer: 'own', mode: 'ask', action: 'settings.app.write' })]);
  });

  it('other rows save as before', async () => {
    await setAgentGrant('/p', 'o1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' });
    expect(mocks.setOrchestrationPolicy).not.toHaveBeenCalled();
    expect(mocks.changes).toMatchObject({ changes: [{ action: 'settings.app.write', mode: 'ask', by: 'user' }] });
  });
});

describe('agentHoldsAction (#3344)', () => {
  it('holds it by default only toward other computers\' Dispatchers while connected to the Dispatcher (#3455)', () => {
    const connected = { ...mocks.config, orchestration: { orchestrate: true, connectToDispatcher: true } } as DurableAgentConfig;
    expect(agentHoldsAction('o1', connected, 'handoff.offer')).toBe(true);
  });

  it('is false for an agent whose handoff.offer is Off, and true once it is Ask first or Allow', async () => {
    mocks.config = { ...mocks.config, orchestration: { orchestrate: true, control: 'hands-off', connectToDispatcher: false } } as Partial<DurableAgentConfig>;
    const config = mocks.config as DurableAgentConfig;
    expect(agentHoldsAction('o1', config, 'handoff.offer')).toBe(false);
    const offer = (await readAgentGrants('/p', 'o1')).rows.find((r) => r.action === 'handoff.offer');
    expect(offer).toBeDefined();
    await setAgentGrant('/p', 'o1', { action: 'handoff.offer', target: offer!.target, mode: 'ask' });
    expect(agentHoldsAction('o1', config, 'handoff.offer')).toBe(true);
    await setAgentGrant('/p', 'o1', { action: 'handoff.offer', target: offer!.target, mode: 'allow' });
    expect(agentHoldsAction('o1', config, 'handoff.offer')).toBe(true);
  });
});

it('refuses grant authority from an unverifiable primary rather than an older backup (#3686)', async () => {
  vi.mocked(getDurableConfig).mockImplementationOnce(async (_p, _id, options) => {
    if (options?.forLaunch) throw new Error('Cannot verify the saved execution policy');
    return mocks.config as DurableAgentConfig;
  });
  await expect(effectiveAgentGrants('/p', 'o1')).rejects.toThrow('Cannot verify');
  expect(getDurableConfig).toHaveBeenCalledWith('/p', 'o1', { forLaunch: true });
});

describe('agent.observe and facts.scribe in agent-grants-service (#4750)', () => {
  it('exposes agent.observe Off rows for an ordinary agent and lets the user toggle them', async () => {
    mocks.config = { id: 'plain', name: 'Plain' } as Partial<DurableAgentConfig>;
    const initial = await readAgentGrants('/p', 'plain');
    expect(row(initial, 'agent.observe', 'app')).toMatchObject({ mode: 'off', defaultMode: 'off', source: 'none' });
    const updated = await setAgentGrant('/p', 'plain', { action: 'agent.observe', target: { kind: 'app' }, mode: 'allow' });
    expect(row(updated, 'agent.observe', 'app')).toMatchObject({ mode: 'allow', source: 'user' });
  });

  it('lets a scribe helper only read and message its parent, and refuses mutating grants', async () => {
    mocks.config = { id: 'scribe-1', name: 'Scribe', parentAgentId: 'disp', scribe: true } as Partial<DurableAgentConfig>;
    const effective = await effectiveAgentGrants('/p', 'scribe-1');
    expect(effective.map((g) => `${g.action}@${g.target.kind}`).sort()).toEqual(['agent.message@parent', 'agent.observe@app', 'agent.observe@connected', 'agent.read@connected']);
    await expect(setAgentGrant('/p', 'scribe-1', { action: 'agent.message', target: { kind: 'parent' }, mode: 'off' })).rejects.toThrow('This permission is always on.');
    await expect(setAgentGrant('/p', 'scribe-1', { action: 'agent.message', target: { kind: 'connected' }, mode: 'allow' })).rejects.toThrow(/observe-only/i);
    await expect(setAgentGrant('/p', 'scribe-1', { action: 'agent.wake', target: { kind: 'any' }, mode: 'allow' })).rejects.toThrow(/observe-only/i);
    const narrowed = await setAgentGrant('/p', 'scribe-1', { action: 'agent.observe', target: { kind: 'app' }, mode: 'off' });
    expect(row(narrowed, 'agent.observe', 'app')?.mode).toBe('off');
  });
});

it.each(['connection.manage', 'connection.read'] as const)('locks a narrower view only under an explicit wider view Allow: %s', async action => {
  mocks.changes = { changes: [{ action, target: { kind: 'any' }, mode: 'allow' }] };
  const view = await readAgentGrants('/p', 'o1');
  const own = row(view, 'connection.read', 'self');
  expect(own?.coveredBy).toBe(action === 'connection.read' ? 'connection.read@any' : undefined);
  const save = setAgentGrant('/p', 'o1', { action: 'connection.read', target: { kind: 'self' }, mode: 'off' });
  if (action === 'connection.read') {
    await expect(save).rejects.toThrow('A wider permission');
    expect(mocks.changes).toEqual({ changes: [{ action, target: { kind: 'any' }, mode: 'allow' }] });
  } else {
    const own = row(await save, 'connection.read', 'self');
    expect(own).toMatchObject({ mode: 'off', source: 'user' });
    expect(own?.coveredBy).toBeUndefined();
  }
});

it.each(['ask', 'off'] as const)('uses the agent project for its own view row when that project is explicitly %s', async mode => {
  mocks.changes = { changes: [{ action: 'connection.read', target: { kind: 'project', project: { path: '/p' } }, mode }] };
  const here = await readAgentGrants('/p', 'o1');
  expect(row(here, 'connection.read', 'self')).toMatchObject({ mode, followsConnections: false });
  const elsewhere = await readAgentGrants('/q', 'o1');
  expect(row(elsewhere, 'connection.read', 'self')).toMatchObject({ mode: 'allow', followsConnections: true });
  const saved = await setAgentGrant('/p', 'o1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' });
  expect(row(saved, 'connection.read', 'self')).toMatchObject({ mode, followsConnections: false });
});
