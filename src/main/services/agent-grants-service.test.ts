import { getDurableConfig } from './agent-config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';

const mocks = vi.hoisted(() => ({
  config: {} as Partial<DurableAgentConfig> | null,
  setOrchestrationPolicy: vi.fn(async (_p: string, _a: string, patch: Record<string, unknown>) => {
    mocks.config = { ...mocks.config, orchestration: { ...mocks.config?.orchestration, ...patch } } as Partial<DurableAgentConfig>;
    return { ok: true, message: '' };
  }),
  changes: undefined as unknown,
  history: [] as unknown[] | undefined,
  revision: 'rev-0',
  displayChanges: undefined as unknown,
  personSurface: true,
  dispatcherIds: new Set<string>(),
  dispatcherAlias: new Map<string, { projectPath: string; agentId: string }>(),
  dropCallApprovalsFor: vi.fn(),
  withdrawPendingGrantRequestsFor: vi.fn(),
  appendSettingsAudit: vi.fn(),
}));
vi.mock('./agent-config', () => ({ getDurableConfig: vi.fn(async () => mocks.config) }));
vi.mock('./orchestration-policy', () => ({ setOrchestrationPolicy: mocks.setOrchestrationPolicy }));
vi.mock('./grant-requests', () => ({
  dropCallApprovalsFor: (...args: unknown[]) => mocks.dropCallApprovalsFor(...args),
  withdrawPendingGrantRequestsFor: (...args: unknown[]) => mocks.withdrawPendingGrantRequestsFor(...args),
}));
vi.mock('./settings-audit', () => ({
  appendSettingsAudit: (...args: unknown[]) => mocks.appendSettingsAudit(...args),
  currentSettingsOrigin: () => ({ origin: 'test' }),
}));
vi.mock('./agent-grants-store', () => ({
  getAgentGrantChanges: () => mocks.changes,
  getAgentGrantHistory: () => mocks.history,
  isPersonSettingsSurface: () => mocks.personSurface,
  readAgentGrantChangesForDisplay: () => mocks.displayChanges ?? { state: 'ok', value: mocks.changes, inputs: [] },
  updateAgentGrantChanges: vi.fn(async (
    _id: string,
    fn: (c: unknown, rev: string, hist: readonly unknown[]) => unknown,
    _pre?: unknown,
    _a4?: unknown,
    opts?: { bySelf?: boolean; updateHistory?: (h: readonly unknown[]) => unknown[] },
  ) => {
    mocks.changes = fn(mocks.changes, mocks.revision, mocks.history ?? []);
    if (opts?.updateHistory) {
      mocks.history = opts.updateHistory(mocks.history ?? []);
    }
    return mocks.changes;
  }),
}));
const changes = vi.hoisted(() => [] as unknown[]);
vi.mock('./grant-telemetry', () => ({ recordGrantChange: (c: unknown) => { changes.push(c); } }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  isDispatcherAgentId: (id: string) => mocks.dispatcherIds.has(id),
  resolveDispatcherIdentity: (projectPath: string, agentId: string) =>
    mocks.dispatcherAlias.get(agentId) ?? { projectPath, agentId },
}));

import {
  agentHoldsAction,
  applySelfGrantChange,
  applyTemplateGrants,
  carriedAgentGrants,
  controlRow,
  effectiveAgentGrants,
  effectiveAgentGrantsForInspection,
  GrantChangeStaleError,
  grantsFromFacts,
  GrantUndoError,
  inspectAgentGrantRow,
  readAgentGrants,
  readAgentHoldsActionForDisplay,
  readAgentReachForDisplay,
  resetAgentGrants,
  setAgentGrant,
  templateLayerGrants,
  undoAgentGrantChange,
} from './agent-grants-service';
import { GRANT_REQUEST_REASON_MAX } from '../../shared/grant-requests';
import { updateAgentGrantChanges } from './agent-grants-store';
import { AgentNotFoundError } from './agent-errors';
import type { DisplayReceipt } from './display-settings';
import type { AgentGrantChanges, GrantChangeHistoryEntry } from '../../shared/agent-grant-changes';

const row = (view: Awaited<ReturnType<typeof readAgentGrants>>, action: string, kind: string) =>
  view.rows.find((r) => r.action === action && r.target.kind === kind);

beforeEach(() => {
  vi.clearAllMocks();
  changes.length = 0;
  mocks.config = { id: 'o1', name: 'Orch', orchestration: { orchestrate: true, control: 'hands-off' } } as Partial<DurableAgentConfig>;
  mocks.changes = undefined;
  mocks.history = [];
  mocks.revision = 'rev-0';
  mocks.displayChanges = undefined;
  mocks.personSurface = true;
  mocks.dispatcherIds.clear();
  mocks.dispatcherAlias.clear();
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

describe('controlRow and orchestration policy edge cases', () => {
  it('maps only orchestrator own/cross-project create and my_helpers dispose rows, never Dispatcher or non-orchestrator', () => {
    const createOwn = { action: 'agent.create' as const, target: { kind: 'project' as const, project: 'own' as const } };
    const createAny = { action: 'agent.create' as const, target: { kind: 'project' as const, project: 'any' as const } };
    const createLiteral = { action: 'agent.create' as const, target: { kind: 'project' as const, project: { path: '/p' } } };
    const createNonProject = { action: 'agent.create' as const, target: { kind: 'any' as const } };
    const otherProject = { action: 'project.read' as const, target: { kind: 'project' as const, project: 'own' as const } };
    const disposeHelpers = { action: 'agent.dispose' as const, target: { kind: 'my_helpers' as const } };
    const disposeAny = { action: 'agent.dispose' as const, target: { kind: 'any' as const } };
    const otherHelpers = { action: 'agent.read' as const, target: { kind: 'my_helpers' as const } };

    expect(controlRow(createOwn, { dispatcher: true, orchestrates: true, crossProject: true })).toBeNull();
    expect(controlRow(createOwn, { dispatcher: false, orchestrates: false, crossProject: false })).toBeNull();
    expect(controlRow(createOwn, { dispatcher: false, orchestrates: true, crossProject: false })).toBe('create');
    expect(controlRow(createAny, { dispatcher: false, orchestrates: true, crossProject: false })).toBeNull();
    expect(controlRow(createAny, { dispatcher: false, orchestrates: true, crossProject: true })).toBe('create');
    expect(controlRow(createLiteral, { dispatcher: false, orchestrates: true, crossProject: true })).toBeNull();
    expect(controlRow(createNonProject, { dispatcher: false, orchestrates: true, crossProject: true })).toBeNull();
    expect(controlRow(otherProject, { dispatcher: false, orchestrates: true, crossProject: true })).toBeNull();
    expect(controlRow(disposeHelpers, { dispatcher: false, orchestrates: true, crossProject: false })).toBe('dispose');
    expect(controlRow(disposeAny, { dispatcher: false, orchestrates: true, crossProject: false })).toBeNull();
    expect(controlRow(otherHelpers, { dispatcher: false, orchestrates: true, crossProject: false })).toBeNull();
  });

  it('propagates setOrchestrationPolicy failure, drops cross-project create overrides, and records origin and withdrawals', async () => {
    mocks.setOrchestrationPolicy.mockResolvedValueOnce({ ok: false, message: 'policy locked' });
    await expect(setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'ask' }))
      .rejects.toThrow('policy locked');

    mocks.changes = {
      changes: [
        { action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'ask', by: 'user', at: 't' },
        { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow', by: 'user', at: 't' },
      ],
    };
    await setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'ask' }, { by: 'dispatcher' });
    expect(mocks.dropCallApprovalsFor).toHaveBeenCalledWith('o1');
    expect(mocks.withdrawPendingGrantRequestsFor).toHaveBeenCalledWith('o1');
    expect(mocks.changes).toEqual({ changes: [expect.objectContaining({ action: 'settings.app.write' })] });
    expect(changes).toContainEqual(expect.objectContaining({ agentId: 'o1', layer: 'control', mode: 'ask', origin: 'dispatcher' }));

    changes.length = 0;
    await setAgentGrant('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'allow' });
    expect(changes).toContainEqual(expect.objectContaining({ agentId: 'o1', layer: 'control', mode: 'allow', origin: 'user' }));
  });
});

describe('factsOf role precedence and inspection', () => {
  it('enforces dispatcher > scribe > orchestration/helper precedence in effective grants', async () => {
    mocks.dispatcherIds.add('disp');
    mocks.config = { id: 'disp', name: 'Disp', scribe: true, orchestration: { orchestrate: false, crossProjectHelpers: false } } as Partial<DurableAgentConfig>;
    const dispView = await readAgentGrants('/p', 'disp');
    expect(dispView.dispatcher).toBe(true);
    expect(dispView.orchestrates).toBe(true);
    expect((await effectiveAgentGrants('/p', 'disp')).some((g) => g.action === 'project.read' && g.target.kind === 'project' && g.target.project === 'any')).toBe(true);

    // Scribe cannot orchestrate or connect to Dispatcher even if orchestration flags are on.
    mocks.config = { id: 'scr', name: 'Scribe', scribe: true, orchestration: { orchestrate: true, crossProjectHelpers: true, connectToDispatcher: true } } as Partial<DurableAgentConfig>;
    const scrView = await readAgentGrants('/p', 'scr');
    expect(scrView.orchestrates).toBe(false);
    expect((await effectiveAgentGrants('/p', 'scr')).some((g) => g.action === 'handoff.offer')).toBe(false);

    // Helper cannot be dispatcherConnected even if connectToDispatcher is true.
    mocks.config = { id: 'h1', name: 'Helper', parentAgentId: 'o1', orchestration: { orchestrate: false, crossProjectHelpers: true, connectToDispatcher: true } } as Partial<DurableAgentConfig>;
    expect(agentHoldsAction('h1', mocks.config as DurableAgentConfig, 'handoff.offer')).toBe(false);
    expect((await readAgentGrants('/p', 'h1')).orchestrates).toBe(false);

    // Plain agent with orchestrate:false and crossProjectHelpers:true does not gain cross-project project.read.
    mocks.config = { id: 'p1', name: 'Plain', orchestration: { orchestrate: false, crossProjectHelpers: true, connectToDispatcher: false } } as Partial<DurableAgentConfig>;
    expect((await effectiveAgentGrants('/p', 'p1')).some((g) => g.action === 'project.read' && g.target.kind === 'project' && g.target.project === 'any')).toBe(false);

    // Orchestrator with crossProjectHelpers:true gains cross-project project.read.
    mocks.config = { id: 'cp1', name: 'Cross', orchestration: { orchestrate: true, crossProjectHelpers: true } } as Partial<DurableAgentConfig>;
    expect((await effectiveAgentGrants('/p', 'cp1')).some((g) => g.action === 'project.read' && g.target.kind === 'project' && g.target.project === 'any')).toBe(true);
  });

  it('handles missing agent config, unverified display state, history omission, and passive inspection', async () => {
    mocks.config = null;
    await expect(readAgentGrants('/p', 'missing')).rejects.toBeInstanceOf(AgentNotFoundError);

    mocks.config = { id: 'o1', name: 'Orch', orchestration: { orchestrate: false, connectToDispatcher: false } } as Partial<DurableAgentConfig>;
    mocks.history = undefined;
    const noHist = await readAgentGrants('/p', 'o1');
    expect('history' in noHist).toBe(false);

    const entry: GrantChangeHistoryEntry = {
      id: 'gh_11111111-1111-1111-1111-111111111111',
      at: '2026-01-01T00:00:00.000Z',
      action: 'settings.app.write',
      target: { kind: 'app' },
      beforeMode: 'off',
      afterMode: 'ask',
      by: 'user',
    };
    mocks.history = [entry];
    const withHist = await readAgentGrants('/p', 'o1');
    expect(withHist.history).toEqual([entry]);

    // Unverified saved state restricts connection.read fallback in viewOf and agentHoldsAction.
    mocks.displayChanges = { state: 'unavailable', reason: 'corrupt', inputs: [] };
    const unverifiedView = await readAgentGrants('/p', 'o1');
    expect(row(unverifiedView, 'connection.read', 'self')?.mode).toBe('ask');
    expect(agentHoldsAction('o1', mocks.config as DurableAgentConfig, 'connection.read')).toBe(true);
    mocks.changes = { changes: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'off' }] };
    expect(agentHoldsAction('o1', mocks.config as DurableAgentConfig, 'connection.read')).toBe(false);

    // effectiveAgentGrantsForInspection refuses when display read is not ok, succeeds when ok.
    expect(() => effectiveAgentGrantsForInspection('o1', mocks.config as DurableAgentConfig)).toThrow('Saved grants unavailable.');
    mocks.displayChanges = { state: 'ok', value: mocks.changes, inputs: [] };
    const inspected = effectiveAgentGrantsForInspection('o1', mocks.config as DurableAgentConfig);
    expect(inspected).toEqual(grantsFromFacts('o1', {
      dispatcher: false, dispatcherConnected: false, helper: false, orchestrates: false, crossProject: false, control: 'hands-off',
    }));
  });
});

describe('inspectAgentGrantRow and widerRow coverage', () => {
  it('reports coveredBy/askedBy labels for narrower targets and respects explicit connection.read sources', async () => {
    mocks.config = { id: 'o1', name: 'Orch', orchestration: { orchestrate: false, connectToDispatcher: false } } as Partial<DurableAgentConfig>;
    // Specific project target is not in default rows: falls back to 'off' for normal actions, and connectionReadScope for connection.read.
    const narrowTarget = { kind: 'project' as const, project: { path: '/other' } };
    mocks.changes = {
      changes: [
        { action: 'agent.message', target: { kind: 'any' }, mode: 'ask', by: 'user', at: 't' },
        { action: 'agent.read', target: { kind: 'any' }, mode: 'allow', by: 'user', at: 't' },
      ],
    };
    const askedNarrow = await inspectAgentGrantRow('/p', 'o1', { action: 'agent.message', target: narrowTarget });
    expect(askedNarrow).toMatchObject({ mode: 'off', askedBy: 'agent.message@any', askedByLabel: 'Every agent, project and library' });
    expect(askedNarrow.coveredBy).toBeUndefined();
    expect(askedNarrow.coveredByLabel).toBeUndefined();

    // When the narrower row itself is already 'ask', askedBy is not populated from a wider ask.
    mocks.changes = {
      changes: [
        { action: 'agent.message', target: { kind: 'any' }, mode: 'ask', by: 'user', at: 't' },
        { action: 'agent.message', target: narrowTarget, mode: 'ask', by: 'user', at: 't' },
      ],
    };
    const alreadyAsk = await inspectAgentGrantRow('/p', 'o1', { action: 'agent.message', target: narrowTarget });
    expect(alreadyAsk.mode).toBe('ask');
    expect(alreadyAsk.askedBy).toBeUndefined();

    // Wider Allow covers narrower target and does not self-cover the exact same key.
    mocks.changes = { changes: [{ action: 'agent.read', target: { kind: 'any' }, mode: 'allow', by: 'user', at: 't' }] };
    const coveredNarrow = await inspectAgentGrantRow('/p', 'o1', { action: 'agent.read', target: narrowTarget });
    expect(coveredNarrow).toMatchObject({ mode: 'off', coveredBy: 'agent.read@any', coveredByLabel: 'Every agent, project and library' });
    const sameRow = await inspectAgentGrantRow('/p', 'o1', { action: 'agent.read', target: { kind: 'any' } });
    expect(sameRow.mode).toBe('allow');
    expect(sameRow.coveredBy).toBeUndefined();

    // Plain agent's own connection.read row is verified 'allow' (not 'ask' under verified:false).
    const plainConnSelf = await inspectAgentGrantRow('/p', 'o1', { action: 'connection.read', target: { kind: 'self' } });
    expect(plainConnSelf.mode).toBe('allow');

    // Wider default Allow (source: 'default', not user/dispatcher/self/template) still covers non-connection.read rows.
    mocks.dispatcherIds.add('disp');
    mocks.config = { id: 'disp', name: 'Disp' } as Partial<DurableAgentConfig>;
    mocks.changes = undefined;
    const dispNarrow = await inspectAgentGrantRow('/p', 'disp', { action: 'agent.read', target: narrowTarget });
    expect(dispNarrow).toMatchObject({ mode: 'off', coveredBy: 'agent.read@any', coveredByLabel: 'Every agent, project and library' });
    mocks.dispatcherIds.delete('disp');
    mocks.config = { id: 'o1', name: 'Orch', orchestration: { orchestrate: false, connectToDispatcher: false } } as Partial<DurableAgentConfig>;

    // For connection.read: non-existing specific target uses connectionReadScope (not 'off'),
    // while non-connection.read targets stay 'off' even when connection.manage@any is allow.
    mocks.changes = { changes: [{ action: 'connection.manage', target: { kind: 'any' }, mode: 'allow', by: 'user', at: 't' }] };
    const derivedConnRead = await inspectAgentGrantRow('/p', 'o1', { action: 'connection.read', target: narrowTarget });
    expect(derivedConnRead.mode).toBe('allow');
    const unrelatedAction = await inspectAgentGrantRow('/p', 'o1', { action: 'agent.message', target: narrowTarget });
    expect(unrelatedAction.mode).toBe('off');
    // Derived connection.read@any (from connection.manage) does NOT count as an explicit wider coverer.
    expect(derivedConnRead.coveredBy).toBeUndefined();
    expect(derivedConnRead.coveredByLabel).toBeUndefined();

    // Explicit connection.read@any from each allowed source ('user', 'dispatcher', 'self', 'template') DOES cover narrower targets.
    for (const src of ['user', 'dispatcher', 'self'] as const) {
      mocks.changes = { changes: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'allow', by: src, at: 't' }] };
      const inspected = await inspectAgentGrantRow('/p', 'o1', { action: 'connection.read', target: { kind: 'self' } });
      expect(inspected, src).toMatchObject({ coveredBy: 'connection.read@any', coveredByLabel: 'Every agent, project and library' });
    }
    mocks.changes = { changes: [], template: [{ action: 'connection.read', target: { kind: 'any' }, mode: 'allow' }] };
    const fromTemplate = await inspectAgentGrantRow('/p', 'o1', { action: 'connection.read', target: { kind: 'self' } });
    expect(fromTemplate).toMatchObject({ coveredBy: 'connection.read@any', coveredByLabel: 'Every agent, project and library' });
  });
});

describe('setAgentGrant validation, TOCTOU, history, audit, and scribe rules', () => {
  it('rejects malformed permissions and allows scribes to set non-observe actions to off while allowing observe/read allow', async () => {
    await expect(setAgentGrant('/p', 'o1', { action: 'not.a.real.action' as never, target: { kind: 'app' }, mode: 'allow' }))
      .rejects.toThrow(/Not a Clubhouse permission/);

    mocks.config = { id: 'scr', name: 'Scribe', parentAgentId: 'disp', scribe: true } as Partial<DurableAgentConfig>;
    await expect(setAgentGrant('/p', 'scr', { action: 'agent.wake', target: { kind: 'any' }, mode: 'off' })).resolves.toBeDefined();
    await expect(setAgentGrant('/p', 'scr', { action: 'agent.read', target: { kind: 'any' }, mode: 'allow' })).resolves.toBeDefined();
  });

  it('enforces expectedGrantRevision and expectedBeforeMode TOCTOU checks and records bounded reasons and beforeOwnChange', async () => {
    const staleDefault = new GrantChangeStaleError();
    expect(staleDefault.code).toBe('grant_change_stale');
    expect(staleDefault.name).toBe('GrantChangeStaleError');
    expect(staleDefault.message).toMatch(/Permissions changed/);

    mocks.revision = 'rev-5';
    await expect(setAgentGrant('/p', 'o1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' }, { expectedGrantRevision: 'rev-4' }))
      .rejects.toBeInstanceOf(GrantChangeStaleError);
    await expect(setAgentGrant('/p', 'o1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' }, { expectedBeforeMode: 'allow' }))
      .rejects.toBeInstanceOf(GrantChangeStaleError);

    // First write with whitespace-only reason omits reason, records audit & telemetry, drops approvals, withdraws requests.
    await setAgentGrant(
      '/p', 'o1',
      { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' },
      { expectedGrantRevision: 'rev-5', expectedBeforeMode: 'off', reason: '   ', by: 'dispatcher' },
    );
    expect(mocks.dropCallApprovalsFor).toHaveBeenCalledWith('o1');
    expect(mocks.withdrawPendingGrantRequestsFor).toHaveBeenCalledWith('o1');
    expect(mocks.appendSettingsAudit).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'agent', targetId: 'o1', key: 'agent_grants.settings.app.write.app', before: 'off', after: 'ask', outcome: 'ok',
    }));
    expect(mocks.appendSettingsAudit.mock.calls[0][0]).not.toHaveProperty('code');
    expect(changes).toContainEqual(expect.objectContaining({ agentId: 'o1', layer: 'own', mode: 'ask', beforeMode: 'off', origin: 'dispatcher' }));
    expect(mocks.history).toHaveLength(1);
    expect(mocks.history![0]).not.toHaveProperty('reason');
    expect(mocks.history![0]).not.toHaveProperty('beforeOwnChange');
    // Non-self change does not pass bySelf: true.
    expect(vi.mocked(updateAgentGrantChanges).mock.calls.at(-1)?.[4]).not.toHaveProperty('bySelf');

    // Add an unrelated own change, then update settings.app.write with a long reason -> captures exact beforeOwnChange & truncates reason.
    await setAgentGrant('/p', 'o1', { action: 'models.read', target: { kind: 'app' }, mode: 'off' });
    const longReason = `  ${'r'.repeat(GRANT_REQUEST_REASON_MAX + 50)}  `;
    await setAgentGrant('/p', 'o1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' }, { reason: longReason });
    const lastEntry = mocks.history!.at(-1) as GrantChangeHistoryEntry;
    expect(lastEntry.reason).toBe('r'.repeat(GRANT_REQUEST_REASON_MAX));
    expect(lastEntry.beforeOwnChange).toMatchObject({ action: 'settings.app.write', mode: 'ask' });

    // Repeating an identical non-pinning write does not record history, audit, or telemetry.
    const histLen = mocks.history!.length;
    mocks.appendSettingsAudit.mockClear();
    changes.length = 0;
    await setAgentGrant('/p', 'o1', { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow' });
    expect(mocks.history).toHaveLength(histLen);
    expect(mocks.appendSettingsAudit).not.toHaveBeenCalled();
    expect(changes).toHaveLength(0);
  });

  it('records history when pinning an inherited connection.read choice or an explicit default connection.manage@self=ask once', async () => {
    mocks.config = { id: 'o1', name: 'Orch', orchestration: { orchestrate: false, connectToDispatcher: false } } as Partial<DurableAgentConfig>;
    // connection.read@self currently follows connections (mode='allow', followsConnections=true). Pinning 'allow' records once.
    await setAgentGrant('/p', 'o1', { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' });
    expect(mocks.history).toHaveLength(1);
    expect(mocks.appendSettingsAudit).toHaveBeenCalledTimes(1);
    // Repeating once followsConnections is false does NOT record again.
    await setAgentGrant('/p', 'o1', { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' });
    expect(mocks.history).toHaveLength(1);

    // Explicit default choice: connection.manage@self=ask records when !existingOwn, not on repeat.
    await setAgentGrant('/p', 'o1', { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' });
    expect(mocks.history).toHaveLength(2);
    await setAgentGrant('/p', 'o1', { action: 'connection.manage', target: { kind: 'self' }, mode: 'ask' });
    expect(mocks.history).toHaveLength(2);

    // Non-explicit default choice with no existingOwn (models.read@app is already default allow) does NOT record.
    mocks.appendSettingsAudit.mockClear();
    await setAgentGrant('/p', 'o1', { action: 'models.read', target: { kind: 'app' }, mode: 'allow' });
    expect(mocks.history).toHaveLength(2);
    expect(mocks.appendSettingsAudit).not.toHaveBeenCalled();
  });
});

describe('applySelfGrantChange security invariants (#5889)', () => {
  it('enforces all self-escalation, target, role, and fixed-grant guards', async () => {
    await expect(applySelfGrantChange('/p', 'o1', { action: 'bad.action' as never, target: { kind: 'app' }, mode: 'allow' }))
      .rejects.toThrow(/Not a Clubhouse permission/);
    await expect(applySelfGrantChange('/p', 'o1', { action: 'agent.message', target: { kind: 'parent' }, mode: 'off' }))
      .rejects.toThrow('This permission is always on.');

    // Scribes can never self-change any permission, even to off or agent.observe.
    mocks.config = { id: 'scr', name: 'Scribe', parentAgentId: 'disp', scribe: true } as Partial<DurableAgentConfig>;
    await expect(applySelfGrantChange('/p', 'scr', { action: 'agent.observe', target: { kind: 'app' }, mode: 'off' }))
      .rejects.toThrow(/Scribes are observe-only/);

    mocks.config = { id: 'o1', name: 'Orch', orchestration: { orchestrate: true, control: 'hands-off' } } as Partial<DurableAgentConfig>;
    await expect(applySelfGrantChange('/p', 'o1', { action: 'agent.grant', target: { kind: 'self' }, mode: 'allow' }))
      .rejects.toThrow(/agent\.grant on yourself/);
    await expect(applySelfGrantChange('/p', 'o1', { action: 'project.add', target: { kind: 'project', project: 'own' }, mode: 'allow' }))
      .rejects.toThrow(/project\.add cannot target own_project/);
    await expect(applySelfGrantChange('/p', 'o1', { action: 'grant.self.write', target: { kind: 'any' }, mode: 'off' }))
      .rejects.toThrow(/can only target self/);
    await expect(applySelfGrantChange('/p', 'o1', { action: 'grant.request', target: { kind: 'any' }, mode: 'off' }))
      .rejects.toThrow(/can only target self/);
    await expect(applySelfGrantChange('/p', 'o1', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'ask' }))
      .rejects.toThrow(/follow your approval setting/);
    await expect(applySelfGrantChange('/p', 'o1', { action: 'agent.dispose', target: { kind: 'my_helpers' }, mode: 'ask' }))
      .rejects.toThrow(/follow your approval setting/);

    // Non-self targets for agent.grant and non-own targets for project.add, plus other actions on self/own, are allowed.
    const grantHelpers = await applySelfGrantChange('/p', 'o1', { action: 'agent.grant', target: { kind: 'my_helpers' }, mode: 'ask' }, { reason: 'need it' });
    expect(grantHelpers).toMatchObject({ beforeMode: 'allow', afterMode: 'ask' });
    expect(grantHelpers.historyEntryId).toMatch(/^gh_/);
    expect(vi.mocked(updateAgentGrantChanges).mock.calls.at(-1)?.[4]).toMatchObject({ bySelf: true });
    expect(mocks.appendSettingsAudit).toHaveBeenCalledWith(expect.objectContaining({ code: 'self_change', after: 'ask' }));
    expect(changes).toContainEqual(expect.objectContaining({ origin: 'self', action: 'agent.grant', mode: 'ask' }));

    await expect(applySelfGrantChange('/p', 'o1', { action: 'project.add', target: { kind: 'project', project: 'any' }, mode: 'ask' })).resolves.toMatchObject({ afterMode: 'ask' });
    await expect(applySelfGrantChange('/p', 'o1', { action: 'project.read', target: { kind: 'project', project: 'own' }, mode: 'ask' })).resolves.toMatchObject({ afterMode: 'ask' });
    await expect(applySelfGrantChange('/p', 'o1', { action: 'agent.read', target: { kind: 'self' }, mode: 'allow' })).resolves.toMatchObject({ afterMode: 'allow' });
    // Even a no-op self change records history because by === 'self'.
    const beforeLen = mocks.history!.length;
    await applySelfGrantChange('/p', 'o1', { action: 'agent.read', target: { kind: 'self' }, mode: 'allow' });
    expect(mocks.history).toHaveLength(beforeLen + 1);
  });

  it('forbids raising grant.self.write, grant.request, or agent.dispose, while allowing lowering or keeping equal', async () => {
    mocks.dispatcherIds.add('disp');
    mocks.config = { id: 'disp', name: 'Disp' } as Partial<DurableAgentConfig>;
    // Start with grant.self.write=allow, grant.request=ask, agent.dispose@any=ask.
    mocks.changes = {
      changes: [
        { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow', by: 'user', at: 't' },
        { action: 'grant.request', target: { kind: 'self' }, mode: 'ask', by: 'user', at: 't' },
        { action: 'agent.dispose', target: { kind: 'any' }, mode: 'ask', by: 'user', at: 't' },
      ],
    };

    // Equal mode (not raising) succeeds for all three; lowering succeeds.
    await expect(applySelfGrantChange('/p', 'disp', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' })).resolves.toMatchObject({ beforeMode: 'allow', afterMode: 'allow' });
    await expect(applySelfGrantChange('/p', 'disp', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'ask' })).resolves.toMatchObject({ beforeMode: 'allow', afterMode: 'ask' });
    await expect(applySelfGrantChange('/p', 'disp', { action: 'grant.request', target: { kind: 'self' }, mode: 'ask' })).resolves.toMatchObject({ beforeMode: 'ask', afterMode: 'ask' });
    await expect(applySelfGrantChange('/p', 'disp', { action: 'agent.dispose', target: { kind: 'any' }, mode: 'ask' })).resolves.toMatchObject({ beforeMode: 'ask', afterMode: 'ask' });

    // Raising grant.self.write, grant.request, or agent.dispose is blocked.
    await expect(applySelfGrantChange('/p', 'disp', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' }))
      .rejects.toThrow(/can't raise grant\.self\.write or grant\.request/);
    await expect(applySelfGrantChange('/p', 'disp', { action: 'grant.request', target: { kind: 'self' }, mode: 'allow' }))
      .rejects.toThrow(/can't raise grant\.self\.write or grant\.request/);
    await expect(applySelfGrantChange('/p', 'disp', { action: 'agent.dispose', target: { kind: 'any' }, mode: 'allow' }))
      .rejects.toThrow(/Raising agent\.dispose always requires human approval/);

    // Lowering agent.dispose and raising agent.create succeed for Dispatcher.
    await expect(applySelfGrantChange('/p', 'disp', { action: 'agent.dispose', target: { kind: 'any' }, mode: 'off' })).resolves.toMatchObject({ beforeMode: 'ask', afterMode: 'off' });
    await expect(applySelfGrantChange('/p', 'disp', { action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'allow' })).resolves.toMatchObject({ afterMode: 'allow' });
  });
});

describe('undoAgentGrantChange (#5889)', () => {
  const validId1 = 'gh_11111111-1111-1111-1111-111111111111';
  const validId2 = 'gh_22222222-2222-2222-2222-222222222222';
  const validId3 = 'gh_33333333-3333-3333-3333-333333333333';

  it('validates human surface, history entry id, agent existence, and typed error codes/messages', async () => {
    mocks.personSurface = false;
    await expect(undoAgentGrantChange('/p', 'o1', validId1)).rejects.toThrow('Only a person can undo permission changes.');

    mocks.personSurface = true;
    await expect(undoAgentGrantChange('/p', 'o1', 'bad id with spaces!')).rejects.toThrow('Invalid permission change id.');

    mocks.config = null;
    await expect(undoAgentGrantChange('/p', 'o1', validId1)).rejects.toMatchObject({
      name: 'GrantUndoError', code: 'agent_not_found', message: 'Agent not found',
    });
    expect(getDurableConfig).toHaveBeenCalledWith('/p', 'o1', { forLaunch: true });

    mocks.config = { id: 'o1', name: 'Orch' } as Partial<DurableAgentConfig>;
    mocks.history = [
      { id: validId2, at: 't', action: 'settings.app.write', target: { kind: 'app' }, beforeMode: 'off', afterMode: 'ask', by: 'undo' },
      { id: validId3, at: 't', action: 'settings.app.write', target: { kind: 'app' }, beforeMode: 'off', afterMode: 'ask', by: 'user', undoneAt: 't2' },
    ];
    await expect(undoAgentGrantChange('/p', 'o1', validId1)).rejects.toMatchObject({
      name: 'GrantUndoError', code: 'grant_change_not_found', message: 'Permission change not found.',
    });
    await expect(undoAgentGrantChange('/p', 'o1', validId2)).rejects.toMatchObject({
      name: 'GrantUndoError', code: 'grant_change_not_found', message: 'Undo records cannot be undone directly.',
    });
    await expect(undoAgentGrantChange('/p', 'o1', validId3)).rejects.toMatchObject({
      name: 'GrantUndoError', code: 'grant_change_already_undone', message: 'This permission change was already undone.',
    });
    expect(new GrantUndoError('agent_not_found', 'custom').message).toBe('custom');
  });

  it('losslessly removes an added change or restores beforeOwnChange, preserving unrelated changes and template layer', async () => {
    const unrelated = { action: 'models.read' as const, target: { kind: 'app' as const }, mode: 'off' as const, by: 'user' as const, at: 't0' };
    const template = [{ action: 'agent.message' as const, target: { kind: 'connected' as const }, mode: 'ask' as const }];
    mocks.changes = {
      changes: [
        unrelated,
        { action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow', by: 'user', at: 't1' },
      ],
      template,
    };
    mocks.history = [
      { id: validId2, at: 't0', action: 'models.read', target: { kind: 'app' }, beforeMode: 'allow', afterMode: 'off', by: 'user' },
      { id: validId1, at: 't1', action: 'settings.app.write', target: { kind: 'app' }, beforeMode: 'off', afterMode: 'allow', by: 'user' },
    ];

    const afterRemove = await undoAgentGrantChange('/p', 'o1', validId1);
    expect(row(afterRemove, 'settings.app.write', 'app')).toBeUndefined();
    expect(mocks.changes).toEqual({ changes: [unrelated], template });
    expect(mocks.dropCallApprovalsFor).toHaveBeenCalledWith('o1');
    expect(mocks.withdrawPendingGrantRequestsFor).toHaveBeenCalledWith('o1');
    expect(mocks.appendSettingsAudit).toHaveBeenCalledWith(expect.objectContaining({
      key: 'agent_grants.settings.app.write.app', before: 'allow', after: 'off', code: 'undo',
    }));
    expect(changes).toContainEqual(expect.objectContaining({ origin: 'undo', beforeMode: 'allow', mode: 'off', action: 'settings.app.write' }));
    const hist = mocks.history as GrantChangeHistoryEntry[];
    expect(hist).toHaveLength(3);
    expect(hist[0].undoneAt).toBeUndefined();
    expect(hist[1].undoneAt).toBeDefined();
    expect(hist[1].undoneByEntryId).toBe(hist[2].id);
    expect(hist[2]).toMatchObject({ by: 'undo', beforeMode: 'allow', afterMode: 'off', action: 'settings.app.write' });

    // Undoing an entry with beforeOwnChange restores it even when current saved changes are undefined.
    mocks.changes = undefined;
    mocks.history = [
      {
        id: validId3,
        at: 't2',
        action: 'settings.app.write',
        target: { kind: 'app' },
        beforeMode: 'ask',
        afterMode: 'allow',
        by: 'self',
        beforeOwnChange: { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask', by: 'user', at: 't1' },
      },
    ];
    const afterRestore = await undoAgentGrantChange('/p', 'o1', validId3);
    expect(row(afterRestore, 'settings.app.write', 'app')?.mode).toBe('ask');
    expect((mocks.changes as AgentGrantChanges).changes).toEqual([
      { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask', by: 'user', at: 't1' },
    ]);
  });
});

describe('resetAgentGrants, template helpers, and display evidence', () => {
  it('clears own changes while preserving template layer, auditing and recording only when own changes existed', async () => {
    const template = [{ action: 'agent.message' as const, target: { kind: 'connected' as const }, mode: 'off' as const }];
    mocks.changes = { changes: [], template };
    await resetAgentGrants('/p', 'o1');
    expect(mocks.dropCallApprovalsFor).toHaveBeenCalledWith('o1');
    expect(mocks.withdrawPendingGrantRequestsFor).toHaveBeenCalledWith('o1');
    expect(mocks.appendSettingsAudit).not.toHaveBeenCalled();
    expect(changes).toHaveLength(0);

    mocks.changes = undefined;
    await resetAgentGrants('/p', 'o1');
    expect(mocks.appendSettingsAudit).not.toHaveBeenCalled();

    mocks.changes = {
      changes: [{ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow', by: 'user', at: 't' }],
      template,
    };
    const view = await resetAgentGrants('/p', 'o1');
    expect(mocks.changes).toEqual({ changes: [], template });
    expect(row(view, 'settings.app.write', 'app')).toBeUndefined();
    expect(mocks.appendSettingsAudit).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'agent', targetId: 'o1', key: 'agent_grants.reset', changed: true, outcome: 'ok',
    }));
    expect(changes).toContainEqual({ agentId: 'o1', layer: 'own', mode: 'reset', origin: 'user' });
  });

  it('handles empty, fixed/control-only, reset, and multi-grant applyTemplateGrants plus templateLayerGrants and carriedAgentGrants', async () => {
    await applyTemplateGrants('o1', []);
    expect(mocks.dropCallApprovalsFor).not.toHaveBeenCalled();
    expect(updateAgentGrantChanges).not.toHaveBeenCalled();

    // Fixed grant and helper control row are filtered out of telemetry.
    await applyTemplateGrants('o1', [
      { action: 'agent.message', target: { kind: 'parent' }, mode: 'allow' },
      { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'ask' },
    ]);
    expect(mocks.dropCallApprovalsFor).toHaveBeenCalledWith('o1');
    expect(changes).toHaveLength(0);

    // Single reset (mode: null) records mode: 'reset'.
    await applyTemplateGrants('o1', [{ action: 'settings.app.write', target: { kind: 'app' }, mode: null }]);
    expect(changes).toEqual([{ agentId: 'o1', layer: 'template', mode: 'reset', actions: ['settings.app.write'] }]);

    // Multiple applied template grants record mode: 'allow' with all actions.
    changes.length = 0;
    await applyTemplateGrants('o1', [
      { action: 'settings.app.write', target: { kind: 'app' }, mode: 'ask' },
      { action: 'models.read', target: { kind: 'app' }, mode: 'off' },
    ]);
    expect(changes).toEqual([{ agentId: 'o1', layer: 'template', mode: 'allow', actions: ['settings.app.write', 'models.read'] }]);

    expect(templateLayerGrants('o1')).toHaveLength(2);
    expect(carriedAgentGrants('o1')).toHaveLength(2);
    mocks.changes = undefined;
    expect(templateLayerGrants('o1')).toEqual([]);
    expect(carriedAgentGrants('o1')).toEqual([]);
  });

  it('validates config identity, disposal, store availability, and live receipts in display readers', () => {
    const cfg = { id: 'o1', name: 'Orch', orchestration: { orchestrate: false, connectToDispatcher: false } } as DurableAgentConfig;
    expect(readAgentHoldsActionForDisplay('other-id', cfg, 'agent.read')).toMatchObject({ state: 'unavailable', reason: 'invalid' });
    expect(readAgentHoldsActionForDisplay('o1', { ...cfg, disposedAt: '2026-01-01T00:00:00Z' } as DurableAgentConfig, 'agent.read'))
      .toMatchObject({ state: 'unavailable', reason: 'invalid' });

    mocks.displayChanges = { state: 'unavailable', reason: 'corrupt', inputs: [] };
    expect(readAgentHoldsActionForDisplay('o1', cfg, 'agent.read')).toMatchObject({ state: 'unavailable', reason: 'corrupt' });

    mocks.displayChanges = undefined;
    const receipts: DisplayReceipt[] = [];
    const holdsRead = readAgentHoldsActionForDisplay('o1', cfg, 'agent.read', { receipts });
    expect(holdsRead).toMatchObject({ state: 'ok', value: true });
    expect(readAgentHoldsActionForDisplay('o1', cfg, 'settings.app.write')).toMatchObject({ state: 'ok', value: false });
    expect(readAgentHoldsActionForDisplay('o1', cfg, 'connection.read')).toMatchObject({ state: 'ok', value: true });
    expect(receipts).toHaveLength(1);
    expect(receipts[0].current()).toBe(true);

    // Changing saved grants invalidates the receipt for connection.read.
    const connReceipts: DisplayReceipt[] = [];
    expect(readAgentHoldsActionForDisplay('o1', cfg, 'connection.read', { receipts: connReceipts })).toMatchObject({ state: 'ok', value: true });
    mocks.changes = { changes: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'off' }] };
    expect(connReceipts[0].current()).toBe(false);

    // Store becoming unavailable or throwing fails the receipt closed to false.
    mocks.displayChanges = { state: 'unavailable', reason: 'corrupt', inputs: [] };
    expect(receipts[0].current()).toBe(false);

    mocks.displayChanges = undefined;
    const throwingReceipts: DisplayReceipt[] = [];
    expect(readAgentHoldsActionForDisplay('o1', cfg, 'agent.read', { receipts: throwingReceipts })).toMatchObject({ state: 'ok', value: true });
    Object.defineProperty(mocks, 'displayChanges', {
      configurable: true,
      get() { throw new Error('store read failed'); },
    });
    try {
      expect(throwingReceipts[0].current()).toBe(false);
    } finally {
      Object.defineProperty(mocks, 'displayChanges', { configurable: true, writable: true, value: undefined });
    }

    mocks.displayChanges = undefined;
    const reachReceipts: DisplayReceipt[] = [];
    const reach = readAgentReachForDisplay('o1', cfg, { receipts: reachReceipts });
    expect(reach.state).toBe('ok');
    expect(reachReceipts).toHaveLength(1);
    expect(reachReceipts[0].current()).toBe(true);
  });
});
