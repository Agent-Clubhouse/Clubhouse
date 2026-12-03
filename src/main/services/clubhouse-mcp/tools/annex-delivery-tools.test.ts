import { describe, expect, it, vi } from 'vitest';
import type { McpToolHandler } from '../types';
import { tel } from '../../../telemetry/facade';

const mocks = vi.hoisted(() => ({ cancelGrant: undefined as unknown, cancelHandler: undefined as McpToolHandler | undefined, cancel: vi.fn(), registration: { projectPath: '/fixture', nonce: 'original' }, handler: undefined as McpToolHandler | undefined, read: vi.fn(), reconcile: vi.fn(), grant: undefined as unknown }));
vi.mock('../tool-registry', () => ({ registerGlobalTool: (name: string, _definition: unknown, handler: McpToolHandler, options: unknown) => { if (name === 'cancel_delivery') { mocks.cancelHandler = handler; mocks.cancelGrant = options; } else { mocks.handler = handler; mocks.grant = options; } } }));
vi.mock('../../annex-agent-calls', () => ({ cancelHeldDelivery: mocks.cancel, getDelivery: mocks.read, reconcileDirectCall: mocks.reconcile }));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../agent-registry', () => ({ agentRegistry: { get: () => mocks.registration } }));
vi.mock('../mcp-call-gate', () => ({ mcpCallAccess: () => 'open' }));
import { registerAnnexDeliveryTools } from './annex-delivery-tools';

describe('get_delivery', () => {
  it('reports a fixed failure without exporting the caught error or caller input', async () => {
    registerAnnexDeliveryTools();
    const report = vi.spyOn(tel, 'exception').mockImplementation(() => {});
    mocks.read.mockImplementationOnce(() => { throw new Error('SECRET token/path/callId'); });
    expect((await mocks.handler!('SECRET_AGENT', { delivery_id: 'SECRET_DELIVERY' })).isError).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ message: 'annex_delivery_status_read_failed', stack: undefined });
    expect(Object.getOwnPropertyNames(report.mock.calls[0][0])).toEqual(['stack', 'message']);
    expect(report.mock.calls[0][1]).toEqual({ origin: 'main', handled: true });
    report.mockRestore();
  });

  it('checks a direct call under the authenticated caller and returns only the receiver disposition', async () => {
    registerAnnexDeliveryTools();
    const receipt = { callId: 'id', state: 'pending', receiptAt: '2026-12-01T00:00:00Z' };
    mocks.reconcile.mockResolvedValueOnce(receipt);
    const result = await mocks.handler!('caller', { delivery_id: 'id' });
    expect(mocks.reconcile).toHaveBeenCalledWith('caller', 'id', expect.any(Function));
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(receipt) }]);
  });

  it('scopes every lookup to its authenticated caller and rejects unbounded/unknown input', async () => {
    registerAnnexDeliveryTools();
    mocks.read.mockReturnValue({ callId: 'id', state: 'indeterminate' });
    expect((await mocks.handler!('caller', { delivery_id: 'id' })).isError).toBeUndefined();
    expect(mocks.read).toHaveBeenCalledWith('caller', 'id');
    mocks.read.mockReturnValue(undefined);
    expect((await mocks.handler!('other', { delivery_id: 'id' })).isError).toBe(true);
    mocks.read.mockClear();
    expect((await mocks.handler!('caller', { delivery_id: 'x'.repeat(201) })).isError).toBe(true);
    expect((await mocks.handler!('caller', { delivery_id: 'id', callerId: 'other' })).isError).toBe(true);
    expect(mocks.read).not.toHaveBeenCalled();
  });
});

describe('cancel_delivery', () => {
  it('uses the authenticated caller and a scoped native caller check, never request identity fields', async () => {
    registerAnnexDeliveryTools(); mocks.registration = { projectPath: '/fixture', nonce: 'original' };
    expect(mocks.cancelGrant).toEqual({ group: 'agentDelivery', grant: { actions: ['agent.read'], target: 'self' } });
    mocks.cancel.mockResolvedValue({ content: [{ type: 'text', text: 'cancelled' }] });
    expect((await mocks.cancelHandler!('caller', { delivery_id: 'held' })).isError).toBeUndefined();
    expect(mocks.cancel).toHaveBeenCalledWith('caller', 'held', expect.any(Function));
    const current = mocks.cancel.mock.calls[0][2] as () => void;
    expect(current).not.toThrow(); mocks.registration.nonce = 'replacement'; expect(current).toThrow();
    mocks.cancel.mockClear();
    expect((await mocks.cancelHandler!('caller', { delivery_id: 'held', callerId: 'other' })).isError).toBe(true);
    expect(mocks.cancel).not.toHaveBeenCalled();
  });
});
