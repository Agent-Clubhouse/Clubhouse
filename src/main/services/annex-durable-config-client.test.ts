import { describe, expect, it, vi } from 'vitest';
import {
  readRemoteDurableConfig,
  updateRemoteDurableConfig,
  type DurableConfigTransport,
} from './annex-durable-config-client';

const reply = (status: number, body: unknown): DurableConfigTransport =>
  vi.fn(async () => ({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }));

describe('remote durable config controller client (#4667)', () => {
  it('reads full durable config from the fixed host route and passes forLaunch when requested', async () => {
    const config = { id: 'a1', name: 'Builder', color: 'indigo', createdAt: '2026-12-01', effort: 'high' };
    const transport = reply(200, { version: 1, projectId: 'p1', agentId: 'a1', config });

    expect(await readRemoteDurableConfig(transport, 'sat-fp', 'p1', 'a1')).toEqual(config);
    expect(transport).toHaveBeenCalledWith('sat-fp', expect.objectContaining({
      method: 'GET',
      path: '/api/v1/projects/p1/agents/a1/durable-config',
    }));

    await readRemoteDurableConfig(transport, 'sat-fp', 'p1', 'a1', true);
    expect(vi.mocked(transport).mock.calls[1][1].path).toBe('/api/v1/projects/p1/agents/a1/durable-config?forLaunch=1');
  });

  it('returns null on 404 for a missing remote agent', async () => {
    expect(await readRemoteDurableConfig(reply(404, { error: 'agent_not_found' }), 'sat-fp', 'p1', 'a1')).toBeNull();
  });

  it('sends partial updates via PATCH to the fixed host route', async () => {
    const updated = { id: 'a1', name: 'Builder', color: 'indigo', createdAt: '2026-12-01', buildCommand: 'npm run build' };
    const transport = reply(200, { version: 1, projectId: 'p1', agentId: 'a1', config: updated });

    await updateRemoteDurableConfig(transport, 'sat-fp', 'p1', 'a1', { buildCommand: 'npm run build' });
    expect(transport).toHaveBeenCalledWith('sat-fp', expect.objectContaining({
      method: 'PATCH',
      path: '/api/v1/projects/p1/agents/a1/durable-config',
      body: JSON.stringify({ buildCommand: 'npm run build' }),
      headers: { 'content-type': 'application/json' },
    }));
  });

  it('refuses malformed ids before calling transport', async () => {
    const transport = reply(200, {});
    await expect(readRemoteDurableConfig(transport, 'sat-fp', '../p1', 'a1')).rejects.toThrow('Invalid remote agent');
    await expect(readRemoteDurableConfig(transport, 'sat-fp', 'p1', 'a1/../../x')).rejects.toThrow('Invalid remote agent');
    await expect(readRemoteDurableConfig(transport, '', 'p1', 'a1')).rejects.toThrow('Invalid remote agent');
    await expect(updateRemoteDurableConfig(transport, 'sat-fp', 'p1', 'bad\\id', { effort: 'low' })).rejects.toThrow('Invalid remote agent');
    expect(transport).not.toHaveBeenCalled();
  });

  it('refuses non-200 or malformed host responses without echoing host response bytes', async () => {
    await expect(readRemoteDurableConfig(reply(403, { error: 'SECRET_HOST_DETAIL' }), 'sat-fp', 'p1', 'a1')).rejects.toThrow('HTTP 403');
    await expect(readRemoteDurableConfig(reply(403, { error: 'SECRET_HOST_DETAIL' }), 'sat-fp', 'p1', 'a1')).rejects.not.toThrow('SECRET_HOST_DETAIL');
    await expect(readRemoteDurableConfig(reply(200, 'not-json'), 'sat-fp', 'p1', 'a1')).rejects.toThrow('Invalid durable configuration');
    await expect(readRemoteDurableConfig(reply(200, { version: 1, projectId: 'other', agentId: 'a1', config: { id: 'a1' } }), 'sat-fp', 'p1', 'a1')).rejects.toThrow('Invalid durable configuration');
    await expect(updateRemoteDurableConfig(reply(400, { error: 'SECRET_BODY' }), 'sat-fp', 'p1', 'a1', { effort: 'low' })).rejects.not.toThrow('SECRET_BODY');
  });
});
