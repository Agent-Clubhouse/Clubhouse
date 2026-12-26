import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteDispatcherPresence } from '../../shared/dispatcher-presence';
import { REMOTE_DISPATCHER_GRANT } from './clubhouse-mcp/tools/remote-dispatcher-tools';
import { sendRemoteDispatcherNews } from './dispatcher-remote-messaging';

const services = vi.hoisted(() => ({
  get: vi.fn(),
  captureControllerPublication: vi.fn(),
  publicationCurrent: vi.fn(),
  forwardPreparedAgentCall: vi.fn<typeof import('./annex-agent-calls').forwardPreparedAgentCall>(),
  callApprovalVersion: vi.fn(),
  getAgentGrantRevision: vi.fn(),
  effectiveAgentGrants: vi.fn(),
  remoteDispatcherPermissionHash: vi.fn(),
  remoteFederationController: vi.fn(),
  federationRequestRouter: vi.fn(),
  resolveArgTargets: vi.fn(),
  checkToolGrant: vi.fn(),
  grantApprovalContext: vi.fn(),
  callGrantIsApproved: vi.fn(),
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: services.get } }));
vi.mock('./annex-agent-calls', () => ({
  captureControllerPublication: services.captureControllerPublication,
  forwardPreparedAgentCall: services.forwardPreparedAgentCall,
}));
vi.mock('./grant-requests', () => ({ callApprovalVersion: services.callApprovalVersion }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: services.getAgentGrantRevision }));
vi.mock('./agent-grants-service', () => ({ effectiveAgentGrants: services.effectiveAgentGrants }));
vi.mock('./dispatcher-remote-permissions', () => ({ remoteDispatcherPermissionHash: services.remoteDispatcherPermissionHash }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: services.remoteFederationController }));
vi.mock('./dispatcher-federation-policy', () => ({ federationRequestRouter: services.federationRequestRouter }));
vi.mock('./clubhouse-mcp/tool-registry', () => ({
  callGrantIsApproved: services.callGrantIsApproved,
  grantApprovalContext: services.grantApprovalContext,
}));
vi.mock('./clubhouse-mcp/arg-targets', () => ({ resolveArgTargets: services.resolveArgTargets }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ checkToolGrant: services.checkToolGrant }));

const machineId = Array(16).fill('ab').join(':');
const peer: RemoteDispatcherPresence = {
  machineId, machineName: 'Laptop', address: `remote-controller@${machineId}`,
  dispatcherName: 'Dispatch', label: 'Dispatch on Laptop', state: 'online', link: { state: 'active' },
};
const controller = { agentId: 'remote-controller', enabled: true };
const sender = 'local-agent';
const tool = 'message_remote_dispatcher';
const args = { machine: 'Laptop', message: 'News' };
const grants = [{ action: 'agent.message', target: { kind: 'remote_dispatcher' }, mode: 'allow' }];
const targets = new Map([['machine', peer.address]]);
const queued = { content: [{ type: 'text' as const, text: 'Queued' }] };
const now = 1_700_000_000_000;
const send = (recipient = peer) => sendRemoteDispatcherNews(sender, tool, args, recipient, 'send_message', 'message');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now });
  services.get.mockReturnValue({ projectPath: '/project' });
  services.publicationCurrent.mockReturnValue(true);
  services.captureControllerPublication.mockReturnValue({ current: services.publicationCurrent });
  services.callApprovalVersion.mockReturnValue(7);
  services.getAgentGrantRevision.mockReturnValue('v1');
  services.resolveArgTargets.mockResolvedValue(targets);
  services.checkToolGrant.mockReturnValue({ ok: false, reason: 'ask_first' });
  services.grantApprovalContext.mockReturnValue('approval-context');
  services.callGrantIsApproved.mockReturnValue(true);
  services.effectiveAgentGrants.mockResolvedValue(grants);
  services.remoteDispatcherPermissionHash.mockReturnValue('policy-hash');
  services.remoteFederationController.mockImplementation((machine: string) => machine === machineId ? controller : undefined);
  services.forwardPreparedAgentCall.mockResolvedValue(queued);
});
afterEach(() => { vi.useRealTimers(); });

describe('sendRemoteDispatcherNews admission', () => {
  it.each([
    ['unknown sender', undefined, peer.address],
    ['missing project', {}, peer.address],
    ['empty project', { projectPath: '' }, peer.address],
    ['null address', { projectPath: '/project' }, null],
    ['empty address', { projectPath: '/project' }, ''],
  ] as const)('stops before grant resolution for %s', async (_reason, agent, address) => {
    services.get.mockReturnValue(agent);
    await expect(send({ ...peer, address })).rejects.toThrow(new Error('The sender or receiving Dispatcher is unavailable.'));
    expect(services.get).toHaveBeenCalledWith(sender);
    for (const [name, service] of Object.entries(services)) {
      if (name !== 'get') expect(service).not.toHaveBeenCalled();
    }
  });

  it('refuses the initial denial before reading effective grants or forwarding', async () => {
    services.callGrantIsApproved.mockReturnValue(false);
    await expect(send()).rejects.toThrow(new Error('The sender permission or its approval changed.'));
    expect(services.effectiveAgentGrants).not.toHaveBeenCalled();
    expect(services.remoteDispatcherPermissionHash).not.toHaveBeenCalled();
    expect(services.forwardPreparedAgentCall).not.toHaveBeenCalled();
  });

  it('checks the original tool and resolved targets again with a fresh grant check and context', async () => {
    const initial = { ok: false, reason: 'ask_first', message: 'Initial approval' };
    const recheck = { ok: false, reason: 'ask_first', message: 'Updated approval' };
    services.checkToolGrant.mockReturnValueOnce(initial).mockReturnValueOnce(recheck);
    services.grantApprovalContext.mockReturnValueOnce('initial').mockReturnValueOnce('current');
    await send();
    expect(services.captureControllerPublication).toHaveBeenCalledWith(machineId);
    expect(services.resolveArgTargets).toHaveBeenCalledWith(sender, REMOTE_DISPATCHER_GRANT, args);
    for (const attempt of [1, 2]) {
      expect(services.callApprovalVersion).toHaveBeenNthCalledWith(attempt, sender);
      expect(services.getAgentGrantRevision).toHaveBeenNthCalledWith(attempt, sender);
      expect(services.checkToolGrant).toHaveBeenNthCalledWith(attempt, sender, REMOTE_DISPATCHER_GRANT, args);
      expect(services.grantApprovalContext).toHaveBeenNthCalledWith(attempt, sender, tool, args, REMOTE_DISPATCHER_GRANT, targets);
    }
    expect(services.callGrantIsApproved.mock.calls).toStrictEqual([
      [sender, tool, args, initial, 'initial'],
      [sender, tool, args, recheck, 'current'],
    ]);
    expect(services.effectiveAgentGrants).toHaveBeenCalledWith('/project', sender);
    expect(services.remoteDispatcherPermissionHash).toHaveBeenCalledWith(sender, grants);
  });

  it('does not strip a malformed machine suffix to match a controller id', async () => {
    await expect(send({ ...peer, address: 'remote-controller@invalid' }))
      .rejects.toThrow(new Error('The sender permission or remote Dispatcher changed.'));
    expect(services.forwardPreparedAgentCall).not.toHaveBeenCalled();
  });

  describe.each([
    ['publication expires', () => services.publicationCurrent.mockReturnValue(false)],
    ['approval version changes', () => services.callApprovalVersion.mockReturnValue(8)],
    ['grant revision changes', () => services.getAgentGrantRevision.mockReturnValue('v2')],
    ['approval is revoked', () => services.callGrantIsApproved.mockReturnValue(false)],
    ['controller disappears', () => services.remoteFederationController.mockReturnValue(undefined)],
    ['controller is disabled', () => services.remoteFederationController.mockReturnValue({ ...controller, enabled: false })],
    ['controller has a non-boolean enabled flag', () => services.remoteFederationController.mockReturnValue({ ...controller, enabled: 'false' })],
    ['controller id changes to a prefix', () => services.remoteFederationController.mockReturnValue({ ...controller, agentId: 'remote' })],
  ] as const)('when the %s', (_reason, change) => {
    it('rejects a change during grant resolution before forwarding', async () => {
      services.effectiveAgentGrants.mockImplementationOnce(async () => {
        change();
        return grants;
      });
      await expect(send()).rejects.toThrow(new Error('The sender permission or remote Dispatcher changed.'));
      expect(services.forwardPreparedAgentCall).not.toHaveBeenCalled();
    });

    it('invalidates the live check held by the transport', async () => {
      await send();
      const admission = services.forwardPreparedAgentCall.mock.calls[0][8];
      expect(admission.current()).toBe(true);
      change();
      expect(admission.current()).toBe(false);
    });
  });
});

describe('sendRemoteDispatcherNews transport', () => {
  it('sends only message fields with the peer, current time and policy, and returns the transport result', async () => {
    const input = { ...args, content: 'ignored', filename: 'private', task_id: 't', idempotency_key: 'key' };
    await expect(sendRemoteDispatcherNews(sender, tool, input, peer, 'send_message', 'message')).resolves.toBe(queued);
    expect(services.forwardPreparedAgentCall.mock.calls).toStrictEqual([[
      sender, peer.address, peer.label, 'send_message', { message: 'News', task_id: 't', idempotency_key: 'key' },
      now, undefined, undefined, { authorization: { policyHash: 'policy-hash' }, current: expect.any(Function) },
      expect.any(Function),
    ]]);
  });

  it.each([
    [{ filename: 'report.txt' }, { content: 'Report', filename: 'report.txt' }],
    [{}, { content: 'Report' }],
    [{ task_id: '' }, { content: 'Report', task_id: '' }],
    [{ idempotency_key: '' }, { content: 'Report', idempotency_key: '' }],
    [{ filename: '', task_id: '', idempotency_key: '' }, { content: 'Report', filename: '', task_id: '', idempotency_key: '' }],
  ] as const)('sends only defined file fields for %j', async (options, expected) => {
    const input = { ...args, content: 'Report', ...options };
    await sendRemoteDispatcherNews(sender, 'send_file_to_remote_dispatcher', input, peer, 'send_file', 'content');
    const call = services.forwardPreparedAgentCall.mock.calls[0];
    expect(call[3]).toBe('send_file');
    expect(call[4]).toStrictEqual(expected);
  });

  it('resolves causation on demand from the current router and original arguments', async () => {
    await send();
    expect(services.forwardPreparedAgentCall.mock.calls[0][4]).toStrictEqual({ message: args.message });
    const resolveCause = services.forwardPreparedAgentCall.mock.calls[0][9];
    expect(services.federationRequestRouter).not.toHaveBeenCalled();
    expect(resolveCause()).toBeUndefined();
    const context = { rootId: 'request', depth: 1 };
    const cause = vi.fn().mockReturnValue(context);
    services.federationRequestRouter.mockReturnValue({ cause });
    expect(resolveCause()).toBe(context);
    expect(cause).toHaveBeenCalledWith(sender, args);
  });
});
