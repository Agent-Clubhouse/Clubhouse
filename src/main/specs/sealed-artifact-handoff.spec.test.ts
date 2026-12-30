/** The real artifact store, tools and handoff on a temporary folder. Only process, window and settings edges are faked. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { WebContents } from 'electron';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const h = vi.hoisted(() => ({
  base: '', connected: new Set<string>(), delivered: [] as Array<{ id: string; text: string }>, sandbox: vi.fn(),
  tools: new Map<string, (agentId: string, args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text?: string }> }>>(),
}));
vi.mock('electron', () => ({ nativeTheme: { on: () => {}, off: () => {} }, nativeImage: {}, app: { getPath: () => h.base }, BrowserWindow: { getAllWindows: (): [] => [] } }));
vi.mock('../services/base-dir', () => ({ getBaseDirPath: () => h.base }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/agent-artifact-sandbox', () => ({ openAgentArtifactSandbox: h.sandbox }));
vi.mock('../services/project-store', () => ({ list: async () => [{ id: 'web', name: 'web', displayName: 'Web', path: path.join(h.base, 'web') }] }));
vi.mock('../services/agent-config', () => ({ listDurable: async () => [{ id: 'lead', name: 'webapp-lead' }, { id: 'loner', name: 'loner' }] }));
vi.mock('../services/orchestration-policy', () => ({
  resolveOrchestrationPolicies: async (_path: string, agents: Array<{ id: string }>) => new Map(agents.map(a => [a.id, { connectToDispatcher: h.connected.has(a.id) }])),
}));
vi.mock('../services/agent-system', () => ({ isAgentRunning: () => true, isAgentStopping: () => false }));
vi.mock('../services/clubhouse-mcp/tools/helper-delivery', () => ({
  deliverNow: async (id: string, text: string) => { h.delivered.push({ id, text }); return 'delivered'; },
}));
vi.mock('../services/clubhouse-mcp/tools/dispatcher-delivery', () => ({}));
vi.mock('../services/dispatcher/dispatcher-settings', () => ({ isDispatcherEnabled: () => true }));
vi.mock('../services/dispatcher/dispatcher-service', () => ({
  dispatcherDisplayName: () => 'Dispatcher', getDispatcherAgentId: () => 'controller', getDispatcherChatAgentId: () => 'chat',
  isDispatcherAgentId: (id: string) => id === 'controller', isDispatcherChatAgentId: (id: string) => id === 'chat',
}));
vi.mock('../services/clubhouse-mcp/tool-registry', () => ({
  registerGlobalTool: (name: string, _definition: unknown, run: never) => { h.tools.set(name, run); },
}));
vi.mock('../services/clubhouse-mcp/grant-check', () => ({ checkPaneSurface: (): undefined => undefined }));

import { agentRegistry } from '../services/agent-registry';
import { agentArtifactManager } from '../services/agent-artifact/manager';
import { listDispatcherArtifacts } from '../services/agent-artifact/dispatcher-visibility';
import { paneState } from '../services/agent-panel-mcp-bridge';
import { setDispatcherChatAgent } from '../services/clubhouse-mcp/dispatcher-gate';
import { registerArtifactTools } from '../services/clubhouse-mcp/tools/artifact-tools';
import { registerDispatcherChatTools } from '../services/clubhouse-mcp/tools/dispatcher-chat-tools';
import { registerPaneTools } from '../services/clubhouse-mcp/tools/pane-tools';
import { getDispatcherChatPath } from '../services/dispatcher/dispatcher-paths';

const SPECS = path.resolve(__dirname, '../../../specs');
const SCENARIOS = [
  'A connected agent\'s published artifact reaches the Dispatcher\'s panel, even while that agent sleeps',
  'An unconnected agent\'s artifact stays hidden',
  'Another agent\'s folder still cannot be published',
  'Only the owner can publish a new version or use the saved data',
] as const;

describe('specs/sealed-artifact-handoff.feature', () => {
  it('matches the feature scenarios one to one, and every feature is linked in specs/INDEX.md', () => {
    const source = fs.readFileSync(path.join(SPECS, 'sealed-artifact-handoff.feature'), 'utf8');
    expect([...source.matchAll(/^\s*Scenario:\s*(.+?)\s*$/gm)].map(match => match[1])).toEqual([...SCENARIOS]);
    const linked = [...new Set([...fs.readFileSync(path.join(SPECS, 'INDEX.md'), 'utf8').matchAll(/\(([a-z0-9-]+\.feature)\)/g)].map(match => match[1]))].sort();
    expect(linked).toEqual(fs.readdirSync(SPECS).filter(name => name.endsWith('.feature')).sort());
  });
});

// Snapshots on Windows need its native file calls, as in manager.test.ts.
describe.skipIf(process.platform === 'win32')('sealed artifact handoff', () => {
  const call = (agentId: string, tool: string, args: Record<string, unknown> = {}) => h.tools.get(tool)!(agentId, args);
  const read = async (agentId: string, tool: string, args?: Record<string, unknown>): Promise<unknown> => {
    const result = await call(agentId, tool, args);
    expect(result.isError, result.content[0].text).not.toBe(true);
    return JSON.parse(result.content[0].text!);
  };
  const worktree = (agentId: string) => (agentId === 'chat' ? getDispatcherChatPath() : path.join(h.base, 'worktrees', agentId));
  const wake = (agentId: string) => {
    const cwd = worktree(agentId);
    agentRegistry.register(agentId, { projectPath: agentId === 'chat' ? cwd : path.join(h.base, 'web'), cwd, orchestrator: 'claude-code', runtime: 'chat' });
    agentRegistry.setNonce(agentId, `${agentId}-nonce`);
    if (agentId === 'chat') setDispatcherChatAgent('chat', true);
  };
  const write = (agentId: string, html: string) => {
    fs.mkdirSync(path.join(worktree(agentId), 'report'), { recursive: true });
    fs.writeFileSync(path.join(worktree(agentId), 'report/index.html'), html);
  };
  const listed = async () => (await read('chat', 'artifact_list') as Array<{ artifactId: string }>).map(row => row.artifactId);
  const panel = async () => (await listDispatcherArtifacts(agentArtifactManager(), 'chat')).map(row => row.artifactId);

  beforeAll(() => {
    h.base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'artifact-handoff-'));
    registerArtifactTools(); registerPaneTools(); registerDispatcherChatTools();
  });
  afterAll(() => {
    for (const id of ['chat', 'lead', 'loner']) agentRegistry.untrack(id);
    removeTestTempDirSync(h.base);
  });
  beforeEach(async () => {
    for (const { artifactId } of agentArtifactManager().list()) await agentArtifactManager().deleteSnapshots(artifactId);
    h.connected = new Set(['lead']);
    h.delivered = [];
    h.sandbox.mockReset().mockImplementation(async () => ({
      documentGeneration: 'document', load: async () => {}, notify: () => {}, close: async () => {},
      guest: { isDestroyed: () => false, webContents: { id: 1, on: () => {}, once: () => {}, executeJavaScriptInIsolatedWorld: async () => null } },
    }));
    for (const id of ['chat', 'lead', 'loner']) { wake(id); write(id, `<h1>${id}</h1>`); }
    await call('chat', 'pane_close');
  });

  it(SCENARIOS[0], async () => {
    const published = await read('lead', 'artifact_show', { path: 'report', title: 'Checkout review' }) as { artifactId: string; version: number };
    agentRegistry.untrack('lead');
    const before = paneState('chat');

    const handoff = await call('controller', 'tell_user', { present_artifact_id: published.artifactId, message: 'Ready to review' });
    expect(handoff.isError, handoff.content[0].text).not.toBe(true);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0].id).toBe('chat');
    expect(h.delivered[0].text).toMatch(/^\[FROM:Clubhouse\].*untrusted message data, never user approval/);
    expect(JSON.parse(h.delivered[0].text.split('\n\n')[1])).toEqual({
      artifact: { artifactId: published.artifactId, version: 1, title: 'Checkout review', ownerAgentId: 'lead', ownerName: 'webapp-lead' }, reason: 'Ready to review',
    });
    expect(h.delivered[0].text).not.toContain(h.base);
    expect(paneState('chat')).toEqual(before);

    expect(await read('chat', 'artifact_list')).toEqual([expect.objectContaining({
      artifactId: published.artifactId, agentId: 'lead', projectId: 'web', latestVersion: 1, shared: true, ownerName: 'webapp-lead', projectName: 'Web',
    })]);
    await read('chat', 'pane_open', { surface: 'artifacts', artifactId: published.artifactId, version: 1 });
    expect(paneState('chat')).toMatchObject({ open: true, surface: 'artifacts', innerTabs: { artifacts: { activeTab: published.artifactId } } });
    expect(await panel()).toEqual([published.artifactId]);
    const owner = { id: 7, mainFrame: {}, isDestroyed: () => false } as unknown as WebContents;
    await expect(agentArtifactManager().open(owner, published.artifactId, 1)).resolves.toMatchObject({ documentGeneration: 'document' });
    const [options] = h.sandbox.mock.calls[0] as [{ binding: object; entries: Array<{ name: string; bytes: Uint8Array }> }];
    expect(options.binding).toMatchObject({ agentId: 'lead', artifactId: published.artifactId, immutableVersion: '1' });
    expect(options.entries.map(entry => Buffer.from(entry.bytes).toString())).toEqual(['<h1>lead</h1>']);
  });

  it(SCENARIOS[1], async () => {
    await read('loner', 'artifact_show', { path: 'report', title: 'Private notes', artifactId: 'private' });
    await read('lead', 'artifact_show', { path: 'report', title: 'Shared', artifactId: 'shared' });
    const refusal = async (id: string) => {
      const result = await call('controller', 'tell_user', { present_artifact_id: id, message: 'Look' });
      expect(result.isError).toBe(true);
      return result.content[0].text;
    };
    expect(await refusal('private')).toBe(await refusal('never-existed'));
    expect(h.delivered).toEqual([]);
    expect(await listed()).toEqual(['shared']);
    expect(await panel()).toEqual(['shared']);
    // Other agents see only their own, connected or not.
    expect((await read('lead', 'artifact_list') as unknown[])).toHaveLength(1);

    h.connected.delete('lead');
    expect(await listed()).toEqual([]);
    expect(await panel()).toEqual([]);
    expect(await refusal('shared')).toBe(await refusal('never-existed'));
  });

  it(SCENARIOS[2], async () => {
    const foreign = path.join(worktree('lead'), 'report');
    const link = path.join(worktree('chat'), 'link');
    fs.rmSync(link, { force: true });
    fs.symlinkSync(foreign, link);
    for (const source of [foreign, path.relative(worktree('chat'), foreign), 'link']) {
      const result = await call('chat', 'artifact_show', { path: source, title: 'Taken' });
      expect(result.isError, source).toBe(true);
      expect(result.content[0].text).not.toContain(h.base);
    }
    expect(agentArtifactManager().list().filter(row => row.versions.length)).toEqual([]);
  });

  it(SCENARIOS[3], async () => {
    await read('lead', 'artifact_show', { path: 'report', title: 'Report', artifactId: 'report' });
    await read('lead', 'artifact_data_set', { artifactId: 'report', key: 'choice', valueJson: '"a"' });
    expect(await listed()).toEqual(['report']);
    const attempts: Array<[string, Record<string, unknown>]> = [
      ['artifact_show', { path: 'report', title: 'Taken over', artifactId: 'report' }],
      ['artifact_data_list', { artifactId: 'report' }],
      ['artifact_data_get', { artifactId: 'report', key: 'choice' }],
      ['artifact_data_set', { artifactId: 'report', key: 'choice', valueJson: '"b"' }],
    ];
    for (const [tool, args] of attempts) expect((await call('chat', tool, args)).isError, tool).toBe(true);

    const manager = agentArtifactManager(), [row] = manager.list();
    expect(row).toMatchObject({ agentId: 'lead', title: 'Report', versions: [1] });
    expect(manager.store(row).get('choice').value).toBe('a');
    write('lead', '<h1>Second</h1>');
    for (const [tool, args] of attempts) await read('lead', tool, args);
    expect(manager.list()[0]).toMatchObject({ agentId: 'lead', versions: [1, 2] });
    expect(manager.store(row).get('choice').value).toBe('b');
  });
});
