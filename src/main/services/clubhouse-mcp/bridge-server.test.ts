import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// What the gate decides is covered in mcp-call-gate.test.ts and test/mcp-off.
vi.mock('./mcp-call-gate', async (original) => ({ ...await original<typeof import('./mcp-call-gate')>(), mcpCallAccess: () => 'open' }));
import * as http from 'http';
import { agentScratchDir } from '../agent-scratch';

// A start can be made to fail (a port in use) by handing it a dead server once.
const createServerOverride = vi.hoisted(() => ({ next: null as unknown }));
vi.mock('http', async (original) => {
  const actual = await original<typeof import('http')>();
  const createServer = ((...args: Parameters<typeof actual.createServer>) => {
    const dead = createServerOverride.next;
    createServerOverride.next = null;
    return dead ?? actual.createServer(...args);
  }) as typeof actual.createServer;
  return { ...actual, createServer, default: { ...actual, createServer } };
});

// The production send handler is exercised below; process launch/input stays isolated.
const sleepingDelivery = vi.hoisted(() => ({ wake: vi.fn(), dispatcherWake: vi.fn(), dispatcherDelivery: vi.fn(), write: vi.fn() }));
vi.mock('./tools/agent-lifecycle', () => ({ sleepAgent: vi.fn(), wakeWiredAgent: sleepingDelivery.wake }));
vi.mock('./tools/dispatcher-delivery', () => ({
  isDispatcherTarget: () => false, deliverToDispatcher: sleepingDelivery.dispatcherDelivery,
  wakeDispatcher: sleepingDelivery.dispatcherWake, sleepingDispatcherHint: () => 'Agent is sleeping.',
}));
vi.mock('../pty-manager', () => ({ write: sleepingDelivery.write, getBuffer: () => '', isStopping: () => false }));

vi.mock('electron', async (importOriginal) => {
  const { app } = await importOriginal<typeof import('electron')>();
  return {
    app: {
      getPath: app.getPath,
    },
    BrowserWindow: {
      getAllWindows: () => [],
    },
  };
});

const mockGetAgentNonce = vi.fn<(id: string) => string | undefined>();
const mockAgentRegistryGet = vi.fn<(id: string) => unknown>();
const authListeners = new Set<(agentId: string) => void>();
vi.mock('../agent-registry', () => ({
  getAgentNonce: (id: string) => mockGetAgentNonce(id),
  agentRegistry: {
    get: (id: string) => mockAgentRegistryGet(id),
    onAuthChange: (l: (agentId: string) => void) => { authListeners.add(l); return () => authListeners.delete(l); },
  },
}));
/** What agent-registry does on setNonce (changed) or untrack. */
const emitAuthChange = (agentId: string) => { for (const l of authListeners) l(agentId); };

vi.mock('../log-service', () => ({
  appLog: vi.fn(),
}));

const mockRecordMcpToolCall = vi.hoisted(() => vi.fn());
vi.mock('../../telemetry/agent-signals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../telemetry/agent-signals')>()),
  recordMcpToolCall: mockRecordMcpToolCall,
}));

const mockBroadcast = vi.fn();
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: (...args: unknown[]) => mockBroadcast(...args),
}));

import Ajv from 'ajv';
import * as bridgeServer from './bridge-server';
import { registerAgentTools } from './tools/agent-tools';
import { appLog } from '../log-service';
import { bindingManager } from './binding-manager';

import { groupProjectRegistry } from '../group-project-registry';
import { registerBuiltinProviders } from '../../orchestrators';
import type { McpBinding } from './types';
import * as toolRegistry from './tool-registry';
import { registerToolTemplate, registerGlobalTool, buildToolName, getScopedToolList, _resetForTesting as resetTools } from './tool-registry';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from './orchestration-gate';
import { IPC } from '../../../shared/ipc-channels';

/** Keep this transport fixture small while using the real sleeping-send handler. */
function registerRealSendMessage(): void {
  const registrations = vi.spyOn(toolRegistry, 'registerToolTemplate');
  let send: Parameters<typeof registerToolTemplate> | undefined;
  try {
    registerAgentTools();
    send = registrations.mock.calls.find(([, nameSuffix]) => nameSuffix === 'send_message');
  } finally { registrations.mockRestore(); }
  resetTools();
  if (!send) throw new Error('Missing production send_message definition');
  registerToolTemplate(...send);
  for (const mock of Object.values(sleepingDelivery)) mock.mockClear();
}

function makeRequest(port: number, method: string, path: string, body?: unknown, nonce?: string, rawBody?: string): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve, reject) => {
    const data = rawBody ?? (body ? JSON.stringify(body) : undefined);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
        ...(nonce ? { 'X-Clubhouse-Nonce': nonce } : {}),
      },
    }, (res) => {
      let responseBody = '';
      res.on('data', (chunk) => { responseBody += chunk; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(responseBody); } catch { parsed = responseBody; }
        resolve({ statusCode: res.statusCode || 0, body: parsed });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** POST a body in two separate socket writes, split at the given byte offset. */
function postSplitBody(port: number, path: string, data: Buffer, splitAt: number, nonce: string): Promise<{ statusCode: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'X-Clubhouse-Nonce': nonce },
    }, (res) => {
      let responseBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { responseBody += chunk; });
      res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: JSON.parse(responseBody) }));
    });
    req.on('error', reject);
    req.write(data.subarray(0, splitAt));
    setTimeout(() => req.end(data.subarray(splitAt)), 20);
  });
}

/** A raw request returning status, headers and body. */
function rawRequest(port: number, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path, method,
      headers: { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ statusCode: res.statusCode || 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** Open a GET stream; resolves once headers arrive, collecting chunks into `chunks`. */
function openStream(port: number, path: string, headers: Record<string, string>): Promise<{ statusCode: number; chunks: string[]; ended: Promise<void>; close(): void }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: string[] = [];
      const ended = new Promise<void>((done) => { res.on('end', () => done()); res.on('close', () => done()); });
      res.on('data', (c) => chunks.push(c.toString()));
      resolve({ statusCode: res.statusCode || 0, chunks, ended, close: () => res.destroy() });
    });
    req.on('error', (err) => { if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err); });
    req.end();
  });
}

// Callable identities belong to managed binding lifetimes, not reconstructed descriptors.
function boundBinding(descriptor: McpBinding): McpBinding {
  const binding = bindingManager.getBindingsForAgent(descriptor.agentId).find(b => b.targetId === descriptor.targetId);
  if (!binding) throw new Error(`Missing test binding: ${descriptor.agentId} -> ${descriptor.targetId}`);
  return binding;
}

describe('BridgeServer', () => {
  let port: number;

  beforeEach(async () => {
    bindingManager._resetForTesting();
    resetTools();
    _resetOrchestrationGateForTesting();
    mockGetAgentNonce.mockReturnValue('test-nonce');
    mockBroadcast.mockReset();
    port = await bridgeServer.start();
  });

  afterEach(() => {
    bridgeServer.stop();
  });

  it('starts and returns a port', () => {
    expect(port).toBeGreaterThan(0);
    expect(bridgeServer.getPort()).toBe(port);
  });

  it('handles MCP initialize', async () => {
    const { statusCode, body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {},
    }, 'test-nonce');

    expect(statusCode).toBe(200);
    expect(body.result.protocolVersion).toBe('2024-11-05');
    expect(body.result.capabilities.tools.listChanged).toBe(true);
    expect(body.result.serverInfo.name).toBe('clubhouse');
    expect(body.result.instructions).toContain(agentScratchDir('agent-1'));
    expect(body.result.instructions).toContain('deleted on disposal');
  });

  it('serializes read, write and destructive annotations on global and scoped tools', async () => {
    setOrchestrationEnabled('agent-1', true);
    const board = vi.spyOn(groupProjectRegistry, 'getSync').mockReturnValue({
      id: 'board', name: 'Board', description: '', instructions: '', createdAt: '',
      metadata: {},
    });
    const definition = { description: 'Annotation serialization', inputSchema: { type: 'object' as const } };
    const handler = async () => ({ content: [] });
    registerGlobalTool('read_settings', definition, handler, { grant: { actions: ['settings.app.read'], target: 'app' } });
    registerGlobalTool('hand_off', definition, handler, { grant: { actions: ['agent.dispose'], target: 'my_helpers' } });
    // A member's board tool: the annotation is by suffix, whatever the declaration.
    registerToolTemplate('group-project', 'clear_topic', definition, handler, { grant: { actions: ['group_project.read'], target: 'bound' } });
    registerToolTemplate('browser', 'screenshot', definition, handler, { grant: { actions: ['browser.read'], target: 'bound' } });
    registerToolTemplate('browser', 'evaluate', definition, handler, { grant: { actions: ['browser.act'], target: 'bound' } });
    bindingManager.bind('agent-1', { targetId: 'board', targetKind: 'group-project', label: 'Board' });
    bindingManager.bind('agent-1', { targetId: 'page', targetKind: 'browser', label: 'Page' });

    try {
      const { statusCode, body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
        jsonrpc: '2.0', id: 1, method: 'tools/list',
      }, 'test-nonce');

      expect(statusCode).toBe(200);
      expect(body.result.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'read_settings', annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false } }),
        expect.objectContaining({ name: 'hand_off', annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false } }),
        expect.objectContaining({ name: expect.stringContaining('__clear_topic'), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false } }),
        expect.objectContaining({ name: 'browser__page__screenshot', annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true } }),
        expect.objectContaining({ name: 'browser__page__evaluate', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true } }),
      ]));
    } finally {
      board.mockRestore();
    }
  });

  it('decodes multi-byte UTF-8 characters split across request chunks', async () => {
    const data = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'req-€-🎉', method: 'initialize', params: {} }));
    const splitAt = data.indexOf(Buffer.from('€')) + 1;
    const { statusCode, body } = await postSplitBody(port, '/mcp/agent-1', data, splitAt, 'test-nonce');

    expect(statusCode).toBe(200);
    expect(body.id).toBe('req-€-🎉');
  });

  it('handles tools/list with empty bindings', async () => {
    const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    }, 'test-nonce');

    expect(body.result.tools).toEqual([]);
  });

  it.each(['claude-code', 'codex-cli', 'copilot-cli', undefined, ANTIGRAVITY_PROVIDER_ID])('adapts only Antigravity tools/list, without changing validation or cached schemas (%s)', async (orchestrator) => {
    mockAgentRegistryGet.mockReturnValue({ projectPath: '/test', runtime: 'chat', orchestrator });
    const schema = { type: 'object' as const, additionalProperties: false, properties: {
      days: { type: 'number', enum: [1, 7] }, mode: { type: 'string', enum: ['', 'none'] },
    } };
    const handler = vi.fn(async () => ({ content: [] }));
    registerGlobalTool('schema_probe', { description: 'Third-party schema', inputSchema: schema }, handler);
    registerToolTemplate('plugin', 'schema_probe', { description: 'Contributed schema', inputSchema: schema }, handler);
    bindingManager.bind('agent-1', { targetId: 'plugin-probe', targetKind: 'plugin', label: 'Plugin' });
    const original = JSON.stringify(getScopedToolList('agent-1'));
    expect(JSON.parse(original)).toHaveLength(2);
    const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'test-nonce');
    if (orchestrator === ANTIGRAVITY_PROVIDER_ID) {
      for (const tool of body.result.tools) {
        expect(tool.inputSchema).not.toHaveProperty('additionalProperties');
        expect(tool.inputSchema.properties.days).toMatchObject({ type: 'number' });
        expect(tool.inputSchema.properties.days).not.toHaveProperty('enum');
        expect(tool.inputSchema.properties.mode.enum).toEqual(['none']);
      }
    } else expect(JSON.stringify(body.result.tools)).toBe(original);
    expect(JSON.stringify(getScopedToolList('agent-1'))).toBe(original);
    const call = await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'schema_probe', arguments: { days: '7' } } }, 'test-nonce');
    expect(call.body.result.isError).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'codex-cli', 'copilot-cli', ANTIGRAVITY_PROVIDER_ID])(
    'emits open free-form object schemas that pass strict Ajv validation for %s (#4724)',
    async (orchestrator) => {
      mockAgentRegistryGet.mockReturnValue({ projectPath: '/test', runtime: 'chat', orchestrator });
      const noop = vi.fn(async () => ({ content: [] }));
      const testGrant = { grant: { actions: ['agent.read'] as const, target: 'self' as const } };
      registerGlobalTool('call_wire_tool_probe', {
        description: 'Call a wire tool',
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: 'string' },
            tool: { type: 'string' },
            arguments: { type: 'object', description: 'Free-form tool arguments.' },
          },
          required: ['target', 'tool'],
        },
      }, noop, testGrant);
      registerGlobalTool('offer_handoff_probe', {
        description: 'Offer handoff',
        inputSchema: {
          type: 'object',
          properties: {
            to: { type: 'string' },
            manifest: { type: 'object', description: 'Prepared manifest summary.' },
          },
          required: ['to'],
        },
      }, noop, testGrant);
      registerGlobalTool('answer_helper_question_probe', {
        description: 'Answer helper question',
        inputSchema: {
          type: 'object',
          properties: {
            requestId: { type: 'string' },
            answers: { type: 'object', description: 'Answers keyed by question number.' },
          },
          required: ['requestId'],
        },
      }, noop, testGrant);

      const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'test-nonce');
      const toolsByName = new Map<string, { inputSchema: Record<string, unknown> }>(
        body.result.tools.map((t: { name: string; inputSchema: Record<string, unknown> }) => [t.name, t]),
      );

      // Model strict closed-by-default validation (properties without additionalProperties -> closed).
      const closeUnspecified = (node: unknown): Record<string, unknown> => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return {};
        const rec = node as Record<string, unknown>;
        const out: Record<string, unknown> = { ...rec };
        if (rec.properties && typeof rec.properties === 'object' && !Array.isArray(rec.properties)) {
          out.properties = Object.fromEntries(
            Object.entries(rec.properties as Record<string, unknown>).map(([k, v]) => [k, closeUnspecified(v)]),
          );
          if (out.type === 'object' && out.additionalProperties === undefined) out.additionalProperties = false;
        }
        return out;
      };

      const ajv = new Ajv({ strict: true });
      const cases: Array<{ name: string; field: string; payload: Record<string, unknown> }> = [
        { name: 'call_wire_tool_probe', field: 'arguments', payload: { target: 'agent-2', tool: 'send_message', arguments: { message: 'x' } } },
        { name: 'offer_handoff_probe', field: 'manifest', payload: { to: 'agent-2', manifest: { fileCount: 1, totalBytes: 42, sha256: 'abc' } } },
        { name: 'answer_helper_question_probe', field: 'answers', payload: { requestId: 'req-1', answers: { '1': 'yes' } } },
      ];

      for (const { name, field, payload } of cases) {
        const schema = toolsByName.get(name)?.inputSchema;
        expect(schema, `${orchestrator}: missing ${name}`).toBeDefined();
        const fieldSchema = (schema!.properties as Record<string, Record<string, unknown>>)[field];
        if (orchestrator === ANTIGRAVITY_PROVIDER_ID) {
          expect(fieldSchema.properties).toHaveProperty('_clubhouse_omit');
          expect(fieldSchema.additionalProperties).toBe(true);
        } else {
          expect(fieldSchema.properties).toBeUndefined();
          expect(fieldSchema).not.toHaveProperty('additionalProperties');
        }
        const validate = ajv.compile(closeUnspecified(schema));
        expect(validate(payload), `${orchestrator}/${name}: ${JSON.stringify(validate.errors)}`).toBe(true);
      }
    },
  );

  it('leaves tools whose names Antigravity refuses out of its list, and still answers calls to them', async () => {
    const handler = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'sent' }] }));
    const inputSchema = { type: 'object' as const, properties: {} };
    registerGlobalTool('call_wire_tool_probe', { description: 'Global', inputSchema }, handler, { grant: 'called_tool' });
    registerToolTemplate('agent', 'send_message', { description: 'Send a message', inputSchema }, handler, { grant: 'called_tool' });
    let orchestrator = 'claude-code';
    mockAgentRegistryGet.mockImplementation(() => ({ projectPath: '/test', runtime: 'chat', orchestrator, nonce: 'test-nonce' }));
    bindingManager.bind('agent-1', { targetId: 'durable_1797930587375_ccc04b2e735a5f43', targetKind: 'agent', label: 'Reviewer', targetName: 'Reviewer', projectName: 'Clubhouse' });
    const list = async () => (await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'test-nonce'))
      .body.result.tools.map((tool: { name: string }) => tool.name) as string[];

    const all = await list();
    const wire = all.find((name) => name.endsWith('__send_message'))!;
    expect(`mcp_clubhouse_${wire}`.length).toBeGreaterThan(64);
    expect(all).toContain('call_wire_tool_probe');

    orchestrator = ANTIGRAVITY_PROVIDER_ID;
    expect(await list()).toEqual(all.filter((name) => name !== wire));
    expect(getScopedToolList('agent-1').map((tool) => tool.name)).toEqual(all);
    const call = await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: wire, arguments: {} } }, 'test-nonce');
    expect(call.body.result.content[0].text).toBe('sent');
  });

  it('handles tools/list with bindings', async () => {
    registerToolTemplate('agent', 'send_message', {
      description: 'Send a message',
      inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
    }, vi.fn());

    // Mark target as running so all tools appear in scoped list
    mockAgentRegistryGet.mockImplementation((id: string) =>
      id === 'agent-2' ? { runtime: 'pty', projectPath: '/test', orchestrator: 'claude-code' } : undefined,
    );

    bindingManager.bind('agent-1', {
      targetId: 'agent-2', targetKind: 'agent', label: 'Agent 2',
      targetName: 'scrappy-robin', projectName: 'myapp',
    });

    const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    }, 'test-nonce');

    expect(body.result.tools).toHaveLength(1);
    const expectedName = buildToolName(
      boundBinding({ agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent', label: 'Agent 2', targetName: 'scrappy-robin', projectName: 'myapp' }),
      'send_message',
    );
    expect(body.result.tools[0].name).toBe(expectedName);
  });

  it('handles tools/call', async () => {
    const handler = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'sent' }],
    });
    registerToolTemplate('agent', 'send_message', {
      description: 'Send a message',
      inputSchema: { type: 'object' },
    }, handler);

    bindingManager.bind('agent-1', {
      targetId: 'agent-2', targetKind: 'agent', label: 'Agent 2',
      targetName: 'scrappy-robin', projectName: 'myapp',
    });

    const toolName = buildToolName(
      boundBinding({ agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent', label: 'Agent 2', targetName: 'scrappy-robin', projectName: 'myapp' }),
      'send_message',
    );

    vi.mocked(appLog).mockClear();
    const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: toolName, arguments: { message: 'hi' } },
    }, 'test-nonce');

    expect(body.result.content[0].text).toBe('sent');
    expect(handler).toHaveBeenCalled();
    // The mcp.tool_call span covers calls; no per-call log lines (#2300).
    expect(vi.mocked(appLog).mock.calls.filter(([ns]) => ns === 'core:mcp')).toEqual([]);
  });

  it.each(['result', 'throw'])('scrubs planted prompt/task strings from RPC %s diagnostics (#1919)', async (failure) => {
    const marker = `MCP-${failure}-PRIVATE-TASK-1919`;
    const handler = vi.fn(async () => {
      if (failure === 'throw') throw new Error(`request failed: ${marker}`);
      return { isError: true, content: [{ type: 'text', text: `request failed: ${marker}` }] };
    });
    registerToolTemplate('agent', 'private_error', { description: 'Errors', inputSchema: { type: 'object' } }, handler);
    const binding = { agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent' as const, label: 'A2', targetName: 'robin', projectName: 'app' };
    bindingManager.bind('agent-1', binding);
    const toolName = buildToolName(boundBinding(binding), 'private_error');
    vi.mocked(appLog).mockClear();
    const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 23, method: 'tools/call', params: { name: toolName, arguments: { opaqueToolInput: marker } } }, 'test-nonce');
    const logs = vi.mocked(appLog).mock.calls;
    expect(JSON.stringify(logs)).not.toContain(marker);
    expect(JSON.stringify(logs)).toContain(`<redacted: ${marker.length} chars>`);
    expect(JSON.stringify(body)).toContain(marker);
    expect(JSON.stringify(logs)).toContain('request failed:');
  });

  it('logs a tool error result at warn without the args', async () => {
    registerToolTemplate('agent', 'err_tool', {
      description: 'Errors',
      inputSchema: { type: 'object' },
    }, vi.fn().mockResolvedValue({ isError: true, content: [{ type: 'text', text: 'target is gone' }] }));

    bindingManager.bind('agent-1', {
      targetId: 'agent-2', targetKind: 'agent', label: 'A2',
      targetName: 'robin', projectName: 'app',
    });

    const toolName = buildToolName(
      boundBinding({ agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent', label: 'A2', targetName: 'robin', projectName: 'app' }),
      'err_tool',
    );

    vi.mocked(appLog).mockClear();
    await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: { name: toolName, arguments: { message: 'secret prompt' } },
    }, 'test-nonce');

    const mcpLogs = vi.mocked(appLog).mock.calls.filter(([ns]) => ns === 'core:mcp');
    expect(mcpLogs).toEqual([['core:mcp', 'warn', 'Tool call returned error', {
      meta: { agentId: 'agent-1', toolName, errorDetail: 'target is gone' },
    }]]);
    expect(JSON.stringify(mcpLogs)).not.toContain('secret prompt');
  });

  it('rejects requests with invalid nonce', async () => {
    mockGetAgentNonce.mockReturnValue('correct-nonce');
    const { statusCode } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/list',
    }, 'wrong-nonce');

    expect(statusCode).toBe(403);
  });

  // What another Clubhouse instance's bridge does with a child's credentials (#2620).
  describe('credentials from another instance', () => {
    const toolsList = { jsonrpc: '2.0', id: 11, method: 'tools/list' };

    beforeEach(() => {
      mockGetAgentNonce.mockImplementation((id) => (id === 'real-agent' ? 'real-nonce' : undefined));
    });

    it('refuses an agent id it never issued, nonce or not', async () => {
      expect((await makeRequest(port, 'POST', '/mcp/test-app-agent', toolsList, 'test-app-nonce')).statusCode).toBe(403);
    });

    it('refuses its own agent id with another instance\'s nonce', async () => {
      expect((await makeRequest(port, 'POST', '/mcp/real-agent', toolsList, 'test-app-nonce')).statusCode).toBe(403);
    });

    it('accepts all three inherited real values: only the caller\'s isolation stops them', async () => {
      expect((await makeRequest(port, 'POST', '/mcp/real-agent', toolsList, 'real-nonce')).statusCode).toBe(200);
    });
  });

  it('rejects requests when agent has no registered nonce (nonce bypass fix)', async () => {
    mockGetAgentNonce.mockReturnValue(undefined); // Agent not in registry
    const { statusCode } = await makeRequest(port, 'POST', '/mcp/unknown-agent', {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/list',
    });
    // Without nonce header and without expected nonce — should still be 403
    expect(statusCode).toBe(403);
  });

  it('rejects requests with no nonce header even when agent has one', async () => {
    mockGetAgentNonce.mockReturnValue('valid-nonce');
    const { statusCode } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/list',
    }); // No nonce header
    expect(statusCode).toBe(403);
  });

  it('accepts requests when nonce matches exactly', async () => {
    mockGetAgentNonce.mockReturnValue('exact-nonce');
    const { statusCode, body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/list',
    }, 'exact-nonce');
    expect(statusCode).toBe(200);
    expect(body.result).toBeDefined();
  });

  it('returns 404 for unknown routes', async () => {
    const { statusCode } = await makeRequest(port, 'POST', '/unknown', {}, 'test-nonce');
    expect(statusCode).toBe(404);
  });

  it('returns error for unknown methods', async () => {
    const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 6,
      method: 'unknown/method',
    }, 'test-nonce');

    expect(body.error.code).toBe(-32601);
  });

  it('returns error for invalid JSON', async () => {
    const { statusCode, body } = await makeRequest(port, 'POST', '/mcp/agent-1', undefined, 'test-nonce', 'not json{');
    expect(statusCode).toBe(200);
    expect(body.error.code).toBe(-32700);
  });

  it('waitReady resolves when already started', async () => {
    const readyPort = await bridgeServer.waitReady();
    expect(readyPort).toBe(port);
  });

  it('stop resets port', () => {
    bridgeServer.stop();
    expect(bridgeServer.getPort()).toBe(0);
  });

  it('returns 405 for non-POST non-GET requests', async () => {
    const { statusCode } = await makeRequest(port, 'PUT', '/mcp/agent-1', {}, 'test-nonce');
    expect(statusCode).toBe(405);
  });

  it('returns 400 for DELETE without a session id', async () => {
    const { statusCode } = await makeRequest(port, 'DELETE', '/mcp/agent-1', {}, 'test-nonce');
    expect(statusCode).toBe(400);
  });

  it('handles notifications/initialized without error', async () => {
    const { statusCode } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }, 'test-nonce');
    // Streamable HTTP: a notification gets 202 Accepted, no body (#2240).
    expect(statusCode).toBe(202);
  });

  it('records when an agent finishes the handshake and how many tools it was given', async () => {
    expect(bridgeServer.getAgentConnection('agent-1')).toBeNull();
    const before = Date.now();
    await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', method: 'notifications/initialized' }, 'test-nonce');
    const conn = bridgeServer.getAgentConnection('agent-1');
    expect(conn?.connectedAt).toBeGreaterThanOrEqual(before);
    expect(conn?.toolCount).toBeNull();
    expect(mockBroadcast).toHaveBeenLastCalledWith(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, 'agent-1');
    mockBroadcast.mockClear();
    await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'test-nonce');
    expect(bridgeServer.getAgentConnection('agent-1')).toEqual({ connectedAt: conn?.connectedAt, toolCount: 0 });
    expect(mockBroadcast).toHaveBeenCalledWith(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, 'agent-1');
    mockBroadcast.mockClear();
    await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'test-nonce');
    expect(mockBroadcast).not.toHaveBeenCalled();
    expect(bridgeServer.getAgentConnection('agent-2')).toBeNull();
    bridgeServer.stop();
    expect(bridgeServer.getAgentConnection('agent-1')).toBeNull();
    expect(mockBroadcast).toHaveBeenCalledWith(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, 'agent-1');
  });

  it('announces a tools/list connection even without an initialized notification', async () => {
    await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'test-nonce');
    expect(bridgeServer.getAgentConnection('agent-1')).toEqual({ connectedAt: expect.any(Number), toolCount: 0 });
    expect(mockBroadcast).toHaveBeenCalledWith(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, 'agent-1');
  });
  it('binds current handshake evidence to the registered run nonce, including handshakes before awake', async () => {
    await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', method: 'notifications/initialized' }, 'test-nonce');
    const historical = bridgeServer.getAgentConnection('agent-1');
    expect(bridgeServer.getCurrentAgentConnection('agent-1')).toEqual(historical);
    mockGetAgentNonce.mockReturnValue('new-run-nonce'); emitAuthChange('agent-1');
    expect(bridgeServer.getAgentConnection('agent-1')).toEqual(historical);
    expect(bridgeServer.getCurrentAgentConnection('agent-1')).toBeNull();
    // No awake announcement is needed: an authenticated handshake itself proves this registered run.
    await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'new-run-nonce');
    expect(bridgeServer.getCurrentAgentConnection('agent-1')).toMatchObject({ toolCount: 0 });
    mockGetAgentNonce.mockReturnValue(undefined); emitAuthChange('agent-1');
    expect(bridgeServer.getCurrentAgentConnection('agent-1')).toBeNull();
  });
  it.each(['notifications/initialized', 'tools/list', 'initialize'].flatMap((method) => ['restart', 'untrack', 'session-removed'].map((change) => ({ method, change }))))('refuses admitted $method after $change while its HTTP body is delayed', async ({ method, change }) => {
    const headers: Record<string, string> = { 'X-Clubhouse-Nonce': 'test-nonce' };
    if (change === 'session-removed') {
      const init = await rawRequest(port, 'POST', '/mcp/agent-1', headers, { jsonrpc: '2.0', id: 1, method: 'initialize' });
      headers['Mcp-Session-Id'] = init.headers['mcp-session-id'] as string;
    }
    await makeRequest(port, 'POST', '/mcp/agent-1', { jsonrpc: '2.0', method: 'notifications/initialized' }, 'test-nonce');
    const previous = bridgeServer.getAgentConnection('agent-1');
    let currentNonce: string | undefined = 'test-nonce';
    let admitted = false;
    mockGetAgentNonce.mockImplementation(() => { admitted = true; return currentNonce; });
    const body = JSON.stringify({ jsonrpc: '2.0', ...(method === 'notifications/initialized' ? {} : { id: 2 }), method });
    let req!: http.ClientRequest;
    const response = new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
      req = http.request({ hostname: '127.0.0.1', port, path: '/mcp/agent-1', method: 'POST', headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
        const chunks: Buffer[] = []; res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      });
      req.on('error', reject); req.write(body.slice(0, 1));
    });
    await vi.waitFor(() => expect(admitted).toBe(true));
    if (change === 'session-removed') expect((await rawRequest(port, 'DELETE', '/mcp/agent-1', headers)).statusCode).toBe(200);
    else { currentNonce = change === 'restart' ? 'run-b' : undefined; emitAuthChange('agent-1'); }
    mockBroadcast.mockClear();
    req.end(body.slice(1));
    const result = await response;
    expect(result.status).toBe(403); expect(result.headers['mcp-session-id']).toBeUndefined();
    expect(bridgeServer.getAgentConnection('agent-1')).toEqual(change === 'untrack' ? null : previous);
    if (change !== 'session-removed') expect(bridgeServer.getCurrentAgentConnection('agent-1')).toBeNull();
    expect(mockBroadcast).not.toHaveBeenCalledWith(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, 'agent-1');
  });

  it('returns missing tool name error for tools/call without name', async () => {
    const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: {},
    }, 'test-nonce');
    expect(body.error.code).toBe(-32602);
    expect(body.error.message).toContain('Missing tool name');
  });

  it('handles tools/call with failing handler', async () => {
    registerToolTemplate('agent', 'fail_tool', {
      description: 'Fails',
      inputSchema: { type: 'object' },
    }, vi.fn().mockRejectedValue(new Error('handler exploded')));

    bindingManager.bind('agent-1', {
      targetId: 'agent-2', targetKind: 'agent', label: 'A2',
      targetName: 'robin', projectName: 'app',
    });

    const toolName = buildToolName(
      boundBinding({ agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent', label: 'A2', targetName: 'robin', projectName: 'app' }),
      'fail_tool',
    );

    const { body } = await makeRequest(port, 'POST', '/mcp/agent-1', {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: toolName, arguments: {} },
    }, 'test-nonce');

    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toContain('handler exploded');
  });

  describe('tool call telemetry and logging (#2308)', () => {
    const binding = { agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent' as const, label: 'A2', targetName: 'robin', projectName: 'app' };
    const secret = 'top secret message body';

    beforeEach(() => {
      mockRecordMcpToolCall.mockReset();
      vi.mocked(appLog).mockClear();
    });

    async function call(id: number, name: string) {
      return makeRequest(port, 'POST', '/mcp/agent-1', {
        jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { message: secret } },
      }, 'test-nonce');
    }

    it('records the calling agent and no refusal for a handled call', async () => {
      registerToolTemplate('agent', 'send_message', { description: 'Send', inputSchema: { type: 'object' } },
        vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'sent' }] }));
      bindingManager.bind('agent-1', binding);
      await call(40, buildToolName(boundBinding(binding), 'send_message'));
      expect(mockRecordMcpToolCall).toHaveBeenCalledWith(expect.any(String), expect.any(Number), 'ok', false, { agentId: 'agent-1', refusal: undefined });
    });

    it('records the refusal reason without sending it to the client', async () => {
      const { body } = await call(41, 'not-a-scoped-tool');
      expect(mockRecordMcpToolCall).toHaveBeenCalledWith('not-a-scoped-tool', expect.any(Number), 'tool_error', false, { agentId: 'agent-1', refusal: 'unparseable' });
      expect(body.result).toEqual({ content: [{ type: 'text', text: 'Unknown tool: not-a-scoped-tool' }], isError: true });
    });

    it('records the agent when the handler throws', async () => {
      registerToolTemplate('agent', 'fail_tool', { description: 'Fails', inputSchema: { type: 'object' } },
        vi.fn().mockRejectedValue(new Error('boom')));
      bindingManager.bind('agent-1', binding);
      await call(42, buildToolName(boundBinding(binding), 'fail_tool'));
      expect(mockRecordMcpToolCall).toHaveBeenCalledWith(expect.any(String), expect.any(Number), 'threw', false, { agentId: 'agent-1' });
    });

    it('never logs argument values, only their names', async () => {
      registerToolTemplate('agent', 'send_message', { description: 'Send', inputSchema: { type: 'object' } },
        vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'sent' }] }));
      bindingManager.bind('agent-1', binding);
      await call(43, buildToolName(boundBinding(binding), 'send_message'));
      await call(44, 'not-a-scoped-tool');
      const logged = JSON.stringify(vi.mocked(appLog).mock.calls);
      expect(logged).not.toContain(secret);
      expect(JSON.stringify(mockRecordMcpToolCall.mock.calls)).not.toContain(secret);
    });
  });

  it('returns 404 for /mcp/ with no agent ID', async () => {
    const { statusCode } = await makeRequest(port, 'POST', '/mcp/', {}, 'test-nonce');
    expect(statusCode).toBe(404);
  });

  it('waitReady rejects when server not started', async () => {
    bridgeServer.stop();
    await expect(bridgeServer.waitReady()).rejects.toThrow('not started');
  });

  describe('TOOL_ACTIVITY broadcast', () => {
    it('broadcasts activity for agent tool calls', async () => {
      const handler = vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
      });
      registerToolTemplate('agent', 'send_message', {
        description: 'Send',
        inputSchema: { type: 'object' },
      }, handler);

      bindingManager.bind('agent-1', {
        targetId: 'agent-2', targetKind: 'agent', label: 'A2',
        targetName: 'robin', projectName: 'app',
      });

      const toolName = buildToolName(
        boundBinding({ agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent', label: 'A2', targetName: 'robin', projectName: 'app' }),
        'send_message',
      );

      await makeRequest(port, 'POST', '/mcp/agent-1', {
        jsonrpc: '2.0', id: 30, method: 'tools/call',
        params: { name: toolName, arguments: {} },
      }, 'test-nonce');

      const activityCall = mockBroadcast.mock.calls.find(
        (c: unknown[]) => c[0] === IPC.MCP_BINDING.TOOL_ACTIVITY,
      );
      expect(activityCall).toBeDefined();
      expect(activityCall![1]).toMatchObject({
        sourceAgentId: 'agent-1',
        targetId: 'agent-2',
        direction: 'forward',
        toolSuffix: 'send_message',
      });
    });

    it('broadcasts activity for group-project tool calls', async () => {
      const handler = vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
      });
      registerToolTemplate('group-project', 'post_bulletin', {
        description: 'Post',
        inputSchema: { type: 'object' },
      }, handler);

      bindingManager.bind('agent-1', {
        targetId: 'gp-1', targetKind: 'group-project', label: 'My Group',
        targetName: 'mygroup',
      });

      const toolName = buildToolName(
        boundBinding({ agentId: 'agent-1', targetId: 'gp-1', targetKind: 'group-project', label: 'My Group', targetName: 'mygroup' }),
        'post_bulletin',
      );

      await makeRequest(port, 'POST', '/mcp/agent-1', {
        jsonrpc: '2.0', id: 31, method: 'tools/call',
        params: { name: toolName, arguments: {} },
      }, 'test-nonce');

      const activityCall = mockBroadcast.mock.calls.find(
        (c: unknown[]) => c[0] === IPC.MCP_BINDING.TOOL_ACTIVITY,
      );
      expect(activityCall).toBeDefined();
      expect(activityCall![1]).toMatchObject({
        sourceAgentId: 'agent-1',
        targetId: 'gp-1',
        direction: 'forward',
        toolSuffix: 'post_bulletin',
      });
    });

    it('broadcasts reverse direction for read_output tool calls', async () => {
      const handler = vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'data' }],
      });
      registerToolTemplate('agent', 'read_output', {
        description: 'Read output',
        inputSchema: { type: 'object' },
      }, handler);

      bindingManager.bind('agent-1', {
        targetId: 'agent-2', targetKind: 'agent', label: 'A2',
        targetName: 'robin', projectName: 'app',
      });

      const toolName = buildToolName(
        boundBinding({ agentId: 'agent-1', targetId: 'agent-2', targetKind: 'agent', label: 'A2', targetName: 'robin', projectName: 'app' }),
        'read_output',
      );

      await makeRequest(port, 'POST', '/mcp/agent-1', {
        jsonrpc: '2.0', id: 33, method: 'tools/call',
        params: { name: toolName, arguments: {} },
      }, 'test-nonce');

      const activityCall = mockBroadcast.mock.calls.find(
        (c: unknown[]) => c[0] === IPC.MCP_BINDING.TOOL_ACTIVITY,
      );
      expect(activityCall).toBeDefined();
      expect(activityCall![1]).toMatchObject({
        direction: 'reverse',
        toolSuffix: 'read_output',
      });
    });
  });

  describe('Streamable HTTP sessions (#2240)', () => {
    const NONCE = { 'X-Clubhouse-Nonce': 'test-nonce' };
    const SSE = { ...NONCE, Accept: 'text/event-stream' };
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} };

    async function initialize(agent = 'agent-1'): Promise<string> {
      const res = await rawRequest(port, 'POST', `/mcp/${agent}`, NONCE, init);
      expect(res.statusCode).toBe(200);
      const sid = res.headers['mcp-session-id'];
      expect(typeof sid).toBe('string');
      return sid as string;
    }

    it('issues a session id on initialize and accepts it on later requests', async () => {
      const sid = await initialize();
      const list = await rawRequest(port, 'POST', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      expect(list.statusCode).toBe(200);
      expect(JSON.parse(list.body).result.tools).toEqual([]);
      // Requests without one still work (the stdio bridge script never sends it).
      expect((await rawRequest(port, 'POST', '/mcp/agent-1', NONCE, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).statusCode).toBe(200);
    });

    it('rejects an unknown session id, or one issued to another agent, with 404', async () => {
      const sid = await initialize('agent-2');
      expect((await rawRequest(port, 'POST', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': 'nope' }, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).statusCode).toBe(404);
      expect((await rawRequest(port, 'POST', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).statusCode).toBe(404);
    });

    it('never lets a session id stand in for the nonce', async () => {
      const sid = await initialize();
      expect((await rawRequest(port, 'POST', '/mcp/agent-1', { 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).statusCode).toBe(403);
      expect((await rawRequest(port, 'GET', '/mcp/agent-1', { 'Mcp-Session-Id': sid, Accept: 'text/event-stream' })).statusCode).toBe(403);
      expect((await rawRequest(port, 'DELETE', '/mcp/agent-1', { 'X-Clubhouse-Nonce': 'wrong', 'Mcp-Session-Id': sid })).statusCode).toBe(403);
    });

    it('requires a session id for the GET stream', async () => {
      expect((await rawRequest(port, 'GET', '/mcp/agent-1', SSE)).statusCode).toBe(400);
      const sid = await initialize();
      expect((await rawRequest(port, 'GET', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid, Accept: 'application/json' })).statusCode).toBe(406);
    });

    it('sends tools/list_changed on the session GET stream after a binding change', async () => {
      const sid = await initialize();
      const stream = await openStream(port, '/mcp/agent-1', { ...SSE, 'Mcp-Session-Id': sid });
      expect(stream.statusCode).toBe(200);
      bindingManager.bind('agent-1', { targetId: 'agent-2', targetKind: 'agent', label: 'A2' });
      await vi.waitFor(() => expect(stream.chunks.join('')).toContain('notifications/tools/list_changed'), { timeout: 2000 });
      // Every data line is a JSON-RPC message (the ping is a comment).
      const dataLines = stream.chunks.join('').split('\n').filter((l) => l.startsWith('data: '));
      expect(dataLines.map((l) => JSON.parse(l.slice(6)).method)).toEqual(['notifications/tools/list_changed']);
      stream.close();
    });

    it('a wire target waking or sleeping sends tools/list_changed to the agents wired to it (#2564)', async () => {
      registerRealSendMessage();
      registerToolTemplate('agent', 'get_status', { description: 'Status', inputSchema: { type: 'object' } }, vi.fn());
      bindingManager.bind('agent-1', { targetId: 'agent-2', targetKind: 'agent', label: 'A2' });
      const awake = new Set<string>();
      mockAgentRegistryGet.mockImplementation((id: string) =>
        awake.has(id) ? { runtime: 'pty', projectPath: '/test', orchestrator: 'claude-code' } : undefined,
      );
      const sid = await initialize();
      const headers = { ...NONCE, 'Mcp-Session-Id': sid };
      const list = async () => JSON.parse((await rawRequest(port, 'POST', '/mcp/agent-1', headers, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).body).result.tools.map((t: { name: string }) => t.name.split('__').pop());
      // #3656 item 4: sleeping LOCAL wires keep send_message listed; it never auto-wakes.
      expect(await list()).toEqual(['send_message', 'get_status']);

      const send = buildToolName(bindingManager.getBindingsForAgent('agent-1')[0], 'send_message');
      const assertSleepingSend = async () => {
        const response = await rawRequest(port, 'POST', '/mcp/agent-1', headers, {
          jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: send, arguments: { message: 'hello' } },
        });
        const result = JSON.parse(response.body).result;
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('Agent agent-2 is sleeping.');
        expect(sleepingDelivery.wake).not.toHaveBeenCalled();
        expect(sleepingDelivery.dispatcherWake).not.toHaveBeenCalled();
        expect(sleepingDelivery.dispatcherDelivery).not.toHaveBeenCalled();
        expect(sleepingDelivery.write).not.toHaveBeenCalled();
        expect(awake.has('agent-2')).toBe(false);
      };
      await assertSleepingSend();

      const stream = await openStream(port, '/mcp/agent-1', { ...SSE, 'Mcp-Session-Id': sid });
      const unrelatedSid = await initialize('agent-3');
      const unrelated = await openStream(port, '/mcp/agent-3', { ...SSE, 'Mcp-Session-Id': unrelatedSid });
      const notifications = () => stream.chunks.join('').split('list_changed').length - 1;

      // Wakes: registered, then a new nonce. No binding changes.
      const version = bindingManager.getVersion();
      awake.add('agent-2');
      emitAuthChange('agent-2');
      await vi.waitFor(() => expect(notifications()).toBe(1), { timeout: 2000 });
      expect(await list()).toEqual(['send_message', 'get_status']);

      // Sleeps: untracked.
      awake.delete('agent-2');
      emitAuthChange('agent-2');
      await vi.waitFor(() => expect(notifications()).toBe(2), { timeout: 2000 });
      expect(await list()).toEqual(['send_message', 'get_status']);
      await assertSleepingSend();
      expect(bindingManager.getVersion()).toBe(version);
      expect(unrelated.chunks.join('')).not.toContain('list_changed');
      stream.close();
      unrelated.close();
      mockAgentRegistryGet.mockReset();
    });

    it('a client that lists once can call a tool of a target that was sleeping at session start (#2603)', async () => {
      registerBuiltinProviders();
      const handler = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'sent' }] });
      registerToolTemplate('agent', 'send_message', { description: 'Send', inputSchema: { type: 'object' } }, handler);
      registerToolTemplate('agent', 'get_status', { description: 'Status', inputSchema: { type: 'object' } }, vi.fn());
      bindingManager.bind('agent-1', { targetId: 'agent-2', targetKind: 'agent', label: 'A2' });
      const awake = new Set<string>();
      mockAgentRegistryGet.mockImplementation((id: string) =>
        id === 'agent-1' || awake.has(id) ? { runtime: 'chat', projectPath: '/test', orchestrator: 'codex-cli' } : undefined,
      );
      const sid = await initialize();
      const headers = { ...NONCE, 'Mcp-Session-Id': sid };
      // The one tools/list a Codex session makes, with the target asleep.
      const listed = JSON.parse((await rawRequest(port, 'POST', '/mcp/agent-1', headers, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).body).result.tools.map((t: { name: string }) => t.name);
      const send = listed.find((n: string) => n.endsWith('__send_message'));
      expect(send).toBeDefined();

      awake.add('agent-2');
      emitAuthChange('agent-2');
      for (const id of [3, 4]) {
        const res = await rawRequest(port, 'POST', '/mcp/agent-1', headers, { jsonrpc: '2.0', id, method: 'tools/call', params: { name: send, arguments: { message: 'hi' } } });
        expect(JSON.parse(res.body).result.content[0].text).toBe('sent');
      }
      expect(handler).toHaveBeenCalledTimes(2);
      mockAgentRegistryGet.mockReset();
    });

    it('toggling orchestration sends tools/list_changed and a stale call is refused (#2228)', async () => {
      const handler = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'started' }] });
      registerGlobalTool('test_start_helper', { description: 'Test', inputSchema: { type: 'object' } }, handler, { group: 'orchestration' });
      const sid = await initialize();
      const headers = { ...NONCE, 'Mcp-Session-Id': sid };
      const list = async () => JSON.parse((await rawRequest(port, 'POST', '/mcp/agent-1', headers, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).body).result.tools.map((t: { name: string }) => t.name);
      expect(await list()).not.toContain('test_start_helper');

      const stream = await openStream(port, '/mcp/agent-1', { ...SSE, 'Mcp-Session-Id': sid });
      setOrchestrationEnabled('agent-1', true);
      await vi.waitFor(() => expect(stream.chunks.join('')).toContain('notifications/tools/list_changed'), { timeout: 2000 });
      expect(await list()).toContain('test_start_helper');

      // Off again: the client still holds the old list and calls the tool.
      setOrchestrationEnabled('agent-1', false);
      const call = await rawRequest(port, 'POST', '/mcp/agent-1', headers, {
        jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'test_start_helper', arguments: {} },
      });
      const result = JSON.parse(call.body).result;
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('Orchestration is turned off for this agent.');
      expect(handler).not.toHaveBeenCalled();
      const dataLines = stream.chunks.join('').split('\n').filter((l) => l.startsWith('data: '));
      expect(dataLines).toHaveLength(2);
      stream.close();
    });

    it('DELETE ends the session and closes its stream', async () => {
      const sid = await initialize();
      const stream = await openStream(port, '/mcp/agent-1', { ...SSE, 'Mcp-Session-Id': sid });
      const del = await rawRequest(port, 'DELETE', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid });
      expect(del.statusCode).toBe(200);
      await stream.ended;
      // The session is gone: it is now unknown.
      expect((await rawRequest(port, 'POST', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).statusCode).toBe(404);
      expect((await rawRequest(port, 'DELETE', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid })).statusCode).toBe(404);
    });

    it('DELETE then an immediate binding change writes nothing after end', async () => {
      const proto = http.ServerResponse.prototype;
      const realWrite = proto.write;
      const realWriteHead = proto.writeHead;
      const writesAfterEnd: string[] = [];
      const writeSpy = vi.spyOn(proto, 'write').mockImplementation(function (this: http.ServerResponse, ...args: unknown[]) {
        if (this.writableEnded) writesAfterEnd.push(String(args[0]));
        return (realWrite as (...a: unknown[]) => boolean).apply(this, args);
      });
      // Change a binding in the same tick the DELETE is answered, i.e. right after endSession.
      const headSpy = vi.spyOn(proto, 'writeHead').mockImplementation(function (this: http.ServerResponse, ...args: unknown[]) {
        const result = (realWriteHead as (...a: unknown[]) => http.ServerResponse).apply(this, args);
        if (this.req?.method === 'DELETE' && args[0] === 200) {
          bindingManager.bind('agent-1', { targetId: 'agent-2', targetKind: 'agent', label: 'A2' });
        }
        return result;
      });
      try {
        const sid = await initialize();
        const stream = await openStream(port, '/mcp/agent-1', { ...SSE, 'Mcp-Session-Id': sid });
        expect((await rawRequest(port, 'DELETE', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid })).statusCode).toBe(200);
        await stream.ended;
        // Same for sessions ended by a nonce change: end, then a change in the same tick.
        const sid2 = await initialize();
        const stream2 = await openStream(port, '/mcp/agent-1', { ...SSE, 'Mcp-Session-Id': sid2 });
        emitAuthChange('agent-1');
        bindingManager.bind('agent-1', { targetId: 'agent-3', targetKind: 'agent', label: 'A3' });
        await stream2.ended;
        expect(writesAfterEnd).toEqual([]);
        expect(stream.chunks.join('') + stream2.chunks.join('')).not.toContain('list_changed');
      } finally {
        writeSpy.mockRestore();
        headSpy.mockRestore();
      }
    });

    it('ends an agent\'s sessions and streams when its nonce changes or it is untracked', async () => {
      const sid = await initialize();
      const stream = await openStream(port, '/mcp/agent-1', { ...SSE, 'Mcp-Session-Id': sid });
      await initialize('agent-2');
      expect(bridgeServer._sessionCountForTesting('agent-1')).toBe(1);
      emitAuthChange('agent-1');
      await stream.ended;
      expect(bridgeServer._sessionCountForTesting('agent-1')).toBe(0);
      expect(bridgeServer._sessionCountForTesting('agent-2')).toBe(1);
      expect((await rawRequest(port, 'POST', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).statusCode).toBe(404);
    });

    it('a request naming another agent\'s session gets 404 and leaves that session alone', async () => {
      mockGetAgentNonce.mockImplementation((id) => (id === 'agent-2' ? 'nonce-2' : 'test-nonce'));
      const res = await rawRequest(port, 'POST', '/mcp/agent-2', { 'X-Clubhouse-Nonce': 'nonce-2' }, init);
      const sid = res.headers['mcp-session-id'] as string;
      expect(bridgeServer._sessionCountForTesting('agent-2')).toBe(1);
      const cross = await rawRequest(port, 'POST', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      expect(cross.statusCode).toBe(404);
      expect(bridgeServer._sessionCountForTesting('agent-2')).toBe(1);
      // Still usable by its own agent.
      expect((await rawRequest(port, 'POST', '/mcp/agent-2', { 'X-Clubhouse-Nonce': 'nonce-2', 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 3, method: 'tools/list' })).statusCode).toBe(200);
    });

    it('treats a session issued under an earlier nonce as unknown', async () => {
      const sid = await initialize();
      mockGetAgentNonce.mockReturnValue('new-nonce');
      const res = await rawRequest(port, 'POST', '/mcp/agent-1', { 'X-Clubhouse-Nonce': 'new-nonce', 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      expect(res.statusCode).toBe(404);
      expect(bridgeServer._sessionCountForTesting('agent-1')).toBe(0);
    });

    it(`keeps at most ${bridgeServer.MAX_SESSIONS_PER_AGENT} sessions per agent, evicting the oldest with its stream`, async () => {
      const first = await initialize();
      const firstStream = await openStream(port, '/mcp/agent-1', { ...SSE, 'Mcp-Session-Id': first });
      const ids = [first];
      for (let i = 0; i < bridgeServer.MAX_SESSIONS_PER_AGENT; i++) ids.push(await initialize());
      expect(bridgeServer._sessionCountForTesting('agent-1')).toBe(bridgeServer.MAX_SESSIONS_PER_AGENT);
      await firstStream.ended;
      const list = (sid: string) => rawRequest(port, 'POST', '/mcp/agent-1', { ...NONCE, 'Mcp-Session-Id': sid }, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      expect((await list(ids[0])).statusCode).toBe(404);
      expect((await list(ids[1])).statusCode).toBe(200);
      expect((await list(ids.at(-1)!)).statusCode).toBe(200);
    });

    it('answers a batch (array) body with a JSON-RPC error, not 202', async () => {
      const res = await rawRequest(port, 'POST', '/mcp/agent-1', NONCE, [{ jsonrpc: '2.0', method: 'notifications/initialized' }]);
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body)).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    });

    it('keeps /events working for the stdio bridge, with its ping event', async () => {
      const stream = await openStream(port, '/mcp/agent-1/events', NONCE);
      expect(stream.statusCode).toBe(200);
      await vi.waitFor(() => expect(stream.chunks.join('')).toContain('event: ping'));
      stream.close();
    });

    it('rejects a nonce of a different length or content', async () => {
      for (const nonce of ['test-nonc', 'test-nonce-x', 'TEST-NONCE']) {
        expect((await rawRequest(port, 'POST', '/mcp/agent-1', { 'X-Clubhouse-Nonce': nonce }, init)).statusCode).toBe(403);
      }
    });
  });

  describe('SSE events', () => {
    it('sends tools/list_changed notification on binding change', async () => {
      // Register a tool so tools/list has something to return
      registerToolTemplate('agent', 'test', {
        description: 'Test',
        inputSchema: { type: 'object' },
      }, vi.fn());

      // Connect SSE, then change a binding once the stream is open. One deadline covers both.
      const events: string[] = [];
      let req!: http.ClientRequest;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          deadline = setTimeout(() => reject(new Error('SSE timeout')), 2000);
          req = http.request({
            hostname: '127.0.0.1',
            port,
            path: '/mcp/agent-1/events',
            method: 'GET',
            headers: { 'X-Clubhouse-Nonce': 'test-nonce' },
          }, (res) => {
            if (res.statusCode !== 200) {
              reject(new Error(`SSE status ${res.statusCode}`));
              return;
            }
            res.on('data', (chunk) => {
              const data = chunk.toString();
              events.push(data);
              if (data.includes('list_changed')) resolve();
            });
            // The server registers the stream before its response can arrive.
            bindingManager.bind('agent-1', { targetId: 'agent-2', targetKind: 'agent', label: 'A2' });
          });
          req.on('error', reject);
          req.end();
        });
      } finally {
        clearTimeout(deadline);
        req.destroy();
      }

      const hasNotification = events.some(e => e.includes('list_changed'));
      expect(hasNotification).toBe(true);
    });
  });
});

describe('BridgeServer restart after a failed start', () => {
  afterEach(() => {
    createServerOverride.next = null;
    bridgeServer.stop();
  });

  it('a binding change after a failed start and a good one sends one tools/list_changed', async () => {
    bindingManager._resetForTesting();
    resetTools();
    _resetOrchestrationGateForTesting();
    mockGetAgentNonce.mockReturnValue('test-nonce');
    registerToolTemplate('agent', 'test', { description: 'Test', inputSchema: { type: 'object' } }, vi.fn());
    // The first start fails as a port in use would, leaving its subscriptions behind.
    const { EventEmitter } = await import('events');
    const dead = Object.assign(new EventEmitter(), {
      listen: () => { setImmediate(() => dead.emit('error', new Error('EADDRINUSE'))); },
      address: () => null,
      close: vi.fn(),
    });
    createServerOverride.next = dead;
    await expect(bridgeServer.start()).rejects.toThrow('EADDRINUSE');
    const port = await bridgeServer.start();

    const stream = await openStream(port, '/mcp/agent-1/events', { 'X-Clubhouse-Nonce': 'test-nonce' });
    expect(stream.statusCode).toBe(200);
    bindingManager.bind('agent-1', { targetId: 'agent-2', targetKind: 'agent', label: 'A2' });
    await vi.waitFor(() => expect(stream.chunks.join('')).toContain('list_changed'));
    await new Promise((r) => setTimeout(r, 100));
    expect(stream.chunks.join('').match(/list_changed/g)).toHaveLength(1);
    stream.close();
  });
});

describe('BridgeServer readiness when a start is replaced', () => {
  /** A server whose listen completes only when the test says so, or never. */
  async function pendingServer(port: number) {
    const { EventEmitter } = await import('events');
    let onListening: (() => void) | undefined;
    const fake = Object.assign(new EventEmitter(), {
      listen: (_port: number, _host: string, cb: () => void) => { onListening = cb; },
      address: () => ({ port, address: '127.0.0.1', family: 'IPv4' }),
      close: vi.fn(),
    });
    return { fake, listened: () => onListening?.() };
  }
  const flushMacrotasks = () => new Promise<void>((resolve) => { setImmediate(resolve); });
  /** Whether `promise` has settled by the next turn. */
  async function hasSettled(promise: Promise<unknown>): Promise<boolean> {
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    await flushMacrotasks();
    return settled;
  }
  let unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };

  beforeEach(() => {
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(async () => {
    createServerOverride.next = null;
    // Settles any start still pending, so its rejection is watched for too.
    bridgeServer.stop();
    await flushMacrotasks();
    await flushMacrotasks();
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
  });

  it('a stop settles a start still waiting on its listen, a late listen publishes nothing, and a retry gets its own readiness', async () => {
    const first = await pendingServer(40001);
    createServerOverride.next = first.fake;
    const firstStart = bridgeServer.start();
    const firstWaiter = bridgeServer.waitReady();
    bridgeServer.stop();
    await expect(firstStart).rejects.toThrow('MCP bridge server stopped');
    await expect(firstWaiter).rejects.toThrow('MCP bridge server stopped');
    await expect(bridgeServer.waitReady()).rejects.toThrow('not started');

    const second = await pendingServer(40002);
    createServerOverride.next = second.fake;
    const secondStart = bridgeServer.start();
    const closesBefore = first.fake.close.mock.calls.length;
    // The stopped start's listen completes late: it closes its own server and publishes nothing.
    first.listened();
    expect(first.fake.close.mock.calls.length).toBe(closesBefore + 1);
    expect(bridgeServer.getPort()).toBe(0);
    expect(await hasSettled(secondStart)).toBe(false);

    second.listened();
    await expect(secondStart).resolves.toBe(40002);
    expect(bridgeServer.getPort()).toBe(40002);
    await expect(bridgeServer.waitReady()).resolves.toBe(40002);
    expect(second.fake.close).not.toHaveBeenCalled();
  });

  it('a retry over a start still pending rejects the replaced one, whose late error or listen never settles the newer', async () => {
    const first = await pendingServer(40011);
    createServerOverride.next = first.fake;
    const firstStart = bridgeServer.start();
    const second = await pendingServer(40012);
    createServerOverride.next = second.fake;
    const secondStart = bridgeServer.start();
    await expect(firstStart).rejects.toThrow('MCP bridge server start replaced by a newer start');

    first.fake.emit('error', new Error('synthetic late EADDRINUSE'));
    first.listened();
    expect(bridgeServer.getPort()).toBe(0);
    expect(first.fake.close).toHaveBeenCalledTimes(1);
    expect(await hasSettled(secondStart)).toBe(false);
    expect(await hasSettled(bridgeServer.waitReady())).toBe(false);

    second.listened();
    await expect(secondStart).resolves.toBe(40012);
    await expect(bridgeServer.waitReady()).resolves.toBe(40012);
  });

  it('a replaced start with nobody waiting on it leaves no unhandled rejection, and a pending one stays pending until replaced', async () => {
    const first = await pendingServer(40021);
    createServerOverride.next = first.fake;
    // Nobody holds this start's readiness.
    void bridgeServer.start();
    const second = await pendingServer(40022);
    createServerOverride.next = second.fake;
    void bridgeServer.start();
    bridgeServer.stop();
    // A start with no listen or error outcome and no stop or retry stays pending: nothing times it out.
    const third = await pendingServer(40023);
    createServerOverride.next = third.fake;
    const thirdStart = bridgeServer.start();
    expect(await hasSettled(thirdStart)).toBe(false);
    expect(await hasSettled(bridgeServer.waitReady())).toBe(false);
    // afterEach stops it, and checks that no rejection went unhandled.
  });

  it('a start that fails rejects its waiters with its own error, as before', async () => {
    const first = await pendingServer(40031);
    createServerOverride.next = first.fake;
    const firstStart = bridgeServer.start();
    const waiter = bridgeServer.waitReady();
    first.fake.emit('error', new Error('synthetic EADDRINUSE'));
    await expect(firstStart).rejects.toThrow('synthetic EADDRINUSE');
    await expect(waiter).rejects.toThrow('synthetic EADDRINUSE');
  });

  it('awaits beforeStart before listening while exposing waitReady synchronously', async () => {
    const srv = await pendingServer(40041);
    const listenSpy = vi.spyOn(srv.fake, 'listen');
    createServerOverride.next = srv.fake;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const startPromise = bridgeServer.start(() => gate);
    const waiter = bridgeServer.waitReady();
    expect(await hasSettled(waiter)).toBe(false);
    expect(listenSpy).not.toHaveBeenCalled();

    release();
    await vi.waitFor(() => expect(listenSpy).toHaveBeenCalledTimes(1));
    srv.listened();
    await expect(startPromise).resolves.toBe(40041);
    await expect(waiter).resolves.toBe(40041);
  });

  it('aborts cleanly if stop() is called while beforeStart is pending', async () => {
    const srv = await pendingServer(40042);
    const listenSpy = vi.spyOn(srv.fake, 'listen');
    createServerOverride.next = srv.fake;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const startPromise = bridgeServer.start(() => gate);
    bridgeServer.stop();
    release();
    await expect(startPromise).rejects.toThrow(/stopped before listening/);
    expect(listenSpy).not.toHaveBeenCalled();
  });

  it('clears readyPromise when beforeStart rejects and allows a clean retry', async () => {
    const firstStart = bridgeServer.start(async () => { throw new Error('chunk load failed'); });
    const waiter = bridgeServer.waitReady();
    await expect(firstStart).rejects.toThrow('chunk load failed');
    await expect(waiter).rejects.toThrow('chunk load failed');

    const srv = await pendingServer(40043);
    const listenSpy = vi.spyOn(srv.fake, 'listen');
    createServerOverride.next = srv.fake;
    const retry = bridgeServer.start(async () => {});
    await vi.waitFor(() => expect(listenSpy).toHaveBeenCalledTimes(1));
    srv.listened();
    await expect(retry).resolves.toBe(40043);
  });
});
