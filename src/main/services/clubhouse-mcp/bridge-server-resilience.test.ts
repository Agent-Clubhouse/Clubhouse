import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as http from 'http';
import { EventEmitter } from 'events';

const transport = vi.hoisted(() => ({
  handler: null as ((req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) | null,
  completions: [] as Promise<void>[],
  onBody: null as (() => void) | null,
  errors: [] as Error[],
}));
vi.mock('http', async (original) => {
  const actual = await original<typeof import('http')>();
  return {
    ...actual,
    createServer: (handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) => {
      transport.handler = handler;
      return actual.createServer((req, res) => {
        req.once('data', () => transport.onBody?.());
        res.on('error', (error) => transport.errors.push(error));
        transport.completions.push(handler(req, res));
      });
    },
  };
});
vi.mock('./mcp-call-gate', async (original) => ({
  ...await original<typeof import('./mcp-call-gate')>(), mcpCallAccess: () => 'open',
}));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({
  broadcastToAllWindows: vi.fn(), onWindowBroadcast: () => () => {},
}));
vi.mock('../../telemetry/feature-events', () => ({ recordToolsList: vi.fn() }));
vi.mock('./connection-events', () => ({ emitAgentMcpConnected: vi.fn() }));

import * as bridge from './bridge-server';
import * as tools from './tool-registry';
import { agentRegistry } from '../agent-registry';
import { appLog } from '../log-service';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { IPC } from '../../../shared/ipc-channels';

const agentId = 'bridge-resilience';
const nonce = 'resilience-original';
let port: number;
const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => { unhandled.push(error); };

function register(value = nonce): void {
  agentRegistry.register(agentId, {
    projectPath: '/synthetic', orchestrator: 'claude-code', runtime: 'chat', nonce: value,
  });
}

async function promptly<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Request handler did not settle')), 1000);
      }),
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

function post(body: unknown, value = nonce): Promise<{ status: number; body: string }> {
  return promptly(new Promise<{ status: number; body: string }>((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path: `/mcp/${agentId}`, method: 'POST',
      headers: { 'X-Clubhouse-Nonce': value, 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => { text += chunk.toString(); });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on('error', reject);
    req.end(data);
  }));
}

beforeEach(async () => {
  unhandled.length = 0;
  transport.completions = [];
  transport.errors = [];
  transport.onBody = null;
  process.on('unhandledRejection', onUnhandled);
  register();
  port = await bridge.start();
});

afterEach(async () => {
  bridge.stop();
  agentRegistry.untrack(agentId);
  await new Promise<void>((resolve) => setImmediate(resolve));
  process.removeListener('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
  expect(transport.errors).toEqual([]);
  await promptly(Promise.all(transport.completions));
});

describe('MCP bridge request resilience', () => {
  it.each([17, 0, 'list-request'])('ends tools/list failures with the matching JSON-RPC id %s', async (id) => {
    vi.spyOn(tools, 'getScopedToolList').mockImplementation(() => { throw new Error('secret body value'); });
    const response = await post({ jsonrpc: '2.0', id, method: 'tools/list' });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' },
    });
    expect(appLog).toHaveBeenCalledWith('core:mcp', 'error', 'Unexpected MCP request failure', {
      meta: { agentId, method: 'POST', route: '/mcp/:agentId/:action' },
    });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('secret body value');
  });

  it('ends an unexpected no-id notification failure with a plain 500', async () => {
    vi.mocked(broadcastToAllWindows).mockImplementationOnce(() => { throw new Error('notification failed'); });
    const response = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(response).toEqual({ status: 500, body: 'Internal error' });
  });

  it('finishes the HTTP handler when a client disconnects mid-body', async () => {
    let bodyStarted: () => void;
    const started = new Promise<void>((resolve) => { bodyStarted = resolve; });
    transport.onBody = () => bodyStarted();
    const req = http.request({
      hostname: '127.0.0.1', port, path: `/mcp/${agentId}`, method: 'POST',
      headers: { 'X-Clubhouse-Nonce': nonce, 'Content-Length': 1000 },
    });
    req.on('error', (error) => {
      // A reset is expected when deliberately abandoning an incomplete request.
      expect((error as NodeJS.ErrnoException).code).toBe('ECONNRESET');
    });
    try {
      req.write('{"jsonrpc":');
      await promptly(started);
      req.destroy();
      await promptly(transport.completions[0]);
      expect(transport.completions).toHaveLength(1);
    } finally {
      req.destroy();
    }
  });

  it.each(['error', 'close', 'aborted'])('settles an incomplete body on %s without writing a response', async (event) => {
    const req = Object.assign(new EventEmitter(), {
      url: `/mcp/${agentId}`, method: 'POST', headers: { 'x-clubhouse-nonce': nonce }, destroyed: false,
    }) as unknown as http.IncomingMessage;
    const res = { writeHead: vi.fn(), end: vi.fn() } as unknown as http.ServerResponse;
    const completion = transport.handler!(req, res);
    req.emit('data', Buffer.from('{'));
    req.emit(event, ...(event === 'error' ? [new Error('body interrupted')] : []));
    await promptly(completion);
    // A later destroy error is absorbed even after settlement.
    req.emit('error', new Error('late error'));
    req.emit('end');
    expect(res.writeHead).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  it('ends a response safely if an SSE write throws after sending headers', async () => {
    const req = Object.assign(new EventEmitter(), {
      url: `/mcp/${agentId}/events`, method: 'GET', headers: { 'x-clubhouse-nonce': nonce },
    }) as unknown as http.IncomingMessage;
    const res = {
      headersSent: false, writableEnded: false,
      writeHead: vi.fn(() => { res.headersSent = true; }),
      write: vi.fn(() => { throw new Error('stream failed'); }), end: vi.fn(),
    };
    await promptly(transport.handler!(req, res as unknown as http.ServerResponse));
    expect(res.writeHead).toHaveBeenCalledTimes(1);
    expect(res.end).toHaveBeenCalledOnce();
  });

  it('forgets connections and tool lists on untrack and accepts a fresh run', async () => {
    const forget = vi.spyOn(tools, 'forgetAgentToolList');
    await post({ jsonrpc: '2.0', id: 0, method: 'initialize' });
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(bridge._sessionCountForTesting(agentId)).toBe(1);
    const cached = tools.getScopedToolList(agentId);
    expect(tools.getScopedToolList(agentId)).toBe(cached);
    expect(bridge.getAgentConnection(agentId)).not.toBeNull();
    vi.mocked(broadcastToAllWindows).mockClear();
    agentRegistry.untrack(agentId);
    expect(bridge.getAgentConnection(agentId)).toBeNull();
    expect(bridge._sessionCountForTesting(agentId)).toBe(0);
    expect(forget).toHaveBeenCalledWith(agentId);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, agentId);
    register('resilience-restarted');
    expect(tools.getScopedToolList(agentId)).not.toBe(cached);
    const initialized = await post({ jsonrpc: '2.0', id: 2, method: 'initialize' }, 'resilience-restarted');
    expect(JSON.parse(initialized.body).result.protocolVersion).toBe('2024-11-05');
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'resilience-restarted')).status).toBe(202);
    expect(bridge.getCurrentAgentConnection(agentId)).not.toBeNull();
  });

  it('forgets only the selected agent tool list without other invalidation', () => {
    const cached = tools.getScopedToolList(agentId);
    const other = tools.getScopedToolList('other-resilience-agent');
    tools.forgetAgentToolList(agentId);
    expect(tools.getScopedToolList(agentId)).not.toBe(cached);
    expect(tools.getScopedToolList('other-resilience-agent')).toBe(other);
    tools.forgetAgentToolList('other-resilience-agent');
  });

  it('keeps connection history on nonce rotation and avoids broadcasts for never-connected agents', async () => {
    agentRegistry.setNonce(agentId, 'rotated-before-connection');
    expect(broadcastToAllWindows).not.toHaveBeenCalledWith(IPC.MCP_BINDING.AGENT_CONNECTION_CHANGED, agentId);
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'rotated-before-connection');
    const previous = bridge.getAgentConnection(agentId);
    agentRegistry.setNonce(agentId, 'rotated-after-connection');
    expect(bridge.getAgentConnection(agentId)).toBe(previous);
    expect(bridge.getCurrentAgentConnection(agentId)).toBeNull();
  });
});
