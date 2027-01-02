import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const state = vi.hoisted(() => ({
  base: '',
  dispatcherConfig: null as { id: string; name: string } | null,
  dispatcherChatConfig: null as { id: string; name: string } | null,
  durableConfigs: [
    { id: 'a', name: 'alpha' },
    { id: 'b', name: 'beta' },
  ] as Array<{ id: string; name: string; disposedAt?: string }>,
  agentConfigListeners: new Set<() => void>(),
  projectListeners: new Set<() => void>(),
}));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => state.base } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherState: () => ({ config: state.dispatcherConfig }),
  getDispatcherChatConfig: () => state.dispatcherChatConfig,
}));
vi.mock('./project-store', () => ({
  peekProjects: async () => [{ path: '/p' }],
  onProjectsChanged: (cb: () => void) => {
    state.projectListeners.add(cb);
    return () => { state.projectListeners.delete(cb); };
  },
}));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: Array(16).fill('aa').join(':') }) }));
vi.mock('./annex-peers', async original => ({
  ...await original<typeof import('./annex-peers')>(), listPeers: () => [{ fingerprint: Array(16).fill('bb').join(':'), alias: 'Far', role: 'member', kind: 'desktop' }] }));
vi.mock('./agent-config', () => ({
  peekDurableConfigs: async () => state.durableConfigs,
  onAgentConfigChanged: (cb: () => void) => {
    state.agentConfigListeners.add(cb);
    return () => { state.agentConfigListeners.delete(cb); };
  },
}));
state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-grants-'));

import { bindingManager } from './clubhouse-mcp/binding-manager';
import {
  connectionMigrationDone, deniedConnectionTools, getConnectionDirection, listConnectionDirections, localConnectionWakeOn, onConnectionGrantsChanged,
  putConnectionDirection, updateAgentNetworkLinks, removeAgentNetworkSources, clearUserRemovedAgentNetworkSources, removeConnectionDirections, setConnectionDirections, setConnectionTools, _forgetConnectionMigrationForTesting, _setConnectionGrantsVersionForTesting,
} from './connection-grants-store';
import { appLog } from './log-service';
import {
  AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION, MemberEnableUnavailableError, NETWORK_AGENT_CONNECTION_SOURCE_ID,
  applyConnectionTools, bindingTargetOf, connectAcrossMachines, connectionEnd, copyMemberToolState,
  forgetConnectionAgent, forgetConnectionAgents, forgetDispatcherDirection, holdCopyMemberTools, makeTwoWay,
  migrateAutomaticConnectionTools, readLocalDirectionTools, removeSourceAcrossMachines, removeUserLink,
  runConnectionPass, setLocalWake, setToolsAcrossMachines, startConnectionGrants, _resetConnectionFileWarningForTesting,
} from './connection-grants';
import {
  applyPersistedBinding, clearBindingRemovedByUser, isBindingRemovedByUser, isSourceRemovedByUser, markBindingRemovedByUser, onBindingDrawnByUser,
  rebuildPersistedBindings, registerPersistedBindingSource, startingTools, _resetPersistedBindingSourcesForTesting,
  type PersistedBinding,
} from './persisted-bindings';
import { startFederation } from './dispatcher-federation-policy';
import * as grantTelemetry from './grant-telemetry';
import { agentRegistry } from './agent-registry';
import * as mcpCallGate from './clubhouse-mcp/mcp-call-gate';
import { AUTOMATIC_CONNECTION_SWITCHES } from '../../shared/connection-grants';
import type { AnnexPeer } from '../../shared/types';
import { GROUP_WRITE_UNKNOWN_MESSAGE } from '../../shared/group-project-types';
import { GroupProjectHostError } from './group-project-host';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { _resetPairingBindingsForTesting, announceEndedPairings, configurePairingBindings, EVERY_PAIRING, retireAllPairings, retireEndedPairings } from './pairing-bindings';
import { NEW_AGENT_WIRE_DISABLED_TOOLS } from '../../shared/wire-defaults';
import { GROUP_PROJECT_TOOL_SUFFIXES } from '../../shared/group-project-permissions';

const A = { agentId: 'a' };
const B = { agentId: 'b' };
const toolsOf = (agentId: string, targetId: string) => bindingManager.getBindingsForAgent(agentId).find((b) => b.targetId === targetId)?.disabledTools;
const grantsPath = () => path.join(state.base, 'connection-grants.json');
const savedGrants = () => fs.readFileSync(grantsPath(), 'utf-8');
let stop: () => void = () => {};

beforeEach(async () => {
  state.dispatcherConfig = null;
  state.dispatcherChatConfig = null;
  state.durableConfigs = [{ id: 'a', name: 'alpha' }, { id: 'b', name: 'beta' }];
  // These fixtures' peers carry no saved pairing; the ended-pairing case configures its own.
  _resetPairingBindingsForTesting();
  bindingManager._resetForTesting?.();
  _resetPersistedBindingSourcesForTesting();
  await removeConnectionDirections(['a', 'b', 'z', 'h', 'disp', 'q1', 'disp-ctrl', 'disp-chat', 'disposed-ag']);
  await _forgetConnectionMigrationForTesting(AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION);
  _resetConnectionFileWarningForTesting();
  stop = startConnectionGrants();
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
});
afterAll(() => {
  removeTestTempDirSync(state.base);
});

describe('connection permissions (D129)', () => {
  it('an edit saves one direction in the store, and the live wire follows', async () => {
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    await applyConnectionTools('a', 'b', ['clear_agent']);
    expect(deniedConnectionTools(A, B)).toEqual(['clear_agent']);
    expect(toolsOf('a', 'b')).toEqual(['clear_agent']);
    // The other direction is its own.
    expect(getConnectionDirection(B, A)).toBeUndefined();
  });

  it('a new binding takes its list from the store', async () => {
    await setConnectionTools(A, B, ['send_file']);
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    expect(toolsOf('a', 'b')).toEqual(['send_file']);
  });

  it('a restored wire keeps the store\'s list, and one the store doesn\'t have moves in', async () => {
    // Migration: the wire's own list, from before the store.
    applyPersistedBinding({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'beta', disabledTools: ['compact_agent'] });
    await vi.waitFor(() => expect(deniedConnectionTools(A, B)).toEqual(['compact_agent']));
    expect(toolsOf('a', 'b')).toEqual(['compact_agent']);
    // Changed on the card since: the canvas's older copy doesn't win.
    await applyConnectionTools('a', 'b', []);
    bindingManager.unbind('a', 'b');
    applyPersistedBinding({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'beta', disabledTools: ['compact_agent'] });
    expect(toolsOf('a', 'b')).toBeUndefined();
    expect(deniedConnectionTools(A, B)).toEqual([]);
  });

  it('a canvas wire bound again (restore) only fills a store that has none', async () => {
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    await applyConnectionTools('a', 'b', ['clear_agent']);
    await applyConnectionTools('a', 'b', ['send_message'], { restore: true });
    expect(deniedConnectionTools(A, B)).toEqual(['clear_agent']);
  });

  it('a canvas wire bound again with no live binding writes nothing', async () => {
    await applyConnectionTools('a', 'b', ['send_message'], { restore: true });
    expect(getConnectionDirection(A, B)).toBeUndefined();
  });

  it('a deleted agent\'s link isn\'t bound again, and its entries go', async () => {
    await makeTwoWay('a', 'gone');
    expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === 'gone')).toBe(false);
    await forgetConnectionAgent('gone');
    expect(listConnectionDirections('gone')).toEqual([]);
  });

  it('Make two-way reconnects a removed pair without resetting its saved everything-on and wake-off switches', async () => {
    await setConnectionTools(B, A, []); // a leftover entry, everything on
    markBindingRemovedByUser('b', 'a');
    await makeTwoWay('b', 'a');
    expect(toolsOf('b', 'a') ?? []).toEqual([]);
    expect(localConnectionWakeOn('b', 'a')).toBe(false);
    expect(isBindingRemovedByUser('b', 'a')).toBe(false);
  });

  it('Make two-way leaves an already linked direction and its timestamps exactly as saved', async () => {
    const saved = {
      from: B, to: A, disabledTools: ['send_file', 'future_denied'],
      enabledTools: ['wake_agent', 'future_enabled'],
      link: { createdAt: '2025-01-01T00:00:00.000Z' }, updatedAt: '2025-02-01T00:00:00.000Z',
    };
    await putConnectionDirection(saved);
    const before = savedGrants();
    await makeTwoWay('b', 'a');
    expect(getConnectionDirection(B, A)).toEqual(saved);
    expect(savedGrants()).toBe(before);
  });

  it('Make two-way promotes saved disabled and custom switches without granting new defaults', async () => {
    await setConnectionTools(B, A, ['send_message', 'wake_agent', 'future_denied'], ['future_enabled']);
    const before = getConnectionDirection(B, A)!;
    await makeTwoWay('b', 'a');
    expect(getConnectionDirection(B, A)).toMatchObject({
      disabledTools: before.disabledTools, enabledTools: before.enabledTools, link: { createdAt: expect.any(String) },
    });
    expect(localConnectionWakeOn('b', 'a')).toBe(false);
  });

  it('Make two-way persistence failure keeps saved switches, links and the user-removal fence intact', async () => {
    await setConnectionTools(B, A, ['send_message'], ['future_enabled']);
    markBindingRemovedByUser('b', 'a');
    const before = getConnectionDirection(B, A);
    const bytes = savedGrants();
    const rename = fs.promises.rename;
    const fencesAtPersist: boolean[] = [];
    const fault = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === grantsPath()) {
        fencesAtPersist.push(isBindingRemovedByUser('b', 'a'));
        throw new Error('ENOSPC: injected grants persistence failure');
      }
      return rename(from, to);
    });
    try {
      await expect(makeTwoWay('b', 'a')).rejects.toThrow('ENOSPC');
      expect(fencesAtPersist).toEqual([true]);
      expect(getConnectionDirection(B, A)).toEqual(before);
      expect(savedGrants()).toBe(bytes);
      expect(isBindingRemovedByUser('b', 'a')).toBe(true);
      expect(bindingManager.getBindingsForAgent('b')).toEqual([]);
    } finally {
      fault.mockRestore();
    }
  });

  it.each([false, true])('Make two-way respects a newer removal during persistence (initially removed: %s)', async (initiallyRemoved) => {
    await setConnectionTools(B, A, ['send_message', 'future_denied'], ['future_enabled']);
    if (initiallyRemoved) markBindingRemovedByUser('b', 'a');
    const drawn = vi.fn();
    const unwatchDrawn = onBindingDrawnByUser(drawn);
    try {
      const promotion = makeTwoWay('b', 'a');
      queueMicrotask(() => markBindingRemovedByUser('b', 'a'));
      await expect.soft(promotion).rejects.toThrow(new Error('Connection permissions were saved, but a newer removal canceled this connection. The removal remains in effect.'));
      expect.soft(isBindingRemovedByUser('b', 'a')).toBe(true);
      expect.soft(bindingManager.getBindingsForAgent('b')).toEqual([]);
      expect.soft(drawn).not.toHaveBeenCalled();
      expect(getConnectionDirection(B, A)).toMatchObject({ disabledTools: ['send_message', 'future_denied'], enabledTools: ['future_enabled'] });
      expect(JSON.parse(savedGrants())).toMatchObject({
        directions: expect.arrayContaining([
          expect.objectContaining({ from: B, to: A, disabledTools: ['send_message', 'future_denied'], enabledTools: ['future_enabled'] }),
        ]),
      });
      await makeTwoWay('b', 'a');
      expect(isBindingRemovedByUser('b', 'a')).toBe(false);
      expect(bindingManager.getBindingsForAgent('b').some((b) => b.targetId === 'a')).toBe(true);
      expect(drawn).toHaveBeenCalledExactlyOnceWith('b', 'a');
    } finally {
      unwatchDrawn();
    }
  });

  it('other targets keep their list on the binding alone', async () => {
    bindingManager.bind('a', { targetId: 'w1', targetKind: 'browser', label: 'Browser' });
    await applyConnectionTools('a', 'w1', ['browser_click']);
    expect(toolsOf('a', 'w1')).toEqual(['browser_click']);
    expect(listConnectionDirections('a').some((d) => d.to.agentId === 'w1')).toBe(false);
  });

  it('Make two-way is the user\'s own link: bound by the store, starting like a new connection, and removable', async () => {
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    await makeTwoWay('b', 'a');
    expect(getConnectionDirection(B, A)).toMatchObject({ link: expect.any(Object), disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });
    expect(toolsOf('b', 'a')).toEqual(['clear_agent', 'compact_agent']);
    expect(bindingManager.getBindingsForAgent('b')[0]).toMatchObject({ targetName: 'alpha' });
    await removeUserLink('b', 'a');
    await rebuildPersistedBindings();
    expect(bindingManager.getBindingsForAgent('b')).toEqual([]);
  });
});

describe('connections with agents on other machines (#3064)', () => {
  const FAR = Array(16).fill('bb').join(':');
  const far = { agentId: 'z', machineId: FAR };

  it('merges independently created agent sources and does not resurrect a removed one from a stale peer', async () => {
    const first = { agentId: 'one', machineId: FAR, createdAt: '2026-01-01T00:00:00.000Z' };
    const second = { agentId: 'two', machineId: FAR, createdAt: '2026-01-01T00:00:01.000Z' };
    await putConnectionDirection({ from: A, to: far, disabledTools: [], agentLinks: [first], updatedAt: '2026-01-01T00:00:02.000Z' });
    await putConnectionDirection({ from: A, to: far, disabledTools: [], agentLinks: [second], updatedAt: '2026-01-01T00:00:01.000Z' });
    expect(getConnectionDirection(A, far)?.agentLinks).toEqual([first, second]);
    await putConnectionDirection({ from: A, to: far, disabledTools: [], agentLinks: [{ ...first, removedAt: '2026-01-01T00:00:03.000Z' }], updatedAt: '2026-01-01T00:00:03.000Z' });
    await putConnectionDirection({ from: A, to: far, disabledTools: [], agentLinks: [first], updatedAt: '2026-01-01T00:00:02.000Z' });
    expect(getConnectionDirection(A, far)?.agentLinks).toEqual([{ ...first, removedAt: '2026-01-01T00:00:03.000Z' }, second]);
  });

  it('keeps a user-removal tombstone despite later recreated sources until the user reconnects', async () => {
    const first = { agentId: 'maker', machineId: FAR, createdAt: '2026-01-01T00:00:00.000Z' };
    await putConnectionDirection({ from: A, to: far, disabledTools: [], agentLinks: [first], updatedAt: first.createdAt });
    await removeAgentNetworkSources(A, far);
    const removed = getConnectionDirection(A, far)!.agentLinks![0];
    const newer = new Date(Date.parse(removed.removedAt!) + 1000).toISOString();
    await putConnectionDirection({ from: A, to: far, disabledTools: [], agentLinks: [{ ...first, createdAt: newer }], updatedAt: newer });
    expect(getConnectionDirection(A, far)?.agentLinks).toEqual([removed]);
    await clearUserRemovedAgentNetworkSources(A, far);
    const cleared = getConnectionDirection(A, far)!.agentLinks![0];
    const readded = { ...first, createdAt: new Date(Date.parse(cleared.removedAt!) + 1000).toISOString() };
    await putConnectionDirection({ from: A, to: far, disabledTools: [], agentLinks: [readded], updatedAt: readded.createdAt });
    expect(getConnectionDirection(A, far)?.agentLinks).toEqual([readded]);
  });

  it('deleting an endpoint removes sources without creating user-removal tombstones', async () => {
    await updateAgentNetworkLinks([{ from: A, to: far }], { agentId: 'maker', machineId: FAR }, 'add');
    await forgetConnectionAgent('a');
    expect(getConnectionDirection(A, far)?.agentLinks?.[0]).toMatchObject({ removedAt: expect.any(String) });
    expect(getConnectionDirection(A, far)?.agentLinks?.[0].removedByUser).toBeUndefined();
  });

  it('requires the sender computer to confirm switches are agent-owned before changing a remote sender direction', async () => {
    const owner = { agentId: 'maker', machineId: Array(16).fill('aa').join(':') };
    const pair = { from: far, to: A };
    await updateAgentNetworkLinks([pair], owner, 'add');
    await expect(updateAgentNetworkLinks([pair], owner, 'tools', [['send_file']])).rejects.toThrow('owns these switches');
    const before = getConnectionDirection(far, A)!;
    await putConnectionDirection({ ...before, agentToolsProtected: false });
    await updateAgentNetworkLinks([pair], owner, 'tools', [['send_file']]);
    expect(getConnectionDirection(far, A)?.disabledTools).toEqual(['send_file']);
  });

  it('restores an agent source for two local agents when it was made by another computer', async () => {
    const at = '2026-01-01T00:00:00.000Z';
    await putConnectionDirection({ from: A, to: B, disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'], agentLinks: [{ agentId: 'maker', machineId: FAR, createdAt: at }], updatedAt: at });
    await rebuildPersistedBindings();
    expect(bindingManager.getBindingsForAgent('a')).toEqual(expect.arrayContaining([expect.objectContaining({ targetId: 'b', targetName: 'beta' })]));
    expect(readLocalDirectionTools('a', 'b').allowed).toContain('wake_agent');
  });

  it('connects an agent here with one there: a link each way, new-connection tools, and a binding to its address with its name', async () => {
    await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true, name: 'Zed' });
    expect(getConnectionDirection(A, far)).toMatchObject({ link: expect.anything(), disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });
    expect(getConnectionDirection(far, A)).toMatchObject({ link: expect.anything(), disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });
    const binding = bindingManager.getBindingsForAgent('a').find((b) => b.targetId === `z@${FAR}`);
    expect(binding).toMatchObject({ targetKind: 'agent', targetName: 'Zed', agentName: 'alpha', disabledTools: ['clear_agent', 'compact_agent'] });
    // The other machine's agent holds the way back: nothing is bound here for it.
    expect(bindingManager.getBindingsForAgent(`z@${FAR}`)).toHaveLength(0);
  });

  it('makes no wire from a connection to another machine whose pairing has since ended, and keeps the connection saved', async () => {
    const farPeer = () => freshSavedPairing({ fingerprint: FAR, publicKey: 'k', alias: 'Far', pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as AnnexPeer);
    let peer = farPeer();
    configurePairingBindings({ peer: (fp) => fp === FAR.toLowerCase() ? peer : undefined, approved: () => true, self: () => 'self', file: () => undefined });
    try {
      await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true, name: 'Zed' });
      expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === `z@${FAR}`)).toBe(true);
      const next = farPeer(); const ended = retireEndedPairings([peer], [next]); peer = next; announceEndedPairings(ended);
      await vi.waitFor(() => expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === `z@${FAR}`)).toBe(false));
      expect(getConnectionDirection(A, far)?.link).toBeTruthy();
    } finally { _resetPairingBindingsForTesting(); }
  });

  it('drops the wire when every pairing ended without names (Reset Annex), and keeps the connection saved', async () => {
    let peer: AnnexPeer | undefined = freshSavedPairing({ fingerprint: FAR, publicKey: 'k', alias: 'Far', pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as AnnexPeer);
    configurePairingBindings({ peer: (fp) => fp === FAR.toLowerCase() ? peer : undefined, approved: () => true, self: () => 'self', file: () => undefined });
    try {
      await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true, name: 'Zed' });
      expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === `z@${FAR}`)).toBe(true);
      retireAllPairings(); peer = undefined;
      announceEndedPairings([EVERY_PAIRING]);
      await vi.waitFor(() => expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === `z@${FAR}`)).toBe(false));
      expect(getConnectionDirection(A, far)?.link).toBeTruthy();
    } finally { _resetPairingBindingsForTesting(); }
  });

  it('a card edit on a wire to another machine saves under its machine, and the wire follows', async () => {
    await connectAcrossMachines('a', `z@${FAR}`);
    await applyConnectionTools('a', `z@${FAR}`, ['send_file']);
    expect(deniedConnectionTools(A, far)).toEqual(['send_file']);
    expect(deniedConnectionTools(A, { agentId: 'z' })).toBeUndefined();
    await vi.waitFor(() => expect(toolsOf('a', `z@${FAR}`)).toEqual(['send_file']));
  });

  it('removes the user link in both directions, and the binding goes', async () => {
    await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true });
    await removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link');
    expect(getConnectionDirection(A, far)?.link).toBeFalsy();
    expect(getConnectionDirection(far, A)?.link).toBeFalsy();
    await vi.waitFor(() => expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === `z@${FAR}`)).toBe(false));
  });

  it.each(['user_link', 'card_link', 'tool_link'] as const)('removes only the selected %s source across both directions', async (kind) => {
    const at = '2026-01-01T00:00:00.000Z';
    for (const [from, to] of [[A, far], [far, A]] as const) {
      await putConnectionDirection({ from, to, disabledTools: [], link: { createdAt: at }, cardLink: { createdAt: at }, agentLinks: [{ agentId: 'maker', machineId: FAR, createdAt: at }], updatedAt: at });
    }
    await removeSourceAcrossMachines('a', `z@${FAR}`, kind);
    for (const [from, to] of [[A, far], [far, A]] as const) {
      const direction = getConnectionDirection(from, to)!;
      expect(!!direction.link).toBe(kind !== 'user_link');
      expect(!!direction.cardLink).toBe(kind !== 'card_link');
      expect(direction.agentLinks?.some((source) => !source.removedAt)).toBe(kind !== 'tool_link');
      expect(direction.removedByUser).toBeUndefined();
    }
  });

  it('fences the last remote card source against agent reconnection', async () => {
    const at = '2026-01-01T00:00:00.000Z';
    await putConnectionDirection({ from: A, to: far, disabledTools: [], cardLink: { createdAt: at }, updatedAt: at });
    await removeSourceAcrossMachines('a', `z@${FAR}`, 'card_link');
    expect(isBindingRemovedByUser('a', `z@${FAR}`)).toBe(true);
    expect(getConnectionDirection(A, far)?.removedByUser).toBe(true);
    await expect(updateAgentNetworkLinks([{ from: A, to: far }], { agentId: 'maker', machineId: FAR }, 'add')).rejects.toThrow('Only the user can reconnect');
  });

  it('switches tools on either direction with an agent there, and refuses a direction that isn\'t linked', async () => {
    await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true });
    await setToolsAcrossMachines('a', `z@${FAR}`, false, ['wake_agent']);
    expect(deniedConnectionTools(far, A)).toEqual(['wake_agent']);
    await setToolsAcrossMachines('a', `z@${FAR}`, true, []);
    expect(deniedConnectionTools(A, far)).toEqual([]);
    await removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link');
    await expect(setToolsAcrossMachines('a', `z@${FAR}`, true, [])).rejects.toThrow('not connected');
  });

  it('refuses an address on this machine', async () => {
    await expect(connectAcrossMachines('a', `b@${Array(16).fill('aa').join(':')}`)).rejects.toThrow('this computer');
    await expect(connectAcrossMachines('a', 'b')).rejects.toThrow('this computer');
  });

  it('connects only with a computer in the network (D238)', async () => {
    await expect(connectAcrossMachines('a', `z@${Array(16).fill('cc').join(':')}`)).rejects.toThrow('Annex Network');
  });

  it('a second connect keeps a linked direction as it is, so the other machine\'s newer edits stand', async () => {
    await connectAcrossMachines('a', `z@${FAR}`);
    await applyConnectionTools('a', `z@${FAR}`, []);
    const before = getConnectionDirection(A, far)!;
    await connectAcrossMachines('a', `z@${FAR}`);
    expect(getConnectionDirection(A, far)).toEqual(before);
    await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true });
    expect(getConnectionDirection(A, far)).toEqual(before);
    expect(getConnectionDirection(far, A)).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'], link: expect.anything() });
  });

  it('remote two-way promotion retains both saved switch maps and commits both links before notifying', async () => {
    await setConnectionTools(A, far, ['send_message', 'future_denied'], ['future_enabled']);
    await setConnectionTools(far, A, ['wake_agent'], []);
    const before = [getConnectionDirection(A, far)!, getConnectionDirection(far, A)!];
    markBindingRemovedByUser('a', `z@${FAR}`);
    const observations: boolean[][] = [];
    const unsubscribe = onConnectionGrantsChanged(() => observations.push([
      !!getConnectionDirection(A, far)?.link, !!getConnectionDirection(far, A)?.link,
    ]));
    const rename = fs.promises.rename;
    const writes: unknown[] = [];
    const observe = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === grantsPath()) writes.push(JSON.parse(fs.readFileSync(String(from), 'utf-8')));
      return rename(from, to);
    });
    try {
      await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true });
      expect.soft([getConnectionDirection(A, far), getConnectionDirection(far, A)].map((d) => ({
        disabledTools: d?.disabledTools, enabledTools: d?.enabledTools,
      }))).toEqual(before.map((d) => ({ disabledTools: d.disabledTools, enabledTools: d.enabledTools })));
      expect.soft(writes).toHaveLength(1);
      expect.soft(writes[0]).toMatchObject({
        directions: expect.arrayContaining([
          expect.objectContaining({ from: A, to: far, link: expect.anything() }),
          expect.objectContaining({ from: far, to: A, link: expect.anything() }),
        ]),
      });
      expect.soft(observations).toEqual([[true, true], [true, true]]);
      expect.soft(isBindingRemovedByUser('a', `z@${FAR}`)).toBe(true);
    } finally {
      observe.mockRestore();
      unsubscribe();
    }
  });

  it('remote two-way persistence failure cannot expose a half-link, overwrite switches or clear a removal', async () => {
    await setConnectionTools(A, far, ['send_file', 'future_denied'], ['future_enabled']);
    await setConnectionTools(far, A, ['send_message'], []);
    markBindingRemovedByUser('a', `z@${FAR}`);
    const before = [getConnectionDirection(A, far), getConnectionDirection(far, A)];
    const bytes = savedGrants();
    const observations: boolean[][] = [];
    const unsubscribe = onConnectionGrantsChanged(() => observations.push([
      !!getConnectionDirection(A, far)?.link, !!getConnectionDirection(far, A)?.link,
    ]));
    const rename = fs.promises.rename;
    const fault = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === grantsPath()) {
        const next = JSON.parse(fs.readFileSync(String(from), 'utf-8')) as { directions: Array<{ from: { machineId?: string }; disabledTools: string[]; link?: unknown }> };
        const reverse = next.directions.find((d) => d.from.machineId === FAR);
        if (reverse?.link || reverse?.disabledTools.join(',') !== 'send_message') throw new Error('ENOSPC: injected reverse-link failure');
      }
      return rename(from, to);
    });
    try {
      await expect(connectAcrossMachines('a', `z@${FAR}`, { twoWay: true })).rejects.toThrow('ENOSPC');
      expect.soft([getConnectionDirection(A, far), getConnectionDirection(far, A)]).toEqual(before);
      expect.soft(savedGrants()).toBe(bytes);
      expect.soft(observations).toEqual([]);
      expect.soft(isBindingRemovedByUser('a', `z@${FAR}`)).toBe(true);
      expect.soft(toolsOf('a', `z@${FAR}`)).toBeUndefined();
    } finally {
      fault.mockRestore();
      unsubscribe();
    }
  });

  it('deleting an agent turns its links with other machines off rather than dropping them, so they hear', async () => {
    await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true });
    await setConnectionTools(A, B, []);
    await forgetConnectionAgent('a');
    expect(getConnectionDirection(A, far)).toMatchObject({ disabledTools: expect.any(Array) });
    expect(getConnectionDirection(A, far)?.link).toBeFalsy();
    expect(getConnectionDirection(far, A)?.link).toBeFalsy();
    expect(getConnectionDirection(A, B)).toBeUndefined();
  });
});

describe('connections start as the maintainer set them, 2026-11-09 (#3214)', () => {
  const H = { agentId: 'h' };
  const DISP = { agentId: 'disp' };
  const AUTOMATIC = ['helper-wires', 'dispatcher-wires'];
  const DRAWN = ['canvas-wires'];
  const CLEAR_COMPACT = ['clear_agent', 'compact_agent'];
  const ALL = ['get_status', 'read_output', 'check_connectivity', 'send_message', 'send_file', 'clear_agent', 'compact_agent', 'wake_agent'];
  const SEND_AND_WAKE = ['get_status', 'read_output', 'check_connectivity', 'send_message', 'send_file', 'wake_agent'];
  const wire = (agentId: string, targetId: string, extra: Partial<PersistedBinding> = {}): PersistedBinding => ({ agentId, targetId, targetKind: 'agent', label: targetId, ...extra });
  /** A helper `h` of `a`, and `a` connected to the Dispatcher `disp`, as their sources list them. */
  const helperWires = () => [
    wire('a', 'h', startingTools(AUTOMATIC_CONNECTION_SWITCHES.parentToHelper)),
    wire('h', 'a', startingTools(AUTOMATIC_CONNECTION_SWITCHES.helperToParent)),
  ];
  const dispatcherWires = () => [
    wire('disp', 'a', startingTools(AUTOMATIC_CONNECTION_SWITCHES.dispatcherToAgent)),
    wire('a', 'disp', startingTools(AUTOMATIC_CONNECTION_SWITCHES.agentToDispatcher)),
  ];
  const migrate = () => migrateAutomaticConnectionTools(AUTOMATIC, DRAWN);
  let canvas: PersistedBinding[] = [];
  let unregister: Array<() => void> = [];

  beforeEach(() => {
    canvas = [];
    unregister = [
      // Registered first, as the app does, so a wire the user drew binds the pair before a helper or Dispatcher link.
      registerPersistedBindingSource({ id: 'canvas-wires', readOnlyCollect: true, collect: async () => canvas }),
      registerPersistedBindingSource({ id: 'helper-wires', prune: true, collect: async () => helperWires() }),
      registerPersistedBindingSource({ id: 'dispatcher-wires', prune: true, collect: async () => dispatcherWires() }),
    ];
  });
  afterEach(() => { for (const u of unregister) u(); });

  it('starts every new direction, including parent to helper, with wake on and clear and compact off', async () => {
    unregister.push(registerPersistedBindingSource({
      id: 'orchestrator-connections', prune: true, collect: async () => [wire('a', 'b', startingTools(AUTOMATIC_CONNECTION_SWITCHES.orchestratorLink))],
    }));
    await rebuildPersistedBindings();
    for (const [from, to] of [['a', 'h'], ['h', 'a'], ['disp', 'a'], ['a', 'disp'], ['a', 'b']]) {
      expect(readLocalDirectionTools(from, to)).toEqual({ allowed: SEND_AND_WAKE, disabled: CLEAR_COMPACT });
      expect(toolsOf(from, to)).toEqual(CLEAR_COMPACT);
      expect(localConnectionWakeOn(from, to)).toBe(true);
    }
    // Live only until the one-time pass has run: it decides for older connections.
    expect(listConnectionDirections('a')).toEqual([]);
  });

  it('the one-time pass keeps each older connection\'s starting lists, wake included, and only where nothing is saved', async () => {
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('done');
    for (const [from, to] of [[A, H], [H, A], [DISP, A], [A, DISP]]) {
      expect(getConnectionDirection(from, to)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
      expect(getConnectionDirection(from, to)?.setBy).toBeUndefined();
    }
    expect(localConnectionWakeOn('a', 'h')).toBe(true);
    expect(connectionMigrationDone(AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION)).toBe(true);
  });

  it('never touches a direction the user changed, or a link they made two-way', async () => {
    await setConnectionTools(H, A, []); // the user turned clear and compact on for the helper, and left wake off
    await setConnectionTools(A, DISP, ['send_file'], ['wake_agent']);
    await rebuildPersistedBindings();
    expect(toolsOf('h', 'a')).toBeUndefined();
    expect(localConnectionWakeOn('h', 'a')).toBe(false);
    await makeTwoWay('disp', 'a');
    const linked = getConnectionDirection(DISP, A);
    expect(await migrate()).toBe('done');
    expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: [] });
    expect(getConnectionDirection(H, A)?.enabledTools).toBeUndefined();
    expect(getConnectionDirection(A, DISP)).toMatchObject({ disabledTools: ['send_file'], enabledTools: ['wake_agent'] });
    expect(getConnectionDirection(DISP, A)).toEqual(linked);
  });

  it('an older canvas wire with no list over a helper or Dispatcher link gets that link\'s start on the first run; one with its own list keeps it', async () => {
    canvas = [wire('h', 'a'), wire('a', 'h'), wire('a', 'disp', { disabledTools: ['send_file'] })];
    await rebuildPersistedBindings();
    // The canvas bound them first. With no list of its own, the helper's starting lists apply.
    expect(toolsOf('h', 'a')).toEqual(CLEAR_COMPACT);
    expect(localConnectionWakeOn('h', 'a')).toBe(true);
    await vi.waitFor(() => expect(getConnectionDirection(A, DISP)).toMatchObject({ disabledTools: ['send_file'] }));
    const stored = getConnectionDirection(A, DISP);
    expect(await migrate()).toBe('done');
    expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
    expect(getConnectionDirection(A, H)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
    expect(getConnectionDirection(A, DISP)).toEqual(stored);
    // Restart: the canvas binds the pair first again, and the saved list applies.
    bindingManager._resetForTesting?.();
    await rebuildPersistedBindings();
    expect(toolsOf('h', 'a')).toEqual(CLEAR_COMPACT);
    expect(toolsOf('a', 'disp')).toEqual(['send_file']);
    expect(localConnectionWakeOn('a', 'disp')).toBe(false);
  });

  it('a wire the user drew with no list, that no Clubhouse link lists, starts like a new connection on the first run; one with a list, or removed, is left', async () => {
    canvas = [wire('a', 'b'), wire('b', 'a', { disabledTools: [] }), wire('z', 'b')];
    markBindingRemovedByUser('z', 'b');
    await rebuildPersistedBindings();
    // Before the pass: an older wire, every tool on, wake off.
    expect(readLocalDirectionTools('a', 'b')).toEqual({ allowed: ALL.filter((t) => t !== 'wake_agent'), disabled: ['wake_agent'] });
    expect(await migrate()).toBe('done');
    expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
    expect(getConnectionDirection(A, B)?.setBy).toBeUndefined();
    expect(toolsOf('a', 'b')).toEqual(CLEAR_COMPACT);
    expect(localConnectionWakeOn('a', 'b')).toBe(true);
    // An explicit everything-on on the wire is the user's list: left as it is.
    expect(getConnectionDirection(B, A)).toBeUndefined();
    expect(getConnectionDirection({ agentId: 'z' }, B)).toBeUndefined();
  });

  it('preserves saved directions exactly, including the old new-connection defaults with wake off', async () => {
    // A canvas wire drawn since #2969, and a Dispatcher link #3216 saved.
    await setConnectionTools(H, B, CLEAR_COMPACT);
    await setConnectionDirections([{ from: A, to: B, disabledTools: CLEAR_COMPACT, enabledTools: [] }], () => {});
    const before = [getConnectionDirection(H, B), getConnectionDirection(A, B)];
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('done');
    expect([getConnectionDirection(H, B), getConnectionDirection(A, B)]).toEqual(before);
    expect(localConnectionWakeOn('h', 'b')).toBe(false);
  });

  it('leaves every other saved shape as it is', async () => {
    const Z = { agentId: 'z' };
    const FAR = { agentId: 'f', machineId: Array(16).fill('bb').join(':') };
    await setConnectionTools(A, B, ['clear_agent']); // only one of the two
    await setConnectionTools(B, A, [...CLEAR_COMPACT, 'send_file']); // one more off
    await setConnectionTools(H, B, CLEAR_COMPACT, ['some_newer_switch']); // something turned on
    await setConnectionTools(Z, B, []); // everything on
    await setConnectionDirections([{ from: Z, to: A, disabledTools: [...CLEAR_COMPACT, 'send_file'], enabledTools: [] }], () => {}); // the Dispatcher's, changed
    await makeTwoWay('b', 'z'); // a link, then set back to the old shape with no wake
    await setConnectionTools(B, Z, CLEAR_COMPACT, []);
    await setConnectionTools(A, FAR, CLEAR_COMPACT); // another computer: wake has its own rule there
    const before = [[A, B], [B, A], [H, B], [Z, B], [Z, A], [B, Z], [A, FAR]].map(([from, to]) => getConnectionDirection(from, to));
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('done');
    expect([[A, B], [B, A], [H, B], [Z, B], [Z, A], [B, Z], [A, FAR]].map(([from, to]) => getConnectionDirection(from, to))).toEqual(before);
    expect(getConnectionDirection(B, Z)?.link).toBeDefined();
  });

  it('never overrides a saved everything-on, whichever source binds the pair', async () => {
    await setConnectionTools(H, A, []);
    canvas = [wire('h', 'a')];
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('done');
    await rebuildPersistedBindings();
    expect(toolsOf('h', 'a')).toBeUndefined();
    expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: [] });
  });

  it('uses the same starting switches when both helper and tool sources hold a direction', async () => {
    unregister.push(registerPersistedBindingSource({
      id: 'orchestrator-connections', prune: true, collect: async () => [wire('a', 'h', startingTools(AUTOMATIC_CONNECTION_SWITCHES.orchestratorLink))],
    }));
    await rebuildPersistedBindings();
    expect(toolsOf('a', 'h')).toEqual(CLEAR_COMPACT);
    expect(await migrateAutomaticConnectionTools([...AUTOMATIC, 'orchestrator-connections'], DRAWN)).toBe('done');
    expect(getConnectionDirection(A, H)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
    await rebuildPersistedBindings();
    expect(toolsOf('a', 'h')).toEqual(CLEAR_COMPACT);
    expect(readLocalDirectionTools('a', 'h')).toEqual({ allowed: SEND_AND_WAKE, disabled: CLEAR_COMPACT });
  });

  it('a starting list that couldn\'t be saved is saved on a later rebuild, after a canvas wire is drawn over the pair', async () => {
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('done');
    await removeConnectionDirections('h');
    // A newer build's file: the save is skipped, and said once however many rebuilds run.
    await _setConnectionGrantsVersionForTesting(99);
    bindingManager._resetForTesting?.();
    vi.mocked(appLog).mockClear();
    await rebuildPersistedBindings();
    await rebuildPersistedBindings();
    expect(toolsOf('h', 'a')).toEqual(CLEAR_COMPACT);
    expect(localConnectionWakeOn('h', 'a')).toBe(true);
    expect(getConnectionDirection(H, A)).toBeUndefined();
    expect(vi.mocked(appLog).mock.calls.filter(([, level, message]) => level === 'warn' && String(message).includes('newer Clubhouse'))).toHaveLength(1);
    await _setConnectionGrantsVersionForTesting(1);
    canvas = [wire('h', 'a'), wire('a', 'h')];
    await rebuildPersistedBindings();
    await vi.waitFor(() => expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] }));
    expect(getConnectionDirection(A, H)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
  });

  it('waits while the file is a newer build\'s, saying so once, and runs once it isn\'t', async () => {
    await _setConnectionGrantsVersionForTesting(99);
    try {
      vi.mocked(appLog).mockClear();
      await rebuildPersistedBindings();
      expect(await migrate()).toBe('deferred');
      expect(await migrate()).toBe('deferred');
      expect(connectionMigrationDone(AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION)).toBe(false);
      expect(vi.mocked(appLog).mock.calls.filter(([, level, message]) => level === 'warn' && String(message).includes('newer Clubhouse'))).toHaveLength(1);
    } finally {
      await _setConnectionGrantsVersionForTesting(1);
    }
    expect(await migrate()).toBe('done');
    expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
  });

  it('drawing a canvas wire over a helper or Dispatcher link keeps the choices saved for it', async () => {
    await rebuildPersistedBindings();
    await migrate();
    await applyConnectionTools('h', 'a', ['send_file']); // the user's choice on the card
    // The canvas wire comes back with a list of its own: the saved one stands.
    await applyConnectionTools('h', 'a', CLEAR_COMPACT, { restore: true });
    expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: ['send_file'], enabledTools: ['wake_agent'] });
    expect(toolsOf('h', 'a')).toEqual(['send_file']);
    // And a wire drawn over the pair binds nothing new: the rebuild keeps the saved list too.
    canvas = [wire('h', 'a'), wire('a', 'h')];
    await rebuildPersistedBindings();
    expect(toolsOf('h', 'a')).toEqual(['send_file']);
    expect(getConnectionDirection(A, H)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
  });

  it('waits while a source can\'t be read, since it might list the pair, and runs once it can', async () => {
    let broken = true;
    unregister.push(registerPersistedBindingSource({ id: 'unreadable', collect: async () => { if (broken) throw new Error('EACCES'); return []; } }));
    canvas = [wire('a', 'b')];
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('deferred');
    expect(getConnectionDirection(H, A)).toBeUndefined();
    expect(getConnectionDirection(A, B)).toBeUndefined();
    expect(connectionMigrationDone(AUTOMATIC_CONNECTION_DEFAULTS_MIGRATION)).toBe(false);
    // Still live meanwhile.
    expect(toolsOf('h', 'a')).toEqual(CLEAR_COMPACT);
    expect(localConnectionWakeOn('h', 'a')).toBe(true);
    broken = false;
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('done');
    expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
    expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
  });

  it('a canvas wire drawn over a Dispatcher link before the pass keeps the lists the link showed, across a restart', async () => {
    let broken = true;
    unregister.push(registerPersistedBindingSource({ id: 'unreadable', collect: async () => { if (broken) throw new Error('EACCES'); return []; } }));
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('deferred');
    // Drawn over a bound pair, the wire carries no list of its own (newWireDisabledTools).
    canvas = [wire('a', 'disp')];
    broken = false;
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('done');
    expect(getConnectionDirection(A, DISP)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] });
    // Restart: the canvas binds the pair first, and the saved lists apply.
    bindingManager._resetForTesting?.();
    await rebuildPersistedBindings();
    expect(toolsOf('a', 'disp')).toEqual(CLEAR_COMPACT);
    expect(localConnectionWakeOn('a', 'disp')).toBe(true);
  });

  it('runs once: a later pass changes nothing, even where a direction lost its entry', async () => {
    await rebuildPersistedBindings();
    expect(await migrate()).toBe('done');
    await setConnectionTools(A, DISP, []);
    expect(await migrate()).toBe('already');
    expect(getConnectionDirection(A, DISP)).toMatchObject({ disabledTools: [] });
  });

  it('once the pass has run, a new helper or Dispatcher link keeps its starting lists, and never over a saved one', async () => {
    await rebuildPersistedBindings();
    await migrate();
    await removeConnectionDirections('h');
    await setConnectionTools(A, DISP, [], []); // the user's: every tool but wake
    bindingManager._resetForTesting?.();
    await rebuildPersistedBindings();
    await vi.waitFor(() => expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] }));
    await vi.waitFor(() => expect(getConnectionDirection(A, H)).toMatchObject({ disabledTools: CLEAR_COMPACT, enabledTools: ['wake_agent'] }));
    expect(getConnectionDirection(A, DISP)).toMatchObject({ disabledTools: [] });
    expect(getConnectionDirection(A, DISP)?.enabledTools).toBeUndefined();
    expect(toolsOf('a', 'disp')).toBeUndefined();
    expect(localConnectionWakeOn('a', 'disp')).toBe(false);
  });

  it('a first change on the card to a direction with nothing saved keeps the wake its source started it with', async () => {
    await rebuildPersistedBindings();
    await applyConnectionTools('h', 'a', ['clear_agent']);
    expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: ['clear_agent'], enabledTools: ['wake_agent'] });
    await applyConnectionTools('a', 'h', ['send_file']);
    expect(getConnectionDirection(A, H)).toMatchObject({ disabledTools: ['send_file'], enabledTools: ['wake_agent'] });
  });

  it('Wake it off on a direction with nothing saved turns the start\'s wake off and keeps its tools', async () => {
    await rebuildPersistedBindings();
    await setLocalWake('h', 'a', false);
    expect(getConnectionDirection(H, A)).toMatchObject({ disabledTools: CLEAR_COMPACT });
    expect(getConnectionDirection(H, A)?.enabledTools).toBeUndefined();
    expect(localConnectionWakeOn('h', 'a')).toBe(false);
    expect(readLocalDirectionTools('h', 'a').disabled).toEqual([...CLEAR_COMPACT, 'wake_agent']);
  });
});

describe('a wire the user draws (2026-11-09 defaults)', () => {
  it('starts with clear and compact off and wake on, and a later edit keeps wake', async () => {
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    await applyConnectionTools('a', 'b', [...NEW_AGENT_WIRE_DISABLED_TOOLS], { start: true });
    expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'] });
    expect(localConnectionWakeOn('a', 'b')).toBe(true);
    await applyConnectionTools('a', 'b', ['send_file']);
    expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: ['send_file'], enabledTools: ['wake_agent'] });
  });

  it('a canvas wire bound again with its own list, saved before wake existed, doesn\'t turn wake on', async () => {
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    await applyConnectionTools('a', 'b', [...NEW_AGENT_WIRE_DISABLED_TOOLS], { restore: true });
    await vi.waitFor(() => expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: ['clear_agent', 'compact_agent'] }));
    expect(getConnectionDirection(A, B)?.enabledTools).toBeUndefined();
    expect(localConnectionWakeOn('a', 'b')).toBe(false);
  });

  it('fences restore-branch migration writes with precondition and finishes live binding follow-through on post-commit revocation (#4664)', async () => {
    const { ConnectionsAuthorizationRevokedError } = await import('./connection-auth-fence');
    const membership = await import('./group-project-membership');

    // N5: restore on a live agent binding with no saved direction awaits setConnectionTools under the fence
    // and never sets atomicCommitted or live binding when revoked before rename.
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    let authorized = true;
    let committed = false;
    const precondition = {
      prepare: async () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
      check: () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
      atomicCommitted: () => { committed = true; },
    };
    const origOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await origOpen(...args);
      const origSync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
        await origSync();
        authorized = false;
      });
      return handle;
    });
    await expect(applyConnectionTools('a', 'b', ['clear_agent'], { restore: true, precondition }))
      .rejects.toThrow(ConnectionsAuthorizationRevokedError);
    openSpy.mockRestore();
    expect(committed).toBe(false);
    expect(getConnectionDirection(A, B)).toBeUndefined();
    expect(toolsOf('a', 'b')).toBeUndefined();

    // Allowed restore awaits setConnectionTools, updates live binding, and marks committed.
    authorized = true;
    await applyConnectionTools('a', 'b', ['clear_agent'], { restore: true, precondition });
    expect(committed).toBe(true);
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['clear_agent']);
    expect(toolsOf('a', 'b')).toEqual(['clear_agent']);

    // S3: group-project applyConnectionTools still updates live binding if authorization drops right after disk commit.
    bindingManager.bind('a', { targetId: 'gp-1', targetKind: 'group-project', label: 'Group' });
    authorized = true;
    committed = false;
    const gpSpy = vi.spyOn(membership, 'recordMemberDisabledTools').mockImplementationOnce(async (_gp, _agent, _tools, opts) => {
      opts?.precondition?.atomicCommitted?.('');
      authorized = false;
      return undefined;
    });
    await applyConnectionTools('a', 'gp-1', ['post_message'], { precondition });
    gpSpy.mockRestore();
    expect(committed).toBe(true);
    expect(toolsOf('a', 'gp-1')).toEqual(['post_message']);

    // S3: removeUserLink finishes rebuildPersistedBindings even if authorization drops right after commit.
    const { setConnectionLink } = await import('./connection-grants-store');
    await setConnectionLink(A, B, true);
    authorized = true;
    committed = false;
    const postCommitPrecondition = {
      prepare: async () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
      check: () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
      committed: () => {
        committed = true;
        authorized = false;
      },
    };
    await removeUserLink('a', 'b', postCommitPrecondition);
    expect(committed).toBe(true);
    expect(getConnectionDirection(A, B)?.link).toBeUndefined();
  });
});

describe('a group project member’s switches follow the save (#5089)', () => {
  // One id per test: a held save that a failing test never releases must not hold up the next test.
  let GP = '';
  let run = 0;
  beforeEach(() => { GP = `gp-order-${++run}`; });
  const held = () => {
    let resolve!: () => void;
    const promise = new Promise<undefined>((done) => { resolve = () => done(undefined); });
    return { promise, resolve };
  };
  const setup = async () => {
    const membership = await import('./group-project-membership');
    bindingManager.bind('a', { targetId: GP, targetKind: 'group-project', label: 'Group' });
    bindingManager.setDisabledTools('a', GP, ['read_bulletin']);
    vi.spyOn(membership, 'savedMemberDisabledTools').mockResolvedValue(undefined);
    return vi.spyOn(membership, 'recordMemberDisabledTools').mockResolvedValue(undefined);
  };
  afterEach(() => { vi.restoreAllMocks(); });

  it('a failed edit leaves the tool it turned off still off, and turns nothing on', async () => {
    const record = await setup();
    const failure = new Error('EACCES');
    record.mockRejectedValueOnce(failure);
    await expect(applyConnectionTools('a', GP, ['post_bulletin'])).rejects.toBe(failure);
    expect(toolsOf('a', GP)).toEqual(['read_bulletin', 'post_bulletin']);
  });

  it('a restored wire whose save fails still has the wire’s list live (#2070)', async () => {
    const record = await setup();
    bindingManager.setDisabledTools('a', GP, []);
    record.mockRejectedValueOnce(new Error('EACCES'));
    await expect(applyConnectionTools('a', GP, ['post_bulletin'], { restore: true })).rejects.toThrow('EACCES');
    expect(toolsOf('a', GP)).toEqual(['post_bulletin']);
  });

  it('a copy’s change with an unknown outcome leaves the stricter list live', async () => {
    const record = await setup();
    const failure = new GroupProjectHostError('outcome_unknown', GROUP_WRITE_UNKNOWN_MESSAGE);
    record.mockRejectedValueOnce(failure);
    await expect(applyConnectionTools('a', GP, ['post_bulletin'])).rejects.toBe(failure);
    expect(toolsOf('a', GP)).toEqual(['read_bulletin', 'post_bulletin']);
  });

  it('turns a tool off at once, and one on only once the save is done', async () => {
    const record = await setup();
    const save = held();
    record.mockReturnValueOnce(save.promise);
    const applied = applyConnectionTools('a', GP, ['post_bulletin']);
    expect(toolsOf('a', GP)).toEqual(['read_bulletin', 'post_bulletin']);
    await vi.waitFor(() => expect(record).toHaveBeenCalled());
    expect(toolsOf('a', GP)).toEqual(['read_bulletin', 'post_bulletin']);
    save.resolve();
    await applied;
    expect(toolsOf('a', GP)).toEqual(['post_bulletin']);
  });

  it.each([
    ['saves', false],
    ['fails', true],
  ])('an earlier save doesn’t turn back on what a waiting change turned off, which then %s', async (_name, secondFails) => {
    const record = await setup();
    const slow = held();
    const later = held();
    record.mockReturnValueOnce(slow.promise).mockImplementationOnce(async () => {
      await later.promise;
      if (secondFails) throw new Error('EACCES');
      return undefined;
    });
    const first = applyConnectionTools('a', GP, ['post_bulletin']);
    const second = applyConnectionTools('a', GP, ['post_bulletin', 'read_topic']);
    expect(toolsOf('a', GP)).toContain('read_topic');
    slow.resolve();
    await first;
    expect(toolsOf('a', GP)).toEqual(['post_bulletin', 'read_topic']);
    later.resolve();
    await second.catch(() => {});
    expect(toolsOf('a', GP)).toEqual(['post_bulletin', 'read_topic']);
  });

  it('a remote save finishing doesn’t turn back on what a waiting change turned off', async () => {
    const record = await setup();
    const slow = held();
    const later = held();
    record.mockReturnValueOnce(slow.promise).mockReturnValueOnce(later.promise);
    const remote = applyConnectionTools('a', GP, [], { precondition: { prepare: async () => {}, check: () => {} } });
    const local = applyConnectionTools('a', GP, ['read_topic']);
    slow.resolve();
    await remote;
    expect(toolsOf('a', GP)).toEqual(['read_topic']);
    later.resolve();
    await local;
    expect(toolsOf('a', GP)).toEqual(['read_topic']);
  });

  it('keeps one member’s changes in order when an earlier save is slower', async () => {
    const record = await setup();
    const slow = held();
    record.mockReturnValueOnce(slow.promise);
    const first = applyConnectionTools('a', GP, ['post_bulletin']);
    const second = applyConnectionTools('a', GP, ['post_bulletin', 'read_topic']);
    await vi.waitFor(() => expect(record).toHaveBeenCalled());
    slow.resolve();
    await Promise.all([first, second]);
    expect(record.mock.calls.map((call) => call[2])).toEqual([['post_bulletin'], ['post_bulletin', 'read_topic']]);
    expect(toolsOf('a', GP)).toEqual(['post_bulletin', 'read_topic']);
  });

  it('a failed save doesn’t hold up the next one', async () => {
    const record = await setup();
    record.mockRejectedValueOnce(new Error('EACCES'));
    const first = applyConnectionTools('a', GP, ['post_bulletin']);
    const second = applyConnectionTools('a', GP, ['read_topic']);
    await expect(first).rejects.toThrow('EACCES');
    await second;
    expect(toolsOf('a', GP)).toEqual(['read_topic']);
  });

  describe('when what stays off can’t be read', () => {
    const unreadable = async () => {
      await setup();
      bindingManager.setDisabledTools('a', GP, []);
      const membership = await import('./group-project-membership');
      vi.spyOn(membership, 'savedMemberDisabledTools').mockResolvedValue(['post_bulletin']);
      vi.spyOn(membership, 'memberToolsOffHere').mockRejectedValue(new Error('unreadable'));
      return membership;
    };
    const everyTool = () => expect([...toolsOf('a', GP) ?? []].sort()).toEqual([...GROUP_PROJECT_TOOL_SUFFIXES].sort());

    it('a restored wire has the record’s list off, and every other tool', async () => {
      await unreadable();
      await applyConnectionTools('a', GP, [], { restore: true });
      expect(toolsOf('a', GP)).toContain('post_bulletin');
      everyTool();
    });

    it('so does a restored wire from another computer', async () => {
      await unreadable();
      await applyConnectionTools('a', GP, [], { restore: true, precondition: { prepare: async () => {}, check: () => {} } });
      everyTool();
    });

    it('the record’s list goes off even though the read fails', async () => {
      await unreadable();
      const precondition = { prepare: async () => { throw new Error('revoked'); }, check: () => {} };
      await expect(applyConnectionTools('a', GP, [], { restore: true, precondition })).rejects.toThrow('revoked');
      expect(toolsOf('a', GP)).toEqual(['post_bulletin']);
    });

    it('holding a copy’s tools applies the record’s list and turns off the rest', async () => {
      const membership = await unreadable();
      vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue(['post_bulletin']);
      holdCopyMemberTools(GP);
      await vi.waitFor(everyTool);
    });

    it('releases only what the failed read turned off', async () => {
      const membership = await unreadable();
      vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue(['post_bulletin']);
      holdCopyMemberTools(GP);
      await vi.waitFor(everyTool);
      vi.spyOn(membership, 'memberToolsOffHere').mockResolvedValue([]);
      holdCopyMemberTools(GP);
      await vi.waitFor(() => expect(toolsOf('a', GP)).toEqual(['post_bulletin']));
    });
  });
});

describe('connection endpoints, federation overrides, target-kind isolation, and telemetry', () => {
  const SELF = Array(16).fill('aa').join(':');
  const FAR = Array(16).fill('bb').join(':');

  it('normalizes local, self-machine, and remote addresses with connectionEnd and bindingTargetOf', () => {
    expect(connectionEnd('a')).toEqual({ agentId: 'a' });
    expect(connectionEnd(`a@${SELF}`)).toEqual({ agentId: 'a' });
    expect(connectionEnd(`z@${FAR}`)).toEqual({ agentId: 'z', machineId: FAR });
    expect(bindingTargetOf({ agentId: 'a' })).toBe('a');
    expect(bindingTargetOf({ agentId: 'z', machineId: FAR })).toBe(`z@${FAR}`);
  });

  it('isolates non-agent bindings sharing an id from agent store reads, writes, and renderer notifications', async () => {
    stop();
    const notify = vi.fn();
    stop = startConnectionGrants({ notify });
    await setConnectionTools(A, B, ['send_file']);
    // Non-agent binding under id 'b' must NOT take agent store disabledTools on bind.
    bindingManager.bind('a', { targetId: 'b', targetKind: 'browser', label: 'Browser' });
    expect(toolsOf('a', 'b')).toBeUndefined();
    notify.mockClear();
    // Updating agent direction A->B must not clobber the browser binding or notify renderer for it.
    await setConnectionTools(A, B, ['clear_agent']);
    expect(toolsOf('a', 'b')).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();

    // Non-agent restore via applyPersistedBinding keeps legacy list directly on binding without touching store.
    applyPersistedBinding({ agentId: 'a', targetId: 'br-1', targetKind: 'browser', label: 'Browser', disabledTools: ['browser_click'] });
    expect(toolsOf('a', 'br-1')).toEqual(['browser_click']);
    expect(getConnectionDirection(A, { agentId: 'br-1' })).toBeUndefined();

    // Non-agent applyConnectionTools enforces precondition and skips write if target kind changes mid-prepare.
    const calls: string[] = [];
    const committed: string[] = [];
    await applyConnectionTools('a', 'br-1', ['browser_type'], {
      precondition: {
        prepare: async () => { calls.push('prepare'); },
        check: () => { calls.push('check'); },
        atomicCommitted: (b) => { committed.push(b); },
      },
    });
    expect(calls).toEqual(['prepare', 'check']);
    expect(committed).toEqual(['']);
    expect(toolsOf('a', 'br-1')).toEqual(['browser_type']);

    // If binding kind changes to 'agent' during prepare, non-agent update must not overwrite it.
    await applyConnectionTools('a', 'br-1', ['browser_click'], {
      precondition: {
        prepare: async () => {
          bindingManager.unbind('a', 'br-1');
          bindingManager.bind('a', { targetId: 'br-1', targetKind: 'agent', label: 'Rebound Agent' });
        },
        check: () => {},
      },
    });
    expect(toolsOf('a', 'br-1')).toBeUndefined();
  });

  it('applies federation controller tools on restore without writing to the store, and enforces newer-file/saved restore preconditions', async () => {
    // Federation controller overrides disabledTools AND clears enabledTools on restore without writing store.
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    bindingManager.setDisabledTools('a', 'b', ['send_file'], ['wake_agent']);
    const undoFed = startFederation({
      lookup: (from, to) =>
        from.agentId === 'a' && to.agentId === 'b'
          ? { from, to, disabledTools: ['read_output', 'clear_agent'], updatedAt: '2026-01-01T00:00:00.000Z' }
          : undefined,
    });
    try {
      // restoreTools path via applyPersistedBinding (startingTools on already-bound pair) clears enabledTools to []
      applyPersistedBinding({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'beta', disabledTools: ['send_file'], enabledTools: ['wake_agent'], startingTools: true });
      expect(toolsOf('a', 'b')).toEqual(['read_output', 'clear_agent']);
      expect(bindingManager.getBindingsForAgent('a').find((x) => x.targetId === 'b')?.enabledTools ?? []).toEqual([]);

      // applyConnectionTools restore + precondition path on federation direction returns controller disabledTools without writing store
      let checked = 0;
      let committed = 0;
      const restoredFed = await applyConnectionTools('a', 'b', ['send_message'], {
        restore: true,
        precondition: { prepare: async () => { checked++; }, check: () => { checked++; }, atomicCommitted: () => { committed++; } },
      });
      expect(checked).toBe(2);
      expect(committed).toBe(1);
      expect(restoredFed).toEqual(['read_output', 'clear_agent']);
      expect(toolsOf('a', 'b')).toEqual(['read_output', 'clear_agent']);
    } finally {
      undoFed();
    }
    // Federation override never wrote anything to the connection store.
    expect(getConnectionDirection(A, B)).toBeUndefined();

    // Newer-file restore paths (both direct restoreTools and restore+precondition) keep live list without attempting store write.
    await _setConnectionGrantsVersionForTesting(99);
    const storeMod = await import('./connection-grants-store');
    const setToolsSpy = vi.spyOn(storeMod, 'setConnectionTools');
    try {
      bindingManager.unbind('a', 'b');
      applyPersistedBinding({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'beta', disabledTools: ['send_file'] });
      expect(toolsOf('a', 'b')).toEqual(['send_file']);
      expect(setToolsSpy).not.toHaveBeenCalled();
      expect(getConnectionDirection(A, B)).toBeUndefined();

      let preChecked = 0;
      let preCommitted = 0;
      await applyConnectionTools('a', 'b', ['compact_agent'], {
        restore: true,
        precondition: { prepare: async () => { preChecked++; }, check: () => { preChecked++; }, atomicCommitted: () => { preCommitted++; } },
      });
      expect(preChecked).toBe(2);
      expect(preCommitted).toBe(1);
      expect(toolsOf('a', 'b')).toEqual(['compact_agent']);
      expect(setToolsSpy).not.toHaveBeenCalled();
      expect(getConnectionDirection(A, B)).toBeUndefined();
    } finally {
      setToolsSpy.mockRestore();
      await _setConnectionGrantsVersionForTesting(1);
    }

    // Saved direction on restore+precondition verifies precondition and restores saved list onto binding.
    await setConnectionTools(A, B, ['clear_agent']);
    bindingManager.setDisabledTools('a', 'b', ['send_file']);
    await expect(applyConnectionTools('a', 'b', ['send_message'], {
      restore: true,
      precondition: { prepare: async () => {}, check: () => { throw new Error('denied'); } },
    })).rejects.toThrow('denied');
    expect(toolsOf('a', 'b')).toEqual(['send_file']);

    const returned = await applyConnectionTools('a', 'b', ['send_message'], {
      restore: true,
      precondition: { prepare: async () => {}, check: () => {} },
    });
    expect(returned).toEqual(['clear_agent']);
    expect(toolsOf('a', 'b')).toEqual(['clear_agent']);
  });

  it('updates live binding only when starting tools differ and emits exact telemetry for edits, migrations, wake, and links', async () => {
    const telemetry = vi.spyOn(grantTelemetry, 'recordConnectionChange');
    const setSpy = vi.spyOn(bindingManager, 'setDisabledTools');

    // Bind an unrelated agent first so liveAgentBinding must match both targetKind and targetId.
    bindingManager.bind('a', { targetId: 'h', targetKind: 'agent', label: 'helper' });
    // Starting tools with mismatched enabledTools updates live binding; identical lists skip redundant setDisabledTools.
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    bindingManager.setDisabledTools('a', 'b', ['clear_agent', 'compact_agent'], []);
    setSpy.mockClear();
    applyPersistedBinding({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'beta', disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'], startingTools: true });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(bindingManager.getBindingsForAgent('a').find((x) => x.targetId === 'b')?.enabledTools).toEqual(['wake_agent']);

    setSpy.mockClear();
    applyPersistedBinding({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'beta', disabledTools: ['clear_agent', 'compact_agent'], enabledTools: ['wake_agent'], startingTools: true });
    expect(setSpy).not.toHaveBeenCalled();

    // Same-length but distinct tool names (['clear_agent', 'send_file'] vs ['clear_agent', 'compact_agent']) must update!
    applyPersistedBinding({ agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'beta', disabledTools: ['clear_agent', 'send_file'], enabledTools: ['wake_agent'], startingTools: true });
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(toolsOf('a', 'b')).toEqual(['clear_agent', 'send_file']);

    // Direct restoreTools migration via applyPersistedBinding emits telemetry with migrated: true.
    telemetry.mockClear();
    applyPersistedBinding({ agentId: 'a', targetId: 'disp', targetKind: 'agent', label: 'dispatcher', disabledTools: ['compact_agent'] });
    await vi.waitFor(() => expect(telemetry).toHaveBeenCalledWith({ fromAgentId: 'a', toAgentId: 'disp', disabledTools: ['compact_agent'], migrated: true }));

    // First edit on an unsaved fresh binding without start: true does NOT turn wake on.
    bindingManager.setDisabledTools('a', 'b', ['clear_agent'], []);
    await applyConnectionTools('a', 'b', ['clear_agent', 'compact_agent']);
    expect(getConnectionDirection(A, B)?.enabledTools).toBeUndefined();
    await removeConnectionDirections('a');

    // Migration telemetry via restore+precondition includes migrated: true.
    telemetry.mockClear();
    await applyConnectionTools('a', 'b', ['clear_agent', 'compact_agent'], { restore: true, precondition: { prepare: async () => {}, check: () => {} } });
    expect(telemetry).toHaveBeenCalledWith({ fromAgentId: 'a', toAgentId: 'b', disabledTools: ['clear_agent', 'compact_agent'], migrated: true });

    // Saving the exact same disabledTools suppresses duplicate telemetry; partial overlap of same length MUST emit telemetry.
    telemetry.mockClear();
    await applyConnectionTools('a', 'b', ['clear_agent', 'compact_agent']);
    expect(telemetry).not.toHaveBeenCalled();
    await applyConnectionTools('a', 'b', ['clear_agent', 'send_file']);
    expect(telemetry).toHaveBeenCalledWith({ fromAgentId: 'a', toAgentId: 'b', disabledTools: ['clear_agent', 'send_file'] });

    // setLocalWake refuses remote targets, uses saved direction over divergent live binding, and reports telemetry accurately.
    await expect(setLocalWake('a', `z@${FAR}`, true)).rejects.toThrow('another computer');
    await setConnectionTools(A, B, ['send_file', 'wake_agent'], ['custom_flag']);
    bindingManager.setDisabledTools('a', 'b', ['clear_agent']);
    telemetry.mockClear();
    await setLocalWake('a', 'b', true);
    expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: ['send_file'], enabledTools: ['custom_flag', 'wake_agent'] });
    expect(telemetry).toHaveBeenCalledWith({ fromAgentId: 'a', toAgentId: 'b', disabledTools: ['send_file'] });

    telemetry.mockClear();
    await setLocalWake('a', 'b', false);
    expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: ['send_file'], enabledTools: ['custom_flag'] });
    expect(telemetry).toHaveBeenCalledWith({ fromAgentId: 'a', toAgentId: 'b', disabledTools: ['send_file', 'wake_agent'] });

    // makeTwoWay and removeUserLink telemetry (removeUserLink emits link: false only when a link existed).
    telemetry.mockClear();
    await removeUserLink('a', 'b');
    expect(telemetry).not.toHaveBeenCalled();
    await makeTwoWay('a', 'b');
    expect(telemetry).toHaveBeenCalledWith({ fromAgentId: 'a', toAgentId: 'b', disabledTools: ['send_file'], link: true });
    telemetry.mockClear();
    await removeUserLink('a', 'b');
    expect(telemetry).toHaveBeenCalledWith({ fromAgentId: 'a', toAgentId: 'b', disabledTools: ['send_file'], link: false });
  });

  it('notifies renderer for both local-sender and remote-sender store changes', async () => {
    stop();
    const notify = vi.fn();
    stop = startConnectionGrants({ notify });
    const far = { agentId: 'z', machineId: FAR };
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    await setConnectionTools(A, B, ['clear_agent']);
    expect(notify).toHaveBeenCalledWith('a', 'b', ['clear_agent']);
    notify.mockClear();
    await setConnectionTools(far, A, ['send_file']);
    expect(notify).toHaveBeenCalledWith(`z@${FAR}`, 'a', ['send_file']);
  });
});

describe('group project copy tool state, refuseUnappliedEnable, and queued host answers (#5096)', () => {
  let GP = '';
  let run = 0;
  beforeEach(() => { GP = `gp-copy-${++run}`; });

  const bindMember = (disabled: string[] = []) => {
    bindingManager.bind('a', { targetId: GP, targetKind: 'group-project', label: 'Group' });
    if (disabled.length > 0) bindingManager.setDisabledTools('a', GP, disabled);
  };

  it('refuses applyConnectionTools when unbound target is a group project', async () => {
    const membership = await import('./group-project-membership');
    vi.spyOn(membership, 'isGroupProject').mockResolvedValueOnce(true);
    await expect(applyConnectionTools('a', GP, ['post_bulletin'])).rejects.toThrow('no connection to the group project');
  });

  it('copyMemberToolState reports merged switches, waiting/unconfirmed/operationId, and fail-closed fallbacks', async () => {
    const membership = await import('./group-project-membership');
    // Unbound or non-group-project binding -> undefined
    expect(await copyMemberToolState('a', GP)).toBeUndefined();
    bindingManager.bind('a', { targetId: GP, targetKind: 'agent', label: 'WrongKind' });
    expect(await copyMemberToolState('a', GP)).toBeUndefined();
    bindingManager.unbind('a', GP);

    // Bind a second group-project first so memberBindingOf must match both targetKind and targetId.
    bindingManager.bind('a', { targetId: `${GP}-distractor`, targetKind: 'group-project', label: 'Distractor' });
    bindingManager.setDisabledTools('a', `${GP}-distractor`, ['delete_message']);
    bindMember(['read_bulletin']);
    // Non-copy group project -> undefined
    vi.spyOn(membership, 'isGroupProjectCopy').mockResolvedValueOnce(false);
    expect(await copyMemberToolState('a', GP)).toBeUndefined();

    // Unread-held tools are excluded from copyToolsOff (only real live tools remain).
    vi.spyOn(membership, 'isGroupProjectCopy').mockResolvedValue(true);
    vi.spyOn(membership, 'recordedMemberToolsOff').mockRejectedValueOnce(new Error('EIO'));
    holdCopyMemberTools(GP);
    await vi.waitFor(() => expect(toolsOf('a', GP)?.length).toBe(GROUP_PROJECT_TOOL_SUFFIXES.length));
    vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue([]);
    vi.spyOn(membership, 'memberToolsOffHere').mockResolvedValue([]);
    vi.spyOn(membership, 'unconfirmedMemberSwitches').mockResolvedValueOnce({ waiting: [], unconfirmed: [] });
    expect(await copyMemberToolState('a', GP)).toEqual({ disabledTools: ['read_bulletin'], keptOff: [] });
    // Release unread hold for remaining assertions
    holdCopyMemberTools(GP);
    await vi.waitFor(() => expect(toolsOf('a', GP)).toEqual(['read_bulletin']));

    // Copy with deduplicated merged switches and waiting-only operations
    vi.spyOn(membership, 'isGroupProjectCopy').mockResolvedValue(true);
    vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue(['read_bulletin', 'post_bulletin']);
    vi.spyOn(membership, 'memberToolsOffHere').mockResolvedValue(['post_bulletin', 'read_topic']);
    vi.spyOn(membership, 'unconfirmedMemberSwitches').mockResolvedValueOnce({ waiting: ['w1', 'w2'], unconfirmed: [] });
    expect(await copyMemberToolState('a', GP)).toEqual({
      disabledTools: ['read_bulletin', 'post_bulletin', 'read_topic'],
      keptOff: ['post_bulletin', 'read_topic'],
      waitingForHost: true,
      operationId: 'w2',
    });

    // Unconfirmed takes operationId precedence over waiting
    vi.spyOn(membership, 'unconfirmedMemberSwitches').mockResolvedValueOnce({ waiting: ['w1'], unconfirmed: ['u1', 'u2'] });
    expect(await copyMemberToolState('a', GP)).toEqual({
      disabledTools: ['read_bulletin', 'post_bulletin', 'read_topic'],
      keptOff: ['post_bulletin', 'read_topic'],
      waitingForHost: true,
      unconfirmed: true,
      operationId: 'u2',
    });

    // Unconfirmed-only (no waiting) omits waitingForHost
    vi.spyOn(membership, 'unconfirmedMemberSwitches').mockResolvedValueOnce({ waiting: [], unconfirmed: ['u1'] });
    expect(await copyMemberToolState('a', GP)).toEqual({
      disabledTools: ['read_bulletin', 'post_bulletin', 'read_topic'],
      keptOff: ['post_bulletin', 'read_topic'],
      unconfirmed: true,
      operationId: 'u1',
    });

    // Clean state omits waitingForHost, unconfirmed, operationId
    vi.spyOn(membership, 'unconfirmedMemberSwitches').mockResolvedValueOnce({ waiting: [], unconfirmed: [] });
    expect(await copyMemberToolState('a', GP)).toEqual({
      disabledTools: ['read_bulletin', 'post_bulletin', 'read_topic'],
      keptOff: ['post_bulletin', 'read_topic'],
    });

    // Unreadable copyToolsOff falls back to liveMemberTools; unreadable unconfirmedMemberSwitches sets unconfirmed: true without operationId
    vi.spyOn(membership, 'memberToolsOffHere').mockRejectedValueOnce(new Error('EIO'));
    vi.spyOn(membership, 'unconfirmedMemberSwitches').mockRejectedValueOnce(new Error('EIO'));
    expect(await copyMemberToolState('a', GP)).toEqual({
      disabledTools: ['read_bulletin'],
      keptOff: [],
      unconfirmed: true,
    });
  });

  it('refuseUnappliedEnable enforces turnOn allowlist, host capability, precondition ordering, and unreadable fail-closed', async () => {
    const membership = await import('./group-project-membership');
    bindMember(['read_bulletin', 'post_bulletin']);
    vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue(['read_bulletin', 'post_bulletin']);
    vi.spyOn(membership, 'memberToolsOffHere').mockResolvedValue([]);
    vi.spyOn(membership, 'savedMemberDisabledTools').mockResolvedValue(undefined);
    const record = vi.spyOn(membership, 'recordMemberDisabledTools').mockResolvedValue(undefined);
    const takes = vi.spyOn(membership, 'copyHostTakesSwitches').mockResolvedValue(false);

    // Turning nothing on (stricter or equal) is allowed even if copyHostTakesSwitches === false.
    await applyConnectionTools('a', GP, ['read_bulletin', 'post_bulletin', 'read_topic'], { refuseUnappliedEnable: true });
    expect(record).toHaveBeenCalledTimes(1);

    // Turning on a tool NOT named in turnOn (even alongside one that IS named) is refused!
    takes.mockResolvedValue(true);
    record.mockClear();
    await expect(applyConnectionTools('a', GP, ['read_topic'], {
      refuseUnappliedEnable: true,
      turnOn: ['read_bulletin'],
    })).rejects.toBeInstanceOf(MemberEnableUnavailableError);
    expect(record).not.toHaveBeenCalled();

    // Turning on named tools when host explicitly refuses switches (false) throws MemberEnableUnavailableError.
    takes.mockResolvedValue(false);
    await expect(applyConnectionTools('a', GP, ['post_bulletin', 'read_topic'], {
      refuseUnappliedEnable: true,
      turnOn: ['read_bulletin'],
    })).rejects.toBeInstanceOf(MemberEnableUnavailableError);
    expect(record).not.toHaveBeenCalled();

    // Turning on named tools when host capability is unknown (null) or true succeeds and forwards options.
    takes.mockResolvedValue(null);
    const author = { kind: 'user', machineId: 'm1' } as unknown as Parameters<typeof applyConnectionTools>[3]['author'];
    await applyConnectionTools('a', GP, ['post_bulletin', 'read_topic'], {
      refuseUnappliedEnable: true,
      turnOn: ['read_bulletin'],
      author,
    });
    const opts = record.mock.calls[0]?.[3];
    expect(opts).toMatchObject({ author, turnOn: ['read_bulletin'], connectionOff: ['read_bulletin', 'post_bulletin', 'read_topic'] });
    expect(opts?.refuseRemoval?.()).toBeInstanceOf(MemberEnableUnavailableError);

    // Unreadable state fails closed with MemberEnableUnavailableError.
    vi.spyOn(membership, 'recordedMemberToolsOff').mockRejectedValueOnce(new Error('corrupt'));
    await expect(applyConnectionTools('a', GP, [], {
      refuseUnappliedEnable: true,
      turnOn: ['post_bulletin', 'read_topic'],
    })).rejects.toBeInstanceOf(MemberEnableUnavailableError);

    // Precondition runs before refuseUnappliedEnable.
    await expect(applyConnectionTools('a', GP, [], {
      refuseUnappliedEnable: true,
      precondition: { prepare: async () => {}, check: () => { throw new Error('auth_failed'); } },
    })).rejects.toThrow('auth_failed');

    // Plain edit with no disabled tools and no options passes no 4th argument to recordMemberDisabledTools, and ignores savedMemberDisabledTools when restore is false.
    bindingManager.setDisabledTools('a', GP, []);
    const savedSpy = vi.spyOn(membership, 'savedMemberDisabledTools').mockResolvedValue(['delete_message']);
    record.mockClear();
    const queuedNotCalled = vi.fn();
    await applyConnectionTools('a', GP, [], { queuedAs: queuedNotCalled });
    expect(record).toHaveBeenCalledWith(GP, 'a', []);
    expect(queuedNotCalled).not.toHaveBeenCalled();

    // Restored wire with no saved record forwards { fill: true }.
    savedSpy.mockResolvedValueOnce(undefined);
    record.mockClear();
    await applyConnectionTools('a', GP, ['post_bulletin'], { restore: true });
    expect(record.mock.calls[0]?.[3]).toMatchObject({ fill: true });

    // Edit with turnOn (without refuseUnappliedEnable) forwards { turnOn }.
    record.mockClear();
    await applyConnectionTools('a', GP, [], { turnOn: ['post_bulletin'] });
    expect(record.mock.calls[0]?.[3]).toMatchObject({ turnOn: ['post_bulletin'] });

    // Remote write (precondition without restore) does NOT eagerly turn off tools on live binding before precondition fails.
    bindingManager.setDisabledTools('a', GP, []);
    await expect(applyConnectionTools('a', GP, ['delete_message'], {
      precondition: { prepare: async () => {}, check: () => { throw new Error('pre_fail'); } },
      queuedAs: queuedNotCalled,
    })).rejects.toThrow('pre_fail');
    expect(toolsOf('a', GP)).toBeUndefined();
    expect(queuedNotCalled).not.toHaveBeenCalled();

    // Restored wire with saved record + precondition skips recordMemberDisabledTools.
    savedSpy.mockResolvedValueOnce(['post_bulletin']);
    record.mockClear();
    const restoredRemote = await applyConnectionTools('a', GP, [], {
      restore: true,
      precondition: { prepare: async () => {}, check: () => {} },
    });
    expect(restoredRemote).toEqual(['post_bulletin']);
    expect(record).not.toHaveBeenCalled();
  });

  it('tracks queued host answers, settles overtaken writes, guards later edits, and unsubscribes when drained', async () => {
    const membership = await import('./group-project-membership');
    bindMember(['read_bulletin', 'post_bulletin', 'read_topic']);
    vi.spyOn(membership, 'isGroupProjectCopy').mockResolvedValue(true);
    vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue(['read_bulletin', 'post_bulletin', 'read_topic']);
    vi.spyOn(membership, 'memberToolsOffHere').mockResolvedValue([]);
    vi.spyOn(membership, 'unconfirmedMemberSwitches').mockResolvedValue({ waiting: [], unconfirmed: [] });

    let progressCb: (() => void) | null = null;
    const unwatch = vi.fn();
    const watchSpy = vi.spyOn(membership, 'onQueuedWriteProgress').mockImplementation((_gp, cb) => {
      progressCb = cb;
      return unwatch;
    });
    const answerSpy = vi.spyOn(membership, 'queuedMemberToolsAnswer').mockResolvedValue({ status: 'waiting' });
    const recordSpy = vi.spyOn(membership, 'recordMemberDisabledTools')
      .mockResolvedValueOnce({ queuedOperationId: 'op-1', turnsOn: ['read_bulletin'] })
      .mockResolvedValueOnce({ queuedOperationId: 'op-2', turnsOn: ['post_bulletin'] });

    const queuedIds: string[] = [];
    await applyConnectionTools('a', GP, ['post_bulletin', 'read_topic'], {
      turnOn: ['read_bulletin'],
      queuedAs: (id) => queuedIds.push(id),
    });
    expect(queuedIds).toEqual(['op-1']);
    expect(watchSpy).toHaveBeenCalledTimes(1);
    // Still waiting -> read_bulletin remains off, and copyMemberToolState sees waitingForHost via awaitingHost.
    expect(toolsOf('a', GP)).toEqual(['read_bulletin', 'post_bulletin', 'read_topic']);
    expect((await copyMemberToolState('a', GP))?.waitingForHost).toBe(true);

    // Second queued write reuses the existing host watch (still 1 subscription).
    await applyConnectionTools('a', GP, ['read_topic'], {
      turnOn: ['post_bulletin'],
      precondition: { prepare: async () => {}, check: () => {} },
      queuedAs: (id) => queuedIds.push(id),
    });
    expect(queuedIds).toEqual(['op-1', 'op-2']);
    expect(watchSpy).toHaveBeenCalledTimes(1);

    // Host applies op-1, but recorded still contains read_bulletin -> stays off, keeps watching, and excludes accepted from connectionOff.
    answerSpy.mockImplementation(async (_gp, _ag, opId) =>
      opId === 'op-1'
        ? { status: 'applied', recorded: ['read_bulletin', 'post_bulletin', 'read_topic'] }
        : { status: 'waiting' },
    );
    progressCb?.();
    await vi.waitFor(() => expect(answerSpy).toHaveBeenCalledWith(GP, 'a', 'op-2'));
    expect(toolsOf('a', GP)).toEqual(['read_bulletin', 'post_bulletin', 'read_topic']);
    expect(unwatch).not.toHaveBeenCalled();

    // An unchanged write while op-2 is waiting keeps op-2's wanted tools held off and sees connectionOff without accepted read_bulletin.
    recordSpy.mockResolvedValueOnce({ unchanged: true, turnsOn: [] });
    await applyConnectionTools('a', GP, [], {});
    expect(recordSpy.mock.calls[2]?.[3]?.connectionOff).toEqual(['post_bulletin', 'read_topic']);
    expect(toolsOf('a', GP)).toContain('read_topic');

    // A non-unchanged direct write (written = undefined) clears op-2's wanted hold when saved directly.
    // Re-add op-2's tools to live binding first and verify op-2 settling both op-1 (with accepted) and op-2 when recorded is undefined vs caught up.
    answerSpy.mockImplementation(async (_gp, _ag, opId) =>
      opId === 'op-2' ? { status: 'applied', recorded: undefined } : { status: 'waiting' },
    );
    progressCb?.();
    await vi.waitFor(() => expect(answerSpy).toHaveBeenCalledWith(GP, 'a', 'op-2'));
    expect(toolsOf('a', GP)).toContain('post_bulletin');
    expect(unwatch).not.toHaveBeenCalled();

    // Now op-2 is applied with recorded: ['read_topic'] -> settles BOTH op-1 (overtaken) and op-2, turns on read_bulletin & post_bulletin, unsubscribes!
    answerSpy.mockImplementation(async (_gp, _ag, opId) =>
      opId === 'op-2' ? { status: 'applied', recorded: ['read_topic'] } : { status: 'waiting' },
    );
    progressCb?.();
    await vi.waitFor(() => expect(toolsOf('a', GP)).toEqual(['read_topic']));
    await vi.waitFor(() => expect(unwatch).toHaveBeenCalledTimes(1));
    expect((await copyMemberToolState('a', GP))?.waitingForHost).toBeUndefined();
  });

  it('leaves live binding unchanged on refused host answer, respects later queued wanted tools, and applies partial turnsOn accurately', async () => {
    const membership = await import('./group-project-membership');
    bindMember(['read_bulletin', 'post_bulletin']);
    vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue(['read_bulletin', 'post_bulletin']);
    vi.spyOn(membership, 'memberToolsOffHere').mockResolvedValue([]);

    let progressCb: (() => void) | null = null;
    const unwatch = vi.fn();
    vi.spyOn(membership, 'onQueuedWriteProgress').mockImplementation((_gp, cb) => {
      progressCb = cb;
      return unwatch;
    });
    const answerSpy = vi.spyOn(membership, 'queuedMemberToolsAnswer').mockResolvedValue({ status: 'waiting' });
    const recordSpy = vi.spyOn(membership, 'recordMemberDisabledTools')
      .mockResolvedValueOnce({ queuedOperationId: 'op-refuse', turnsOn: ['read_bulletin'] });

    await applyConnectionTools('a', GP, ['post_bulletin'], { turnOn: ['read_bulletin'] });
    answerSpy.mockResolvedValueOnce({ status: 'dropped' });
    progressCb?.();
    await vi.waitFor(() => expect(unwatch).toHaveBeenCalledTimes(1));
    expect(toolsOf('a', GP)).toEqual(['read_bulletin', 'post_bulletin']);

    // Partial turnsOn via direct write keeps unmentioned live tools AND unmentioned recorded tools off, while non-turnsOn write replaces with exact tools.
    bindingManager.setDisabledTools('a', GP, ['read_bulletin', 'delete_message']);
    vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue(['read_bulletin', 'post_bulletin']);
    recordSpy.mockResolvedValueOnce({ turnsOn: ['read_bulletin'] });
    await applyConnectionTools('a', GP, [], { turnOn: ['read_bulletin'] });
    expect([...(toolsOf('a', GP) ?? [])].sort()).toEqual(['delete_message', 'post_bulletin']);

    // Direct write with turnsOn: undefined does NOT keep recorded tools off (only memberToolsOffHere).
    recordSpy.mockResolvedValueOnce(undefined);
    await applyConnectionTools('a', GP, ['read_topic']);
    expect(toolsOf('a', GP)).toEqual(['read_topic']);

    // Unread-held tools are released even on a partial turnsOn write.
    vi.spyOn(membership, 'recordedMemberToolsOff').mockRejectedValueOnce(new Error('EIO'));
    holdCopyMemberTools(GP);
    await vi.waitFor(() => expect(toolsOf('a', GP)?.length).toBe(GROUP_PROJECT_TOOL_SUFFIXES.length));
    vi.spyOn(membership, 'recordedMemberToolsOff').mockResolvedValue([]);
    recordSpy.mockResolvedValueOnce({ turnsOn: ['read_topic'] });
    await applyConnectionTools('a', GP, [], { turnOn: ['read_topic'] });
    expect(toolsOf('a', GP)).toBeUndefined();

    // Unmanaged remote write (no atomicCommitted) rechecks precondition after async lookup and before applying.
    let checks = 0;
    recordSpy.mockResolvedValueOnce(undefined);
    await expect(applyConnectionTools('a', GP, [], {
      precondition: {
        prepare: async () => {},
        check: () => { if (++checks >= 3) throw new Error('revoked_late'); },
      },
    })).rejects.toThrow('revoked_late');
    expect(checks).toBe(3);

    // holdCopyMemberTools scoped to one GP does not disturb another GP or agent binding.
    const otherGp = `${GP}-other`;
    bindingManager.bind('a', { targetId: otherGp, targetKind: 'group-project', label: 'Other' });
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    vi.spyOn(membership, 'recordedMemberToolsOff').mockImplementation(async (gp) => (gp === GP ? ['read_topic'] : ['delete_message']));
    holdCopyMemberTools(GP);
    await vi.waitFor(() => expect(toolsOf('a', GP)).toContain('read_topic'));
    expect(toolsOf('a', otherGp)).toBeUndefined();
    expect(toolsOf('a', 'b')).toBeUndefined();
  });
});

describe('Dispatcher direction cleanup, migration edges, cross-machine errors, quick agents, and debounced rebuilds', () => {
  const SELF = Array(16).fill('aa').join(':');
  const FAR = Array(16).fill('bb').join(':');
  const far = { agentId: 'z', machineId: FAR };

  it('forgetDispatcherDirection removes unbound dispatcher entries, resets bound ones to defaults, and leaves user/linked entries alone', async () => {
    // 1. Dispatcher-set entry with no binding -> removed
    await setConnectionDirections([{ from: A, to: B, disabledTools: ['send_file'], enabledTools: [] }], () => {});
    expect(getConnectionDirection(A, B)?.setBy).toBe('dispatcher');
    await forgetDispatcherDirection('a', 'b');
    expect(getConnectionDirection(A, B)).toBeUndefined();

    // 2. Dispatcher-set entry with another live binding still present -> reset to NEW_CONNECTION_SWITCHES and user-owned
    await setConnectionDirections([{ from: A, to: B, disabledTools: ['send_file'], enabledTools: [] }], () => {});
    bindingManager.bind('a', { targetId: 'b', targetKind: 'agent', label: 'beta' });
    await forgetDispatcherDirection('a', 'b');
    expect(getConnectionDirection(A, B)).toMatchObject({
      disabledTools: ['clear_agent', 'compact_agent'],
      enabledTools: ['wake_agent'],
    });
    expect(getConnectionDirection(A, B)?.setBy).toBeUndefined();

    // 3. User-owned entry, link, or cardLink is untouched
    await setConnectionTools(A, B, ['send_message']);
    await forgetDispatcherDirection('a', 'b');
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['send_message']);

    await removeConnectionDirections('a');
    await putConnectionDirection({
      from: A, to: B, disabledTools: ['send_file'], setBy: 'dispatcher',
      link: { createdAt: '2026-01-01T00:00:00.000Z' }, updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await forgetDispatcherDirection('a', 'b');
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['send_file']);

    await removeConnectionDirections('a');
    await putConnectionDirection({
      from: A, to: B, disabledTools: ['send_file'], setBy: 'dispatcher',
      cardLink: { createdAt: '2026-01-01T00:00:00.000Z' }, updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await forgetDispatcherDirection('a', 'b');
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['send_file']);

    // 4. Wiring: markBindingRemovedByUser triggers forgetDispatcherDirection automatically
    await removeConnectionDirections('a');
    bindingManager.unbind('a', 'b');
    await setConnectionDirections([{ from: A, to: B, disabledTools: ['send_file'], enabledTools: [] }], () => {});
    markBindingRemovedByUser('a', 'b');
    await vi.waitFor(() => expect(getConnectionDirection(A, B)).toBeUndefined());
  });

  it('runConnectionPass logs deferral once per marker and migrateAutomaticConnectionTools deduplicates sources and skips empty/remote entries', async () => {
    let broken = true;
    const u1 = registerPersistedBindingSource({
      id: 'fail-src',
      collect: async () => { if (broken) throw new Error('EACCES'); return []; },
    });
    const u2 = registerPersistedBindingSource({
      id: 'src-first',
      collect: async () => [
        { agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'b', disabledTools: ['send_file'], enabledTools: [], startingTools: true },
        { agentId: 'a', targetId: 'h', targetKind: 'agent', label: 'h', disabledTools: [], enabledTools: ['wake_agent'], startingTools: true },
        { agentId: 'a', targetId: `z@${FAR}`, targetKind: 'agent', label: 'z', disabledTools: ['clear_agent'], enabledTools: [], startingTools: true },
      ],
    });
    const u3 = registerPersistedBindingSource({
      id: 'src-second',
      collect: async () => [
        { agentId: 'a', targetId: 'b', targetKind: 'agent', label: 'b', disabledTools: ['clear_agent'], enabledTools: ['wake_agent'], startingTools: true },
      ],
    });
    try {
      const marker = 'test-pass-defer-once';
      await _forgetConnectionMigrationForTesting(marker);
      vi.mocked(appLog).mockClear();
      expect(await runConnectionPass(marker, { waits: 'Pass waits', done: 'Pass done', counted: 'items' }, () => [])).toBe('deferred');
      expect(await runConnectionPass(marker, { waits: 'Pass waits', done: 'Pass done', counted: 'items' }, () => [])).toBe('deferred');
      expect(vi.mocked(appLog).mock.calls.filter(([, level, msg]) => level === 'info' && String(msg).includes('Pass waits'))).toHaveLength(1);

      broken = false;
      await rebuildPersistedBindings();
      expect(await migrateAutomaticConnectionTools(['src-first', 'src-second'])).toBe('done');
      // First source wins on duplicate (a->b) and omits enabledTools when empty; empty disabledTools (a->h) and remote (a->z@FAR) are skipped.
      expect(getConnectionDirection(A, B)).toMatchObject({ disabledTools: ['send_file'] });
      expect(getConnectionDirection(A, B)?.enabledTools).toBeUndefined();
      expect(listConnectionDirections('a')).toHaveLength(1);
    } finally {
      u1(); u2(); u3();
    }
  });

  it('validates local-address errors, source-removal fencing/recovery, cardLink/agentLinks edits, and batch forgetConnectionAgents', async () => {
    await expect(setToolsAcrossMachines('a', 'b', true, [])).rejects.toThrow('this computer');
    await expect(setToolsAcrossMachines('a', `b@${SELF}`, true, [])).rejects.toThrow('this computer');
    await expect(removeSourceAcrossMachines('a', 'b', 'user_link')).rejects.toThrow('this computer');

    // setToolsAcrossMachines works on cardLink-only and agentLinks-only directions
    const at = '2026-01-01T00:00:00.000Z';
    await putConnectionDirection({ from: A, to: far, disabledTools: [], cardLink: { createdAt: at }, updatedAt: at });
    await setToolsAcrossMachines('a', `z@${FAR}`, true, ['send_file']);
    expect(deniedConnectionTools(A, far)).toEqual(['send_file']);

    // One-way connectAcrossMachines does not create reverse link, does not overwrite remembered name when omitted, and does not clear reverse tombstones.
    await connectAcrossMachines('a', `z@${FAR}`, { name: 'Zed' });
    await putConnectionDirection({
      from: far, to: A, disabledTools: [],
      agentLinks: [{ agentId: 'm', machineId: FAR, createdAt: at, removedAt: at, removedByUser: true }], updatedAt: at,
    });
    await removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link');
    await connectAcrossMachines('a', `z@${FAR}`);
    expect(getConnectionDirection(far, A)?.link).toBeUndefined();
    expect(getConnectionDirection(far, A)?.agentLinks?.[0].removedByUser).toBe(true);
    expect(bindingManager.getBindingsForAgent('a').find((b) => b.targetId === `z@${FAR}`)?.targetName).toBe('Zed');

    // tool_link removal marks NETWORK_AGENT_CONNECTION_SOURCE_ID removed by user (user_link does NOT); connectAcrossMachines twoWay clears both directions & reverse tombstones.
    await removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link');
    expect(isSourceRemovedByUser(NETWORK_AGENT_CONNECTION_SOURCE_ID, 'a', `z@${FAR}`)).toBe(false);
    await removeConnectionDirections('a');
    await putConnectionDirection({ from: A, to: far, disabledTools: [], agentLinks: [{ agentId: 'm', machineId: FAR, createdAt: at }], updatedAt: at });
    await putConnectionDirection({ from: far, to: A, disabledTools: [], agentLinks: [{ agentId: 'm', machineId: FAR, createdAt: at }], updatedAt: at });
    await removeSourceAcrossMachines('a', `z@${FAR}`, 'tool_link');
    expect(isSourceRemovedByUser(NETWORK_AGENT_CONNECTION_SOURCE_ID, 'a', `z@${FAR}`)).toBe(true);
    expect(isSourceRemovedByUser(NETWORK_AGENT_CONNECTION_SOURCE_ID, `z@${FAR}`, 'a')).toBe(true);
    await connectAcrossMachines('a', `z@${FAR}`, { twoWay: true });
    expect(isSourceRemovedByUser(NETWORK_AGENT_CONNECTION_SOURCE_ID, 'a', `z@${FAR}`)).toBe(false);
    expect(isSourceRemovedByUser(NETWORK_AGENT_CONNECTION_SOURCE_ID, `z@${FAR}`, 'a')).toBe(false);
    expect(getConnectionDirection(far, A)?.agentLinks?.[0].removedByUser).toBeUndefined();

    // Partial write failure in removeSourceAcrossMachines still rebuilds persisted bindings when wroteAny is true, and not when 1st dir fails.
    const persistedMod = await import('./persisted-bindings');
    const rebuildSpy = vi.spyOn(persistedMod, 'rebuildPersistedBindings');
    await expect(removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link', {
      prepare: async () => {},
      check: () => { throw new Error('first_dir_denied'); },
    })).rejects.toThrow('first_dir_denied');
    expect(rebuildSpy).not.toHaveBeenCalled();

    let committedDirs = 0;
    await expect(removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link', {
      prepare: async () => {},
      check: () => { if (committedDirs >= 1) throw new Error('second_dir_denied'); },
      atomicCommitted: () => { committedDirs++; },
    })).rejects.toThrow('second_dir_denied');
    expect(rebuildSpy).toHaveBeenCalled();
    rebuildSpy.mockRestore();
    expect(getConnectionDirection(A, far)?.link).toBeUndefined();
    expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === `z@${FAR}`)).toBe(false);

    // Clean A<->far and removal fence before testing removedByUser fencing guards (no lingering cardLink/agentLinks).
    await removeConnectionDirections('a');
    clearBindingRemovedByUser('a', `z@${FAR}`);
    await connectAcrossMachines('a', `z@${FAR}`);
    const unregFail = registerPersistedBindingSource({ id: 'broken-check', collect: async () => { throw new Error('EIO'); } });
    try {
      await removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link');
      expect(getConnectionDirection(A, far)?.removedByUser).toBeUndefined();
      expect(isBindingRemovedByUser('a', `z@${FAR}`)).toBe(false);
    } finally {
      unregFail();
    }

    // When another persisted source still holds the pair, removeSourceAcrossMachines does not fence it.
    await connectAcrossMachines('a', `z@${FAR}`);
    const unregOther = registerPersistedBindingSource({
      id: 'canvas-hold',
      collect: async () => [{ agentId: 'a', targetId: `z@${FAR}`, targetKind: 'agent', label: 'Z' }],
    });
    try {
      await removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link');
      expect(getConnectionDirection(A, far)?.removedByUser).toBeUndefined();
      expect(isBindingRemovedByUser('a', `z@${FAR}`)).toBe(false);
    } finally {
      unregOther();
    }

    // When no other source holds the pair, removing the last user_link fences it.
    await connectAcrossMachines('a', `z@${FAR}`);
    await removeSourceAcrossMachines('a', `z@${FAR}`, 'user_link');
    expect(getConnectionDirection(A, far)?.removedByUser).toBe(true);
    expect(isBindingRemovedByUser('a', `z@${FAR}`)).toBe(true);

    // Remote sync writing a new link with to.machineId triggers automatic persisted-binding rebuild via onConnectionGrantsChanged.
    await removeConnectionDirections('a');
    clearBindingRemovedByUser('a', `z@${FAR}`);
    bindingManager._resetForTesting?.();
    await putConnectionDirection({ from: A, to: far, disabledTools: [], link: { createdAt: at }, updatedAt: at });
    await vi.waitFor(() => expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === `z@${FAR}`)).toBe(true));

    // networkConnectionSource skips unknown/deleted from agents and omits disabledTools on everything-on bindings.
    await putConnectionDirection({ from: { agentId: 'unknown-from' }, to: far, disabledTools: [], link: { createdAt: at }, updatedAt: at });
    await rebuildPersistedBindings();
    expect(bindingManager.getBindingsForAgent('unknown-from')).toEqual([]);
    expect(bindingManager.getBindingsForAgent('a').find((b) => b.targetId === `z@${FAR}`)?.disabledTools).toBeUndefined();

    // forgetConnectionAgents clears remote cardLink, agentLinks (byUser: false), and link while dropping local directions and leaving remote agents sharing the same bare id untouched.
    const remoteSameName = { agentId: 'a', machineId: FAR };
    await putConnectionDirection({
      from: remoteSameName, to: { agentId: 'h' }, disabledTools: [], link: { createdAt: at }, updatedAt: at,
    });
    await putConnectionDirection({
      from: A, to: far, disabledTools: [],
      link: { createdAt: at }, cardLink: { createdAt: at },
      agentLinks: [{ agentId: 'maker', machineId: FAR, createdAt: at }],
      updatedAt: at,
    });
    await setConnectionTools(A, B, ['clear_agent']);
    await setConnectionTools({ agentId: 'h' }, { agentId: 'disp' }, ['send_file']);
    await forgetConnectionAgents(['a', 'b']);
    expect(getConnectionDirection(A, far)?.link).toBeUndefined();
    expect(getConnectionDirection(A, far)?.cardLink).toBeUndefined();
    expect(getConnectionDirection(A, far)?.agentLinks?.[0].removedAt).toEqual(expect.any(String));
    expect(getConnectionDirection(A, far)?.agentLinks?.[0].removedByUser).toBeUndefined();
    expect(getConnectionDirection(A, B)).toBeUndefined();
    expect(getConnectionDirection({ agentId: 'h' }, { agentId: 'disp' })?.disabledTools).toEqual(['send_file']);
    expect(getConnectionDirection(remoteSameName, { agentId: 'h' })?.link).toBeDefined();
    await removeConnectionDirections('unknown-from');
  });

  it('resolves dispatcher/chat names, excludes disposed agents, ignores unrelated removals in makeTwoWay, tracks quick endpoints, and debounces config rebuilds', async () => {
    state.dispatcherConfig = { id: 'disp-ctrl', name: 'Dispatcher' };
    state.dispatcherChatConfig = { id: 'disp-chat', name: 'Dispatcher Chat' };
    state.durableConfigs = [
      { id: 'a', name: 'alpha' },
      { id: 'b', name: 'beta' },
      { id: 'disposed-ag', name: 'Old', disposedAt: '2026-01-01T00:00:00.000Z' },
    ];
    await makeTwoWay('disp-ctrl', 'disp-chat');
    await makeTwoWay('a', 'disposed-ag');
    expect(bindingManager.getBindingsForAgent('disp-ctrl').find((b) => b.targetId === 'disp-chat')).toMatchObject({
      label: 'Dispatcher Chat',
      agentName: 'Dispatcher',
      targetName: 'Dispatcher Chat',
    });
    // Disposed agent is never bound by userConnectionSource.
    expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === 'disposed-ag')).toBe(false);

    // Untracking a non-quick agent does not forget its connection directions.
    await setConnectionTools(A, B, ['clear_agent']);
    const storeMod = await import('./connection-grants-store');
    const removeDirsSpy = vi.spyOn(storeMod, 'removeConnectionDirections');
    agentRegistry.register('a', { projectPath: '/p', runtime: 'pty', orchestrator: 'claude-code' });
    agentRegistry.untrack('a');
    expect(removeDirsSpy).not.toHaveBeenCalled();
    expect(getConnectionDirection(A, B)?.disabledTools).toEqual(['clear_agent']);
    removeDirsSpy.mockRestore();

    // makeTwoWay ignores an unrelated removal fired during persistence.
    const promo = makeTwoWay('a', 'b');
    queueMicrotask(() => markBindingRemovedByUser('a', 'z'));
    await expect(promo).resolves.toBeUndefined();
    expect(bindingManager.getBindingsForAgent('a').some((b) => b.targetId === 'b')).toBe(true);

    // Quick agent endpoint bound via networkConnectionSource and forgotten when untracked from agentRegistry.
    const at = '2026-01-01T00:00:00.000Z';
    const kindSpy = vi.spyOn(mcpCallGate, 'mcpCallerKind').mockImplementation((id) => (id === 'q1' ? 'quick' : undefined));
    agentRegistry.register('q1', { projectPath: '/p', runtime: 'pty', orchestrator: 'claude-code' });
    try {
      await putConnectionDirection({
        from: { agentId: 'q1' }, to: far, disabledTools: [],
        agentLinks: [{ agentId: 'maker', machineId: FAR, createdAt: at }], updatedAt: at,
      });
      await rebuildPersistedBindings();
      expect(bindingManager.getBindingsForAgent('q1').some((b) => b.targetId === `z@${FAR}`)).toBe(true);
      agentRegistry.untrack('q1');
      await vi.waitFor(() => expect(getConnectionDirection({ agentId: 'q1' }, far)?.agentLinks?.[0].removedAt).toEqual(expect.any(String)));
    } finally {
      agentRegistry.untrack('q1');
      kindSpy.mockRestore();
    }

    // Debounced config-change listener rebuilds for link/cardLink/agentLinks (not unlinked entries), coalesces rapid fires, and cancels on stop().
    await removeConnectionDirections(['a', 'b', 'disp-ctrl', 'disp-chat', 'q1']);
    await setConnectionTools(A, B, ['clear_agent']); // unlinked direction only
    bindingManager._resetForTesting?.();
    const probeCollect = vi.fn(async () => [] as PersistedBinding[]);
    const unregProbe = registerPersistedBindingSource({ id: 'debounce-probe', collect: probeCollect });
    vi.useFakeTimers();
    try {
      // With only an unlinked direction (no link/cardLink/agentLinks), firing config listeners schedules nothing.
      for (const cb of state.agentConfigListeners) cb();
      await vi.advanceTimersByTimeAsync(150);
      expect(probeCollect).not.toHaveBeenCalled();

      // With a cardLink-only direction, firing config listeners schedules a rebuild.
      await removeConnectionDirections('a');
      await putConnectionDirection({ from: A, to: B, disabledTools: [], cardLink: { createdAt: at }, updatedAt: at });
      for (const cb of state.agentConfigListeners) cb();
      await vi.advanceTimersByTimeAsync(120);
      expect(probeCollect).toHaveBeenCalledTimes(1);

      // With an agentLinks-only direction, rapid fires coalesce and rebuild once after 100ms.
      probeCollect.mockClear();
      await removeConnectionDirections('a');
      await putConnectionDirection({ from: A, to: B, disabledTools: [], agentLinks: [{ agentId: 'maker', machineId: FAR, createdAt: at }], updatedAt: at });
      for (const cb of state.agentConfigListeners) cb();
      await vi.advanceTimersByTimeAsync(50);
      for (const cb of state.projectListeners) cb();
      await vi.advanceTimersByTimeAsync(60);
      expect(probeCollect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(50);
      expect(probeCollect).toHaveBeenCalledTimes(1);

      // Stopping while a debounce timer is pending cancels it so even still-registered sources do not run.
      probeCollect.mockClear();
      for (const cb of state.agentConfigListeners) cb();
      stop();
      await vi.advanceTimersByTimeAsync(200);
      expect(probeCollect).not.toHaveBeenCalled();
    } finally {
      unregProbe();
      vi.useRealTimers();
    }
  });
});
