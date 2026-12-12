import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ log: vi.fn(), attrs: vi.fn() }));
vi.mock('../agent-config', () => ({ getDurableConfig: async () => ({ name: 'Dispatcher' }) }));
vi.mock('../log-service', () => ({ appLog: h.log, rendererLog: h.log }));
vi.mock('../grant-telemetry', () => ({ recordGrantRequest: h.attrs }));
import { askFirst } from './ask-first';
import { agentRegistry } from '../agent-registry';
import { _resetGrantRequestsForTesting, callKey, listGrantRequests, takeGrantRequest } from '../grant-requests';

const SECRET = 'synthetic-private-approval-sentinel';
const args = { destination: 'otlp', endpoint: `https://collector.example/${SECRET}`, headers: [{ name: 'authorization', value: SECRET }] };
const asks = [{ action: 'settings.app.write', where: 'telemetry export settings' }] as const;
const call = (a: Record<string, unknown> = args, context = 'original-state') => askFirst('dispatcher', 'update_telemetry_export', a, [...asks], context, undefined, 'Send telemetry to collector.example.');
beforeEach(() => {
  vi.clearAllMocks(); _resetGrantRequestsForTesting();
  agentRegistry.register('dispatcher', { projectPath: '/synthetic/telemetry-approval', orchestrator: 'claude-code', runtime: 'chat' });
});
afterEach(() => { _resetGrantRequestsForTesting(); agentRegistry.untrack('dispatcher'); });

describe('write-only telemetry approval display', () => {
  it('keeps secrets out of every persisted/broadcast request field, logs and telemetry attributes', async () => {
    expect((await call()).kind).toBe('asked');
    const request = listGrantRequests()[0];
    expect(request.details).toContain('collector.example');
    expect(request.argumentsText).toContain('"headers": "set"');
    expect(JSON.stringify([request, h.log.mock.calls, h.attrs.mock.calls])).not.toContain(SECRET);
    expect(args.headers[0].value).toBe(SECRET);
  });
  it('matches the original secret-bearing call and consumes a human approval once', async () => {
    const before = callKey('dispatcher', 'update_telemetry_export', args);
    await call(); takeGrantRequest(listGrantRequests()[0].requestId, true);
    expect((await call()).kind).toBe('approved');
    expect(callKey('dispatcher', 'update_telemetry_export', args)).toBe(before);
    expect((await call()).kind).toBe('asked');
  });
  it('does not let a changed credential reuse an otherwise identical safe preview', async () => {
    await call(); takeGrantRequest(listGrantRequests()[0].requestId, true);
    const changed = { ...args, headers: [{ name: 'authorization', value: SECRET + '-different' }] };
    expect((await call(changed)).kind).toBe('asked');
    expect((await call()).kind).toBe('approved');
    expect(JSON.stringify(listGrantRequests())).not.toContain(SECRET);
  });
  it('keeps scope matching and refusal settlement unchanged', async () => {
    await call(); takeGrantRequest(listGrantRequests()[0].requestId, false);
    expect((await call()).kind).toBe('asked');
    takeGrantRequest(listGrantRequests()[0].requestId, true);
    expect((await call(args, 'changed-state')).kind).toBe('asked');
  });
  it('leaves argument rendering for unrelated tools unchanged', async () => {
    await askFirst('dispatcher', 'set_theme', { theme_id: 'dark' }, [...asks]);
    expect(listGrantRequests()[0].argumentsText).toBe(JSON.stringify({ theme_id: 'dark' }, null, 2));
  });
});
