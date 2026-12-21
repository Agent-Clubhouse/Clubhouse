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
    listPluginMcpGovernance: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    proposePluginMcp: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    reviewPluginMcp: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
    revokePluginMcp: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  },
}));

vi.mock('../services/managed-agents/restart-status', () => ({ readRestartStatus: h.readRestart }));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp/clubhouse-test-home' },
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => { h.handlers.set(channel, fn); } },
}));
vi.mock('../services/managed-agents', () => ({
  managedAgents: () => h.service, dismissMigrationNotice: vi.fn(), restartManagedAgent: vi.fn(), statusFor: vi.fn(), isAgentWorking: vi.fn(),
}));
vi.mock('../services/managed-agents/agents', () => ({ applyManagedSettings: vi.fn(), convertToManaged: vi.fn(), createManagedAgent: vi.fn(), previewConvert: vi.fn() }));
vi.mock('../services/managed-agents/auto-migrate', () => ({ withSwitchLock: vi.fn() }));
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


describe('host-only bundled MCP governance IPC', () => {
  it('derives the review session from the authenticated sender and forwards identity-only inputs', async () => {
    h.service.listPluginMcpGovernance.mockResolvedValue([]);
    expect(await call(IPC.MANAGED.LIST_PLUGIN_MCP_GOVERNANCE, '/fixture', 'agent')).toEqual({ ok: true, value: [] });
    expect(h.service.listPluginMcpGovernance).toHaveBeenCalledWith('/fixture', 'agent', 'renderer:1');
    await call(IPC.MANAGED.PROPOSE_PLUGIN_MCP, '/fixture', 'agent', 'plugin', 'child');
    expect(h.service.proposePluginMcp).toHaveBeenCalledWith('/fixture', 'agent', 'plugin', 'child', 'renderer:1');
    await call(IPC.MANAGED.REVIEW_PLUGIN_MCP, '/fixture', 'agent', 'plugin', 'child', 'record', 'a'.repeat(64));
    expect(h.service.reviewPluginMcp).toHaveBeenCalledWith('/fixture', 'agent', 'plugin', 'child', 'record', 'a'.repeat(64), 'renderer:1');
    await call(IPC.MANAGED.REVOKE_PLUGIN_MCP, '/fixture', 'agent', 'plugin', 'child', 'record');
    expect(h.service.revokePluginMcp).toHaveBeenCalledWith('/fixture', 'agent', 'plugin', 'child', 'record', 'renderer:1');
  });

  it('rejects malformed execution inputs and guest/subframe senders before the host service', () => {
    expect(() => call(IPC.MANAGED.PROPOSE_PLUGIN_MCP, '/fixture', 'agent', 'plugin', { command: 'node', allow: true })).toThrow();
    expect(() => call(IPC.MANAGED.REVIEW_PLUGIN_MCP, '/fixture', 'agent', 'plugin', 'child', 'record', 'x'.repeat(65))).toThrow();
    const handler = h.handlers.get(IPC.MANAGED.PROPOSE_PLUGIN_MCP)!;
    expect(() => handler(createMockHostEvent({ type: 'webview' }), '/fixture', 'agent', 'plugin', 'child')).toThrow();
    expect(() => handler(createMockHostEvent({ subframeUrl: 'https://example.com' }), '/fixture', 'agent', 'plugin', 'child')).toThrow();
    expect(h.service.proposePluginMcp).not.toHaveBeenCalled();
    expect(h.service.reviewPluginMcp).not.toHaveBeenCalled();
  });
});
