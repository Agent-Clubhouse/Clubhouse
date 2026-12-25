import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionDirection, AgentAddress as ConnectionEnd } from '../../shared/connection-grants';
import { WAKE_TOOL } from '../../shared/connection-grants';
import type { AnnexPeer } from '../../shared/types';
import type { DurableAgentLocation } from './clubhouse-mcp/tools/agent-lifecycle';

const fx = vi.hoisted(() => ({
  peer: undefined as AnnexPeer | undefined,
  trustValue: { fingerprint: 'peer-1', pin: 'cert-1', role: 'member', pairingId: 'pair-1' } as unknown,
  publicationCurrent: true,
  direction: { link: {}, disabledTools: [] } as ConnectionDirection | undefined,
  federation: undefined as ConnectionDirection | undefined,
  remoteDispatcher: undefined as undefined | {
    isTarget: (id: string) => boolean;
    isAvailable: (id: string) => boolean;
  },
}));

const spies = vi.hoisted(() => ({
  peerOf: vi.fn((_machine: string) => fx.peer),
  trustOf: vi.fn((_peer: AnnexPeer) => fx.trustValue),
  captureControllerPublication: vi.fn((_machine: string) => ({
    epoch: { sender: 's1', receiver: 'r1' },
    current: () => fx.publicationCurrent,
  })),
  connectionAuthority: vi.fn((_from: ConnectionEnd, _to: ConnectionEnd) => fx.direction),
  federationDirection: vi.fn((_from: ConnectionEnd, _to: ConnectionEnd) => fx.federation),
}));

vi.mock('./annex-agent-call-peers', () => ({
  peerOf: spies.peerOf,
}));
vi.mock('./annex-peers', () => ({
  trustOf: spies.trustOf,
}));
vi.mock('./annex-agent-call-state', () => ({
  captureControllerPublication: spies.captureControllerPublication,
  get service() {
    return { remoteDispatcher: fx.remoteDispatcher };
  },
}));
vi.mock('./connection-grants-store', () => ({
  connectionAuthority: spies.connectionAuthority,
}));
vi.mock('./dispatcher-federation-policy', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./dispatcher-federation-policy')>();
  return {
    ...actual,
    federationDirection: spies.federationDirection,
  };
});

import { deliveryHash } from './annex-delivery-store';
import {
  captureHeldMessageInput,
  captureRemoteCallAdmission,
  captureTrust,
  currentRemoteCaller,
  directPermission,
  receiveWakeAdmission,
  remoteCallers,
  type RemoteCallAdmission,
  type RemoteCaller,
} from './annex-remote-caller';

const MACHINE = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';

function makeCaller(admission?: RemoteCallAdmission): RemoteCaller & { admission?: RemoteCallAdmission } {
  return {
    name: 'RemoteSender',
    machineName: 'Studio',
    machineId: MACHINE,
    agentId: 'sender-1',
    deliveryId: 'delivery-1',
    context: { rootId: 'root-1', depth: 0 },
    ...(admission ? { admission } : {}),
  };
}

function makePeer(over: Partial<AnnexPeer> = {}): AnnexPeer {
  return {
    fingerprint: MACHINE,
    publicKey: 'pub-key',
    alias: 'Studio',
    icon: 'computer',
    color: 'indigo',
    pairedAt: '2026-01-01T00:00:00.000Z',
    lastSeen: '2026-01-01T00:00:00.000Z',
    role: 'member',
    kind: 'desktop',
    pairingId: 'pair-1',
    tlsCertificateFingerprint: 'cert-1',
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fx.peer = makePeer();
  fx.trustValue = { fingerprint: MACHINE, pin: 'cert-1', role: 'member', pairingId: 'pair-1' };
  fx.publicationCurrent = true;
  fx.direction = { link: {}, disabledTools: [] } as unknown as ConnectionDirection;
  fx.federation = undefined;
  fx.remoteDispatcher = undefined;
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('currentRemoteCaller', () => {
  it('returns undefined outside a remoteCallers context and isolates concurrent async calls', async () => {
    expect(currentRemoteCaller()).toBeUndefined();
    const first = makeCaller();
    const second = { ...makeCaller(), agentId: 'sender-2', deliveryId: 'delivery-2' };

    const [seenFirst, seenSecond] = await Promise.all([
      remoteCallers.run(first, async () => {
        await Promise.resolve();
        return currentRemoteCaller();
      }),
      remoteCallers.run(second, async () => {
        await Promise.resolve();
        return currentRemoteCaller();
      }),
    ]);

    expect(seenFirst).toBe(first);
    expect(seenSecond).toBe(second);
    expect(currentRemoteCaller()).toBeUndefined();
  });
});

describe('captureRemoteCallAdmission', () => {
  it('returns undefined when there is no active remote caller', () => {
    expect(captureRemoteCallAdmission('target-1', 'send_message', { message: 'hi' })).toBeUndefined();
  });

  it('returns a failing check with no locate hook when the caller carries no admission', () => {
    const check = remoteCallers.run(makeCaller(), () => captureRemoteCallAdmission('target-1', 'send_message', {}));
    expect(check).toBeDefined();
    expect(check!()).toBe(false);
    expect(check!.locate).toBeUndefined();
  });

  it('binds target, tool, canonical args hash, and live current(location) across context exit', () => {
    let active = true;
    const currentSpy = vi.fn((_loc?: DurableAgentLocation) => active);
    const admission: RemoteCallAdmission = {
      targetId: 'target-1',
      tool: 'send_message',
      argsHash: deliveryHash({ b: 2, a: 1 }),
      current: currentSpy,
    };

    const captured = remoteCallers.run(makeCaller(admission), () =>
      captureRemoteCallAdmission('target-1', 'send_message', { a: 1, b: 2 }),
    );
    expect(captured).toBeDefined();
    expect(captured!.locate).toBeUndefined();

    const location = { projectPath: '/proj', agentConfig: { id: 'target-1' } } as unknown as DurableAgentLocation;
    expect(captured!(location)).toBe(true);
    expect(currentSpy).toHaveBeenCalledWith(location);

    active = false;
    expect(captured!(location)).toBe(false);
  });

  it('defaults omitted args to {} and rejects mismatched target, tool, or args', () => {
    const admission: RemoteCallAdmission = {
      targetId: 'target-1',
      tool: WAKE_TOOL,
      argsHash: deliveryHash({}),
      current: () => true,
    };

    remoteCallers.run(makeCaller(admission), () => {
      expect(captureRemoteCallAdmission('target-1', WAKE_TOOL)!()).toBe(true);
      expect(captureRemoteCallAdmission('other-target', WAKE_TOOL)!()).toBe(false);
      expect(captureRemoteCallAdmission('target-1', 'send_message')!()).toBe(false);
      expect(captureRemoteCallAdmission('target-1', WAKE_TOOL, { message: 'extra' })!()).toBe(false);
    });
  });

  it('gates locate on exact target id and live admission check before delegating', async () => {
    let active = true;
    const expectedLocation = { projectPath: '/proj', agentConfig: { id: 'target-1' } } as unknown as DurableAgentLocation;
    const locateSpy = vi.fn(async (_id: string) => expectedLocation);
    const admission: RemoteCallAdmission = {
      targetId: 'target-1',
      tool: WAKE_TOOL,
      argsHash: deliveryHash({ message: 'wake' }),
      current: () => active,
      locate: locateSpy,
    };

    const check = remoteCallers.run(makeCaller(admission), () =>
      captureRemoteCallAdmission('target-1', WAKE_TOOL, { message: 'wake' }),
    )!;
    const wrongArgsCheck = remoteCallers.run(makeCaller(admission), () =>
      captureRemoteCallAdmission('target-1', WAKE_TOOL, { message: 'tampered' }),
    )!;

    expect(await check.locate!('target-1')).toBe(expectedLocation);
    expect(locateSpy).toHaveBeenCalledExactlyOnceWith('target-1');

    locateSpy.mockClear();
    await expect(check.locate!('other-target')).rejects.toThrow('wake_authorization_retired');
    await expect(wrongArgsCheck.locate!('target-1')).rejects.toThrow('wake_authorization_retired');
    expect(locateSpy).not.toHaveBeenCalled();

    active = false;
    await expect(check.locate!('target-1')).rejects.toThrow('wake_authorization_retired');
    expect(locateSpy).not.toHaveBeenCalled();
  });
});

describe('captureHeldMessageInput', () => {
  it('returns undefined outside a remote caller or without a heldMessage admission flag', () => {
    expect(captureHeldMessageInput('target-1', { message: 'hi' })).toBeUndefined();
    expect(remoteCallers.run(makeCaller(), () => captureHeldMessageInput('target-1', { message: 'hi' }))).toBeUndefined();

    const ordinaryAdmission: RemoteCallAdmission = {
      targetId: 'target-1',
      tool: 'send_message',
      argsHash: deliveryHash({ message: 'hi' }),
      current: () => true,
    };
    expect(
      remoteCallers.run(makeCaller(ordinaryAdmission), () => captureHeldMessageInput('target-1', { message: 'hi' })),
    ).toBeUndefined();
  });

  it('enforces send_message tool, exact target, exact args, and live authority on held attempts', () => {
    let active = true;
    const heldAdmission: RemoteCallAdmission = {
      heldMessage: true,
      targetId: 'target-1',
      tool: 'send_message',
      argsHash: deliveryHash({ message: 'hello', hold_if_sleeping: true }),
      current: () => active,
    };

    const okFence = remoteCallers.run(makeCaller(heldAdmission), () =>
      captureHeldMessageInput('target-1', { message: 'hello', hold_if_sleeping: true }),
    )!;
    const wrongTargetFence = remoteCallers.run(makeCaller(heldAdmission), () =>
      captureHeldMessageInput('other-target', { message: 'hello', hold_if_sleeping: true }),
    )!;
    const wrongArgsFence = remoteCallers.run(makeCaller(heldAdmission), () =>
      captureHeldMessageInput('target-1', { message: 'changed', hold_if_sleeping: true }),
    )!;

    expect(okFence).not.toThrow();
    expect(wrongTargetFence).toThrow('held_message_authority_retired');
    expect(wrongArgsFence).toThrow('held_message_authority_retired');

    active = false;
    expect(okFence).toThrow('held_message_authority_retired');

    const nonMessageHeld: RemoteCallAdmission = {
      ...heldAdmission,
      tool: 'send_file',
      current: () => true,
    };
    const wrongToolFence = remoteCallers.run(makeCaller(nonMessageHeld), () =>
      captureHeldMessageInput('target-1', { message: 'hello', hold_if_sleeping: true }),
    )!;
    expect(wrongToolFence).toThrow('held_message_authority_retired');
  });
});

describe('captureTrust', () => {
  it('stays false permanently when the peer was missing at capture time', () => {
    fx.peer = undefined;
    const sameTrust = captureTrust(MACHINE);
    expect(sameTrust()).toBe(false);

    fx.peer = makePeer();
    expect(sameTrust()).toBe(false);
  });

  it('stays true while peer trust and kind are unchanged, and fails on removal, trust change, or kind change', () => {
    const sameTrust = captureTrust(MACHINE);
    expect(spies.peerOf).toHaveBeenCalledWith(MACHINE);
    expect(sameTrust()).toBe(true);

    fx.trustValue = { fingerprint: MACHINE, pin: 'cert-2', role: 'member', pairingId: 'pair-1' };
    expect(sameTrust()).toBe(false);

    fx.trustValue = { fingerprint: MACHINE, pin: 'cert-1', role: 'member', pairingId: 'pair-1' };
    expect(sameTrust()).toBe(true);

    fx.peer = makePeer({ kind: 'phone' });
    expect(sameTrust()).toBe(false);

    fx.peer = undefined;
    expect(sameTrust()).toBe(false);
  });
});

describe('directPermission', () => {
  it('routes incoming and outgoing endpoint addresses with exact machine orientation', () => {
    expect(directPermission(MACHINE, 'caller-a', 'target-b', 'send_message', true)).toBe(true);
    expect(spies.connectionAuthority).toHaveBeenLastCalledWith(
      { agentId: 'caller-a', machineId: MACHINE },
      { agentId: 'target-b' },
    );

    expect(directPermission(MACHINE, 'caller-a', 'target-b', 'send_message', false)).toBe(true);
    expect(spies.connectionAuthority).toHaveBeenLastCalledWith(
      { agentId: 'caller-a' },
      { agentId: 'target-b', machineId: MACHINE },
    );
  });

  it('refuses when the connection is absent or the requested tool is disabled', () => {
    fx.direction = undefined;
    expect(directPermission(MACHINE, 'caller-a', 'target-b', 'send_message', true)).toBe(false);

    fx.direction = { link: {}, disabledTools: ['send_message'] } as unknown as ConnectionDirection;
    expect(directPermission(MACHINE, 'caller-a', 'target-b', 'send_message', true)).toBe(false);
    expect(directPermission(MACHINE, 'caller-a', 'target-b', WAKE_TOOL, true)).toBe(true);
  });

  it('restricts controller federation links to federation-callable tools', () => {
    fx.federation = { link: {} } as unknown as ConnectionDirection;
    expect(directPermission(MACHINE, 'caller-a', 'target-b', 'send_message', true)).toBe(true);
    expect(spies.federationDirection).toHaveBeenLastCalledWith(
      { agentId: 'caller-a', machineId: MACHINE },
      { agentId: 'target-b' },
    );

    expect(directPermission(MACHINE, 'caller-a', 'target-b', WAKE_TOOL, true)).toBe(false);
    expect(directPermission(MACHINE, 'caller-a', 'target-b', WAKE_TOOL, false)).toBe(false);
    expect(spies.federationDirection).toHaveBeenLastCalledWith(
      { agentId: 'caller-a' },
      { agentId: 'target-b', machineId: MACHINE },
    );
  });

  it('enforces remoteDispatcher availability only for incoming calls targeting the dispatcher', () => {
    const isTarget = vi.fn((id: string) => id === 'dispatcher-1');
    const isAvailable = vi.fn((_id: string) => false);
    fx.remoteDispatcher = { isTarget, isAvailable };

    expect(directPermission(MACHINE, 'caller-a', 'dispatcher-1', 'send_message', true)).toBe(false);
    expect(isTarget).toHaveBeenCalledWith('dispatcher-1');
    expect(isAvailable).toHaveBeenCalledWith('dispatcher-1');

    // Outgoing calls are not gated by the local incoming remoteDispatcher availability check.
    expect(directPermission(MACHINE, 'caller-a', 'dispatcher-1', 'send_message', false)).toBe(true);

    // Non-dispatcher incoming targets remain allowed.
    expect(directPermission(MACHINE, 'caller-a', 'ordinary-agent', 'send_message', true)).toBe(true);

    // Available dispatcher targets are allowed.
    isAvailable.mockReturnValue(true);
    expect(directPermission(MACHINE, 'caller-a', 'dispatcher-1', 'send_message', true)).toBe(true);
  });
});

describe('receiveWakeAdmission', () => {
  it('captures wake metadata and invalidates on trust, publication, direction, or wake-permission changes', () => {
    const args = { reason: 'check' };
    const admission = receiveWakeAdmission(MACHINE, 'caller-a', 'target-b', args);
    expect(admission.targetId).toBe('target-b');
    expect(admission.tool).toBe(WAKE_TOOL);
    expect(admission.argsHash).toBe(deliveryHash(args));
    expect(admission.current()).toBe(true);

    // Trust change retires admission
    fx.peer = makePeer({ kind: 'phone' });
    expect(admission.current()).toBe(false);
    fx.peer = makePeer();
    expect(admission.current()).toBe(true);

    // Publication retirement invalidates admission
    fx.publicationCurrent = false;
    expect(admission.current()).toBe(false);
    fx.publicationCurrent = true;
    expect(admission.current()).toBe(true);

    // Any change to connectionAuthority retires admission even if still connected
    fx.direction = { link: {}, disabledTools: ['read_output'] } as unknown as ConnectionDirection;
    expect(admission.current()).toBe(false);
    fx.direction = { link: {}, disabledTools: [] } as unknown as ConnectionDirection;
    expect(admission.current()).toBe(true);

    // Disabling wake_agent or losing incoming dispatcher availability invalidates admission
    fx.remoteDispatcher = { isTarget: () => true, isAvailable: () => false };
    expect(admission.current()).toBe(false);
    fx.remoteDispatcher = undefined;
    expect(admission.current()).toBe(true);
  });

  it('requires send_message permission on the incoming direction if and only if args.message is neither undefined nor null', () => {
    const incomingDirection = { link: {}, disabledTools: ['send_message'] } as unknown as ConnectionDirection;
    const outgoingDirection = { link: {}, disabledTools: [] } as unknown as ConnectionDirection;
    spies.connectionAuthority.mockImplementation((from) => (from.machineId === MACHINE ? incomingDirection : outgoingDirection));

    const noMessage = receiveWakeAdmission(MACHINE, 'caller-a', 'target-b', {});
    const nullMessage = receiveWakeAdmission(MACHINE, 'caller-a', 'target-b', { message: null });
    const emptyMessage = receiveWakeAdmission(MACHINE, 'caller-a', 'target-b', { message: '' });
    const textMessage = receiveWakeAdmission(MACHINE, 'caller-a', 'target-b', { message: 'hello' });

    expect(noMessage.current()).toBe(true);
    expect(nullMessage.current()).toBe(true);
    expect(emptyMessage.current()).toBe(false);
    expect(textMessage.current()).toBe(false);

    // When incoming send_message is permitted, wake with message succeeds; if wake_agent is disabled, it fails
    spies.connectionAuthority.mockImplementation(() => fx.direction);
    fx.direction = { link: {}, disabledTools: [] } as unknown as ConnectionDirection;
    const allowedWithMessage = receiveWakeAdmission(MACHINE, 'caller-a', 'target-b', { message: 'hello' });
    expect(allowedWithMessage.current()).toBe(true);

    fx.direction = { link: {}, disabledTools: [WAKE_TOOL] } as unknown as ConnectionDirection;
    const wakeDisabled = receiveWakeAdmission(MACHINE, 'caller-a', 'target-b', { message: 'hello' });
    expect(wakeDisabled.current()).toBe(false);
  });
});
