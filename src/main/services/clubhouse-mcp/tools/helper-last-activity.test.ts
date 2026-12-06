import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DurableAgentConfig, Project } from '../../../../shared/types';
import type { ChatEvent } from '../../../../shared/chat';
import type { McpToolResult } from '../types';

const PROJECT = path.join(path.sep, 'tmp', 'project-last-activity');
const agents = new Map<string, DurableAgentConfig>();
let configGeneration = 1;
const ptyState = vi.hoisted(() => ({
  running: new Set<string>(),
  lastActivity: new Map<string, number>(),
}));

vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));
vi.mock('../../agent-runtime/chat-transcript', () => ({
  agentMediaDir: (agentId: string) => `/tmp/media/${agentId}`,
  appendChatEvent: vi.fn(async (_e: ChatEvent) => {}),
  readChatTranscript: vi.fn(async () => []),
}));
vi.mock('../../pty-manager', () => ({
  isRunning: vi.fn((id: string) => ptyState.running.has(id)),
  isStopping: vi.fn(() => false),
  getLastActivity: vi.fn((id: string) => ptyState.lastActivity.get(id) ?? null),
  getBuffer: vi.fn(() => ''),
  hasReceivedInput: vi.fn(() => false),
  processIdentity: vi.fn(() => 'pty-proc'),
  write: vi.fn(),
  kill: vi.fn(),
  gracefulKill: vi.fn(),
}));
vi.mock('../../agent-config', () => ({
  getDurableConfig: async (_projectPath: string, id: string) => agents.get(id) ?? null,
  listDurable: async () => [...agents.values()],
  isSameProject: async (a: string, b: string) => path.resolve(a) === path.resolve(b),
  projectKey: async (p: string) => path.resolve(p),
  agentConfigGeneration: () => configGeneration,
  onAgentConfigChanged: () => () => {},
  updateDurableConfig: vi.fn(),
  setHelperStartFields: vi.fn(),
  checkDurableCreation: vi.fn(),
}));
vi.mock('../../helper-index', () => ({
  listAllHelpers: vi.fn(async () => [...agents.values()]
    .filter((a) => a.parentAgentId && !a.disposedAt)
    .map((config) => ({ projectPath: PROJECT, config }))),
  listHelpersEverywhere: vi.fn(async (_home: string, id: string) => [...agents.values()]
    .filter((a) => a.parentAgentId === id && !a.disposedAt)
    .map((config) => ({ projectPath: PROJECT, config }))),
  findParent: vi.fn(async () => null),
}));
vi.mock('../../project-store', () => ({
  list: async (): Promise<Project[]> => [{ id: 'proj-1', name: 'Project', path: PROJECT }],
}));
vi.mock('../../git-service', () => ({
  getGitInfo: vi.fn(async () => ({ hasGit: false, branch: '', status: [], log: [], ahead: 0, behind: 0 })),
  findGitCommonDir: async (dir: string) => path.join(dir, '.git'),
  getDefaultBranch: async () => 'main',
}));
vi.mock('../../clubhouse-owned-files', () => ({
  withoutClubhouseOwnedChanges: async (_dir: string, entries: unknown[]) => entries,
}));
vi.mock('../../agent-system', () => ({
  isAgentRunning: (id: string) => isChatAgent(id) || ptyState.running.has(id),
  isAgentStopping: () => false,
  spawnAgent: vi.fn(),
  killAgent: vi.fn(),
  waitForAgentStopped: vi.fn(),
}));

import { agentRegistry } from '../../agent-registry';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { callTool, _resetForTesting } from '../tool-registry';
import { setMcpCaller, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import {
  ChatAgentRuntime,
  clearChatRuntimes,
  isChatAgent,
  registerChatRuntime,
  unregisterChatRuntime,
} from '../../agent-runtime';
import { FakeChatDriver } from '../../agent-runtime/fake-chat-driver';
import { publishFromHookEvent, resetAppEventBus } from '../../app-event-bus';
import { registerHelperTools, _resetHelperToolsForTesting } from './helper-tools';

function parse(result: McpToolResult): { helpers: Array<Record<string, unknown>> } {
  const [first] = result.content;
  if (first?.type !== 'text' || typeof first.text !== 'string') {
    throw new Error(`expected a text result, got ${JSON.stringify(result)}`);
  }
  if (result.isError) throw new Error(`tool error: ${first.text}`);
  return JSON.parse(first.text) as { helpers: Array<Record<string, unknown>> };
}

async function flush(times = 8): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

function addAgent(config: Partial<DurableAgentConfig> & { id: string }): DurableAgentConfig {
  const full: DurableAgentConfig = {
    name: config.id,
    color: 'indigo',
    createdAt: '2026-12-06T10:00:00.000Z',
    orchestrator: 'claude-code',
    ...config,
  };
  agents.set(full.id, full);
  return full;
}

describe('list_helpers lastActivity (#4945)', () => {
  const createdRuntimes: ChatAgentRuntime[] = [];

  beforeEach(() => {
    agents.clear();
    configGeneration += 1;
    ptyState.running.clear();
    ptyState.lastActivity.clear();
    for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
    clearChatRuntimes();
    resetAppEventBus();
    _resetOrchestrationGateForTesting();
    _resetMcpCallGateForTesting();
    _resetHelperToolsForTesting();
    _resetForTesting();
    registerHelperTools();

    const orch = addAgent({ id: 'orch', name: 'Orchestrator' });
    agentRegistry.register('orch', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'chat' });
    setMcpCaller('orch', PROJECT, orch);
    setOrchestrationEnabled('orch', true);
  });

  afterEach(async () => {
    for (const rt of createdRuntimes.splice(0)) {
      if (rt.isRunning()) await rt.stop();
    }
    clearChatRuntimes();
    resetAppEventBus();
    for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
    _resetHelperToolsForTesting();
  });

  it('advances lastActivity on output, tool calls, and turn end for an Antigravity ACP chat helper', async () => {
    const t0 = Date.parse('2026-12-06T10:00:00.000Z');
    let clock = t0;

    addAgent({
      id: 'agy-helper',
      name: 'AgyHelper',
      parentAgentId: 'orch',
      orchestrator: 'antigravity-cli',
      createdAt: new Date(t0).toISOString(),
    });
    agentRegistry.register('agy-helper', { projectPath: PROJECT, orchestrator: 'antigravity-cli', runtime: 'chat' });

    const driver = new FakeChatDriver();
    const runtime = new ChatAgentRuntime({
      agentId: 'agy-helper',
      provider: 'antigravity-cli',
      driverId: 'antigravity_acp',
      cwd: PROJECT,
      level: 'auto',
      idleTimeoutMs: 0,
      now: () => clock,
      startSession: () => driver.start({
        agentId: 'agy-helper',
        provider: 'antigravity-cli',
        cwd: PROJECT,
        binaryPath: '/bin/agy',
        level: 'auto',
      }),
    });
    createdRuntimes.push(runtime);
    registerChatRuntime(runtime);
    await runtime.start();
    await flush();

    // Initially at spawn time.
    let [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(t0).toISOString());

    // 15 minutes later: turn starts and streams output.
    clock = t0 + 15 * 60_000;
    driver.last.emit({ type: 'turn_started', data: { trigger: 'prompt' } });
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-1', text: 'Investigating...' } });
    await flush();
    [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(clock).toISOString());

    // 22 minutes after spawn: helper invokes a tool call.
    clock = t0 + 22 * 60_000;
    driver.last.emit({ type: 'tool_call', data: { toolCallId: 'tc-1', kind: 'read', toolName: 'read_file', title: 'Read file', status: 'in_progress' } });
    await flush();
    [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(clock).toISOString());

    // 35 minutes after spawn: turn finishes.
    clock = t0 + 35 * 60_000;
    driver.last.emit({ type: 'turn_ended', data: { stopReason: 'end_turn' } });
    await flush();
    [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(clock).toISOString());
  });

  it('advances lastActivity on live PTY output and terminal hooks for a PTY/TUI helper', async () => {
    const t0 = Date.parse('2026-12-06T10:00:00.000Z');
    addAgent({
      id: 'pty-helper',
      name: 'PtyHelper',
      parentAgentId: 'orch',
      orchestrator: 'claude-code',
      createdAt: new Date(t0).toISOString(),
    });
    agentRegistry.register('pty-helper', { projectPath: PROJECT, orchestrator: 'claude-code', runtime: 'pty' });
    ptyState.running.add('pty-helper');
    ptyState.lastActivity.set('pty-helper', t0);

    let [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(t0).toISOString());

    // 18 minutes later: PTY emits output chunks.
    const tOutput = t0 + 18 * 60_000;
    ptyState.lastActivity.set('pty-helper', tOutput);
    [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(tOutput).toISOString());

    // 27 minutes later: terminal hook reports tool activity / turn stop.
    const tHook = t0 + 27 * 60_000;
    publishFromHookEvent('pty-helper', { kind: 'pre_tool', rawName: 'PreToolUse', toolName: 'Bash' }, tHook);
    [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(tHook).toISOString());
  });

  it('is monotonic and never moves lastActivity backwards across clock skew or runtime exit', async () => {
    const t0 = Date.parse('2026-12-06T10:00:00.000Z');
    let clock = t0;

    addAgent({
      id: 'mono-helper',
      name: 'MonoHelper',
      parentAgentId: 'orch',
      orchestrator: 'codex-cli',
      createdAt: new Date(t0).toISOString(),
    });
    agentRegistry.register('mono-helper', { projectPath: PROJECT, orchestrator: 'codex-cli', runtime: 'chat' });

    const driver = new FakeChatDriver();
    const runtime = new ChatAgentRuntime({
      agentId: 'mono-helper',
      provider: 'codex-cli',
      driverId: 'codex_app_server',
      cwd: PROJECT,
      level: 'auto',
      idleTimeoutMs: 0,
      now: () => clock,
      startSession: () => driver.start({
        agentId: 'mono-helper',
        provider: 'codex-cli',
        cwd: PROJECT,
        binaryPath: '/bin/codex',
        level: 'auto',
      }),
    });
    createdRuntimes.push(runtime);
    registerChatRuntime(runtime);
    await runtime.start();
    await flush();

    // Advance to T0 + 30 min.
    const t30 = t0 + 30 * 60_000;
    clock = t30;
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-2', text: 'Done.' } });
    await flush();
    let [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(t30).toISOString());

    // Clock steps backwards: lastActivity must not regress.
    clock = t0 + 5 * 60_000;
    driver.last.emit({ type: 'agent_message_chunk', data: { messageId: 'm-3', text: 'Late chunk' } });
    await flush();
    [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(t30).toISOString());

    // Runtime unregisters before lastSleep is persisted to config: must not regress to createdAt.
    unregisterChatRuntime('mono-helper', runtime);
    [helper] = parse(await callTool('orch', 'list_helpers', {})).helpers;
    expect(helper.lastActivity).toBe(new Date(t30).toISOString());
  });
});
