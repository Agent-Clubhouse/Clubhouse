import { beforeEach, describe, expect, it, vi } from 'vitest';

/** A window can't claim to be the Dispatcher: the part and template handlers drop `actor` (#2900, D90). */

const h = vi.hoisted(() => ({
  readRestart: vi.fn(),
  getDurableConfig: vi.fn(),
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  service: {
    createPart: vi.fn(async (input: unknown) => input),
    updatePart: vi.fn(async (input: unknown) => input),
    saveTemplate: vi.fn(async (input: unknown) => input),
    pushTemplate: vi.fn(),
    settleTemplatePush: vi.fn(),
    projectIdForPath: vi.fn(async () => 'proj-1'),
    projectSetup: vi.fn(),
  },
}));

vi.mock('../services/managed-agents/restart-status', () => ({ readRestartStatus: h.readRestart }));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp/clubhouse-test-home' },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => { h.handlers.set(channel, fn); } },
}));
vi.mock('../services/managed-agents', () => ({
  managedAgents: () => h.service, restartManagedAgent: vi.fn(), statusFor: vi.fn(), isAgentWorking: vi.fn(),
}));
vi.mock('../services/managed-agents/agents', () => ({ applyManagedSettings: vi.fn(), convertToManaged: vi.fn(), createManagedAgent: vi.fn(), previewConvert: vi.fn() }));
vi.mock('../services/managed-agents/switch-lock', () => ({ withSwitchLock: vi.fn() }));
vi.mock('../services/managed-agents/delivery', () => ({ previewManagedSetup: vi.fn() }));
vi.mock('../services/agent-config', () => ({ getDurableConfig: h.getDurableConfig }));
vi.mock('../services/agent-system', () => ({ resolveOrchestrator: vi.fn(async () => undefined) }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

import { IPC } from '../../shared/ipc-channels';
import { ANTIGRAVITY_PROVIDER_ID } from '../../shared/providers/antigravity';
import { evaluateAntigravityInstructionsBudget } from '../services/managed-agents/antigravity-instructions';
import { applyManagedSettings } from '../services/managed-agents/agents';
import { registerManagedAgentsHandlers, withoutActor } from './managed-agents-handlers';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';

beforeEach(() => {
  installTestHostEntryUrl();
  h.handlers.clear();
  for (const fn of Object.values(h.service)) fn.mockClear();
  registerManagedAgentsHandlers();
});

const call = (channel: string, ...args: unknown[]) => h.handlers.get(channel)!(createMockHostEvent(), ...args);

describe('the window never sets who made a change', () => {
  it('drops actor from a part create and update, and a template save', async () => {
    await call(IPC.MANAGED.CREATE_PART, { name: 'X', content: { kind: 'block', content: 'x' }, actor: 'Dispatcher' });
    expect(h.service.createPart).toHaveBeenCalledWith({ name: 'X', content: { kind: 'block', content: 'x' } });
    await call(IPC.MANAGED.UPDATE_PART, { id: 'p', expectedRevision: 1, expectedName: 'X', name: 'Y', actor: 'Dispatcher' });
    expect(h.service.updatePart).toHaveBeenCalledWith({ id: 'p', expectedRevision: 1, expectedName: 'X', name: 'Y' });
    await call(IPC.MANAGED.SAVE_TEMPLATE, { name: 'T', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {}, actor: 'Dispatcher' });
    expect(h.service.saveTemplate).toHaveBeenCalledWith({ name: 'T', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} });
  });

  it('withoutActor leaves everything else as it was', () => {
    expect(withoutActor({ a: 1, actor: 'x' })).toEqual({ a: 1 });
    expect(withoutActor({ a: 1 })).toEqual({ a: 1 });
  });
});


describe('template push (#4434)', () => {
  it('reports as settled only the agents whose settings it applied', async () => {
    const row = (agentId: string, failed?: string) => ({ projectPath: '/p', agentId, settings: failed ? {} : { model: 'x' }, changed: !failed, ...(failed && { failed }) });
    h.service.pushTemplate.mockResolvedValue([row('a'), row('b'), row('c', 'setup refused')]);
    vi.mocked(applyManagedSettings).mockImplementation(async (_p, id) => { if (id === 'b') throw new Error('write refused'); });
    const result = await call(IPC.MANAGED.PUSH_TEMPLATE, 't', { setup: { blocks: [], skills: [], mcps: [] }, settings: {} }, [{ projectPath: '/p', agentId: 'a' }]);
    expect(result).toEqual({ ok: true, value: { failed: [{ agentId: 'b', message: 'write refused' }, { agentId: 'c', message: 'setup refused' }] } });
    expect(h.service.settleTemplatePush).toHaveBeenCalledWith('t', [{ projectPath: '/p', agentId: 'a' }]);
  });
});

describe('closed restart inspection IPC', () => {
  it('reads the addressed target without a lifecycle call', async () => {
    h.readRestart.mockResolvedValue({ version: 1, observation: 'current' });
    expect(await call(IPC.MANAGED.RESTART_STATUS, '/fixture', 'a')).toEqual({ ok: true, value: { version: 1, observation: 'current' } });
    expect(h.readRestart).toHaveBeenCalledWith('/fixture', 'a');
  });
  it('never returns a private native/provider exception', async () => {
    h.readRestart.mockRejectedValue(new Error('/private/REVIEW_SECRET'));
    expect(await call(IPC.MANAGED.RESTART_STATUS, '/fixture', 'a')).toEqual({ ok: false, code: 'failed', message: 'Restart status is unavailable. No lifecycle action was taken.' });
  });
});

describe('PREVIEW_SETUP exact wildcard expansion (#6004 Phase 1B-2)', () => {
  it('passes real buildWildcardContext renderInstructions and estimatedBudget: false for existing Antigravity agents', async () => {
    h.getDurableConfig.mockResolvedValue({
      id: 'ag-1',
      name: 'antigravity-agent-long-name',
      color: 'blue',
      createdAt: '2026-12-20T00:00:00.000Z',
      orchestrator: ANTIGRAVITY_PROVIDER_ID,
      worktreePath: '/repo/demo/.clubhouse/agents/antigravity-agent-long-name',
      branch: 'antigravity-agent-long-name/standby',
    });

    // Simulate a block whose raw text is <= 24,000 bytes before @@AgentName/@@Path expansion,
    // but exceeds 24,000 UTF-8 bytes once real wildcards are expanded (matching saveSetup).
    const rawBlock = 'x'.repeat(23960) + ' @@AgentName @@Path';
    h.service.projectSetup.mockImplementation(async (_setup: unknown, opts: { renderInstructions?: (s: string) => string; estimatedBudget?: boolean }) => {
      const rendered = opts.renderInstructions ? opts.renderInstructions(rawBlock) : rawBlock;
      const antigravityBudget = evaluateAntigravityInstructionsBudget(rendered, [], { estimated: opts.estimatedBudget === true });
      const blocked = !antigravityBudget.fits;
      return {
        summary: {
          target: { provider: ANTIGRAVITY_PROVIDER_ID, runtime: 'terminal', platform: 'darwin', adapterVersion: 1 },
          executionPlanDigest: { version: 1, algorithm: 'sha256', sha256: '0'.repeat(64) },
          blocked,
          reasons: blocked ? [{ code: 'antigravity_instructions_too_large', message: 'Too large', affectedItems: ['b1'] }] : [],
          plugins: [],
          constituents: [],
          inertConstituents: [],
        },
        antigravityBudget,
        blocked,
        reasons: blocked ? [{ code: 'antigravity_instructions_too_large', message: 'Too large', affectedItems: ['b1'] }] : [],
      };
    });

    const res = await call(IPC.MANAGED.PREVIEW_SETUP, {
      setup: { blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
      projectPath: '/repo/demo',
      agentId: 'ag-1',
    }) as { ok: boolean; value: { antigravityBudget: { bytes: number; fits: boolean; estimated: boolean }; blocked: boolean } };

    expect(res).toMatchObject({ ok: true });
    expect(res.value.antigravityBudget.estimated).toBe(false);
    expect(res.value.antigravityBudget.bytes).toBeGreaterThan(24000);
    expect(res.value.antigravityBudget.fits).toBe(false);
    expect(res.value.blocked).toBe(true);

    // Template preview (no projectPath/agentId) uses estimatedBudget: true and no renderInstructions.
    const tplRes = await call(IPC.MANAGED.PREVIEW_SETUP, {
      setup: { blocks: ['b1'], skills: [], mcps: ['builtin-mcp-clubhouse'] },
      provider: ANTIGRAVITY_PROVIDER_ID,
    }) as { ok: boolean; value: { antigravityBudget: { bytes: number; fits: boolean; estimated: boolean }; blocked: boolean } };

    expect(tplRes).toMatchObject({ ok: true });
    expect(tplRes.value.antigravityBudget.estimated).toBe(true);
    expect(tplRes.value.antigravityBudget.bytes).toBeLessThanOrEqual(24000);
    expect(tplRes.value.antigravityBudget.fits).toBe(true);
  });
});

describe('managed library imports', () => {
  const tools = {
    projectPartsInventory: vi.fn(() => ['part']), reviewProjectPart: vi.fn(), addProjectPart: vi.fn(),
    keepProjectPart: vi.fn(), updateProjectPart: vi.fn(), allProjectTemplates: vi.fn(() => ['template']),
    reviewProjectTemplate: vi.fn(), addProjectTemplate: vi.fn(), keepProjectTemplate: vi.fn(), updateProjectTemplate: vi.fn(),
    discoverManagedAssets: vi.fn(), prepareManagedAssetImport: vi.fn(), readPluginCandidate: vi.fn(),
  };
  const load = vi.fn(() => tools);
  const project = { id: 'project', name: 'Project', path: '/project' };
  const list = vi.fn(async () => [project]);
  const previewPluginImpact = vi.fn();
  const service = { ...h.service, previewPluginImpact, listInertParts: async () => [] };
  const reimport = { operation: 'reimport', pluginId: 'plugin', projectPath: project.path, candidateId: 'candidate' };

  beforeEach(async () => {
    vi.resetModules();
    h.handlers.clear();
    vi.doMock('../services/managed-agents/library-imports', load);
    vi.doMock('../services/managed-agents', () => ({ managedAgents: () => service }));
    vi.doMock('../services/project-store', () => ({ list }));
    vi.doMock('../orchestrators', () => ({ getProvider: () => ({ conventions: {} }) }));
    const { registerManagedAgentsHandlers: register } = await import('./managed-agents-handlers');
    const { installTestHostEntryUrl: install } = await import('./__test-utils__/mock-host-event');
    install();
    register();
  });

  it('keeps validation eager and leaves unrelated library and rollback calls cold', async () => {
    expect(() => call(IPC.MANAGED.REVIEW_PROJECT_PART, project.path, 'x'.repeat(161))).toThrow();
    expect(() => call(IPC.MANAGED.ADD_PROJECT_TEMPLATE, project.path, 't', 'h', { name: 'bad' })).toThrow();
    expect(() => call(IPC.MANAGED.IMPORT_PLUGIN, project.path, 'id', '')).toThrow();
    expect(() => call(IPC.MANAGED.PREVIEW_PLUGIN_IMPACT, { ...reimport, actor: 'other' })).toThrow();
    expect(() => h.handlers.get(IPC.MANAGED.PROJECT_TEMPLATES)!(createMockHostEvent({ type: 'webview' }))).toThrow();
    expect(await call(IPC.MANAGED.LIST_PLUGINS)).toEqual({ ok: true, value: [] });
    await call(IPC.MANAGED.PREVIEW_PLUGIN_IMPACT, { operation: 'rollback', pluginId: 'p', revision: 2 });
    expect(previewPluginImpact).toHaveBeenCalledOnce();
    expect(load).not.toHaveBeenCalled();
  });

  it('refuses closed windows on the same load as a live caller before any project or plugin work', async () => {
    const event = createMockHostEvent({ id: 4 });
    const add = h.handlers.get(IPC.MANAGED.ADD_PROJECT_PART)!(event, project.path, 'key', 'hash', { mode: 'copy', name: 'part' });
    const inspect = h.handlers.get(IPC.MANAGED.PREVIEW_PLUGIN_IMPACT)!(event, reimport);
    const live = call(IPC.MANAGED.PROJECT_TEMPLATES);
    Object.assign(event.sender, { isDestroyed: () => true });
    expect(await add).toMatchObject({ ok: false, code: 'failed' });
    expect(await inspect).toMatchObject({ ok: false, code: 'failed' });
    expect(list).not.toHaveBeenCalled();
    expect(tools.addProjectPart).not.toHaveBeenCalled();
    expect(previewPluginImpact).not.toHaveBeenCalled();
    expect(await live).toEqual({ ok: true, value: ['template'] });
    const warm = call(IPC.MANAGED.PROJECT_PARTS, project.path);
    expect(tools.projectPartsInventory).toHaveBeenCalledWith(service, project.path);
    expect(await warm).toEqual({ ok: true, value: ['part'] });
    expect(load).toHaveBeenCalledOnce();
  });

  it('returns a bounded failure and never repeats a write on a later retry', async () => {
    load.mockImplementationOnce(() => { throw new Error('/private/missing-chunk'); });
    const failed = await call(IPC.MANAGED.KEEP_PROJECT_TEMPLATE, project.path, 't', 'hash');
    expect(failed).toMatchObject({ ok: false, code: 'failed' });
    expect(JSON.stringify(failed)).not.toContain('/private');
    vi.doMock('../services/managed-agents/library-imports', load);
    expect(await call(IPC.MANAGED.PROJECT_TEMPLATES)).toEqual({ ok: true, value: ['template'] });
    expect(load).toHaveBeenCalledTimes(2);
    expect(tools.keepProjectTemplate).not.toHaveBeenCalled();
  });

  it('preserves part and template arguments, including explicit permission choices', async () => {
    const choice = { mode: 'reuse', partId: 'p' };
    const add = { name: 'Template', approvePermissions: false };
    const update = { approvePermissions: true, targets: [{ projectPath: '/p', agentId: 'a' }] };
    for (const [channel, fn, ...args] of [
      [IPC.MANAGED.REVIEW_PROJECT_PART, tools.reviewProjectPart, 'key'],
      [IPC.MANAGED.ADD_PROJECT_PART, tools.addProjectPart, 'key', 'hash', choice],
      [IPC.MANAGED.UPDATE_PROJECT_PART, tools.updateProjectPart, 'part', 2, 'hash'],
      [IPC.MANAGED.KEEP_PROJECT_PART, tools.keepProjectPart, 'part', 'hash'],
      [IPC.MANAGED.REVIEW_PROJECT_TEMPLATE, tools.reviewProjectTemplate, 'key', false],
      [IPC.MANAGED.ADD_PROJECT_TEMPLATE, tools.addProjectTemplate, 'key', 'hash', add],
      [IPC.MANAGED.UPDATE_PROJECT_TEMPLATE, tools.updateProjectTemplate, 'template', 'hash', update],
      [IPC.MANAGED.KEEP_PROJECT_TEMPLATE, tools.keepProjectTemplate, 'template', 'hash'],
    ] as const) {
      expect(await call(channel, project.path, ...args)).toMatchObject({ ok: true });
      expect(fn).toHaveBeenCalledExactlyOnceWith(service, project.path, ...args);
    }
    expect(load).toHaveBeenCalledOnce();
  });

  it('preserves registered-project discovery, preview, explicit commit and the original reimport actor', async () => {
    const candidate = { kind: 'plugin', id: 'candidate', nativeName: 'Native' };
    tools.discoverManagedAssets.mockResolvedValue({ candidates: [candidate], notes: [] });
    const commit = vi.fn(() => 'imported');
    tools.prepareManagedAssetImport.mockResolvedValue({ preview: { candidate }, commit });
    expect(await call(IPC.MANAGED.DISCOVER_PLUGINS, project.path)).toMatchObject({ ok: true, value: [{ projectId: project.id, candidates: [{ id: 'candidate' }] }] });
    expect(await call(IPC.MANAGED.PREVIEW_PLUGIN_IMPORT, project.path, 'candidate')).toMatchObject({ ok: true, value: { candidate, suggestedName: 'Native' } });
    expect(commit).not.toHaveBeenCalled();
    expect(await call(IPC.MANAGED.IMPORT_PLUGIN, project.path, 'candidate', 'Copy')).toEqual({ ok: true, value: 'imported' });
    expect(commit).toHaveBeenCalledExactlyOnceWith('user');
    previewPluginImpact.mockImplementation((_id, input) => input.readSnapshot());
    await h.handlers.get(IPC.MANAGED.PREVIEW_PLUGIN_IMPACT)!(createMockHostEvent({ id: 9 }), reimport);
    expect(previewPluginImpact).toHaveBeenCalledWith('plugin', expect.objectContaining({ operation: 'reimport' }), 'renderer:9');
    expect(tools.readPluginCandidate).toHaveBeenCalledWith(expect.objectContaining({ projectId: project.id, root: project.path }), 'candidate');
    expect(load).toHaveBeenCalledOnce();
  });
});
