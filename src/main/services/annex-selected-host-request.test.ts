import { describe, expect, it, vi } from 'vitest';
import { marketplaceErrorCode, selectedHostErrorCode, selectedHostRequest, type SelectedHostPolicy } from './annex-selected-host-request';

const policy = (overrides: Partial<SelectedHostPolicy> = {}): SelectedHostPolicy => ({
  timeoutMs: 30000, maxResponseBytes: 256 * 1024, okStatuses: [200],
  notFoundCode: 'helper_settings_not_supported_or_outcome_unknown', refusedCode: 'helper_settings_request_refused',
  errorCode: selectedHostErrorCode(/^[a-z_]{1,100}$/), ...overrides,
});
const peer = (status: number, body: string | Buffer) => vi.fn(async () => ({ status, body: Buffer.isBuffer(body) ? body : Buffer.from(body) }));
const run = (status: number, body: string | Buffer, p = policy()) => selectedHostRequest(peer(status, body), 'host', '/route', undefined, false, p);

describe('selected-host operation compatibility policies', () => {
  it('constructs bounded GET and optional JSON POST requests without changing identity', async () => {
    const request = peer(200, '{}');
    await selectedHostRequest(request, 'HOST', '/encoded%20route', undefined, false, policy());
    expect(request).toHaveBeenLastCalledWith('HOST', { method: 'GET', path: '/encoded%20route', timeoutMs: 30000, maxResponseBytes: 256 * 1024 });
    await selectedHostRequest(request, 'HOST', '/route', { operation: 'original' }, true, policy());
    expect(request).toHaveBeenLastCalledWith('HOST', { method: 'POST', path: '/route', timeoutMs: 30000, maxResponseBytes: 256 * 1024, body: '{"operation":"original"}', headers: { 'content-type': 'application/json' } });
    await selectedHostRequest(request, 'HOST', '/route', null, true, policy());
    expect(request.mock.calls.length).toBe(3);
  });
  it.each(['actions', 'helper_settings', 'agent_helper_template', 'host_operation', 'terminal_drop', 'marketplace'])('preserves old/new peer status behavior for %s', async prefix => {
    const p = policy({ notFoundCode: `${prefix}_not_supported_or_outcome_unknown`, refusedCode: `${prefix}_request_refused`,
      okStatuses: ['marketplace', 'agent_helper_template', 'host_operation'].includes(prefix) ? [200, 202] : [200],
      errorCode: prefix === 'marketplace' ? marketplaceErrorCode : selectedHostErrorCode(new RegExp(`^${prefix}_[a-z_]{1,80}$`)) });
    await expect(run(404, 'old peer', p)).rejects.toThrow(p.notFoundCode);
    await expect(run(503, 'private /host/path', p)).rejects.toThrow(p.refusedCode);
    await expect(run(409, JSON.stringify({ error: `${prefix}_busy` }), p)).rejects.toThrow(`${prefix}_busy`);
    await expect(run(200, '{"operation":"same","outcome":"done"}', p)).resolves.toEqual({ operation: 'same', outcome: 'done' });
    if (p.okStatuses.includes(202)) await expect(run(202, '{"operation":"same"}', p)).resolves.toEqual({ operation: 'same' });
    else await expect(run(202, '{}', p)).rejects.toThrow(p.refusedCode);
  });
  it('retains allowlist, prefix, and marketplace raw error semantics', async () => {
    for (const error of ['private /path', 'UPPER', 'x'.repeat(101), 12, null]) {
      await expect(run(400, JSON.stringify({ error }))).rejects.toThrow('helper_settings_request_refused');
    }
    const filter = selectedHostErrorCode(/^agent_helper_template_[a-z_]{1,80}$/);
    expect(filter({ error: 'other_busy' }, 'fallback')).toBe('fallback');
    expect(filter({ error: `agent_helper_template_${'a'.repeat(80)}` }, 'fallback')).toContain('agent_helper_template_');
    expect(marketplaceErrorCode({ error: 'historical raw value' }, 'fallback')).toBe('historical raw value');
    expect(marketplaceErrorCode({ error: null }, 'fallback')).toBe('fallback');
    await expect(run(400, 'null')).rejects.toThrow('helper_settings_request_refused');
  });
  it('preserves lenient versus fatal UTF-8 and invalid JSON failures', async () => {
    const malformed = Buffer.from([34, 255, 34]);
    await expect(run(200, malformed)).resolves.toBe('\ufffd');
    await expect(run(200, '{')).rejects.toBeInstanceOf(SyntaxError);
    const strict = policy({ fatalUtf8: true, invalidResponseCode: 'host_invalid_response' });
    await expect(run(200, malformed, strict)).rejects.toThrow('host_invalid_response');
    await expect(run(200, '{', strict)).rejects.toThrow('host_invalid_response');
    const errorBody = Buffer.concat([Buffer.from('{"error":"'), Buffer.from([255]), Buffer.from('"}')]);
    await expect(run(500, errorBody, policy({ fatalErrorUtf8: true }))).rejects.toThrow('helper_settings_request_refused');
  });
  it('forwards signals and invokes fences before construction and after await, before parsing', async () => {
    const order: string[] = [], controller = new AbortController();
    const request = vi.fn(async () => { order.push('request'); return { status: 200, body: Buffer.from('{}') }; });
    const fences = { signal: controller.signal, beforeRequest: () => { order.push('before'); }, afterRequest: () => { order.push('after'); } };
    await selectedHostRequest(request, 'host', '/route', undefined, false, policy(), fences);
    expect(order).toEqual(['before', 'request', 'after']);
    expect(request).toHaveBeenCalledWith('host', expect.objectContaining({ signal: controller.signal }));
    const retired = new Error('retired');
    request.mockClear();
    await expect(selectedHostRequest(request, 'host', '/route', undefined, false, policy(), { ...fences, beforeRequest: () => { throw retired; } })).rejects.toBe(retired);
    expect(request).not.toHaveBeenCalled();
    await expect(selectedHostRequest(peer(200, '{'), 'host', '/route', undefined, false, policy(), { ...fences, afterRequest: () => { throw retired; } })).rejects.toBe(retired);
    const failed = vi.fn(async () => { throw retired; });
    const afterRequest = vi.fn();
    await expect(selectedHostRequest(failed, 'host', '/route', undefined, false, policy(), { afterRequest })).rejects.toBe(retired);
    expect(afterRequest).not.toHaveBeenCalled();
  });
});
