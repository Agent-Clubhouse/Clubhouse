import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { localDirectionTools, localToolsFromAllow } from '../../shared/connection-grants';

const state = vi.hoisted(() => ({ base: '', registry: 0, config: 0, binding: 0, sources: 'original',
  kinds: ['card_link', 'helper'] as string[], parent: true, duplicate: false, group: false, liveDisabled: [] as string[], liveEnabled: [] as string[] }));
vi.mock('electron', () => ({ app: { getPath: () => state.base } }));
vi.mock('./project-store', () => ({
  projectRegistryMutationState: () => ({ generation: state.registry, pending: false }),
  peekProjectsChecked: async () => ({ readable: true, projects: [{ id: 'p', path: path.join(state.base, 'project') }] }),
}));
vi.mock('./agent-config', () => ({ agentConfigGeneration: () => state.config,
  peekDurableConfigsChecked: async () => ({ readable: true, agents: [
    { id: 'a', name: 'One', kind: 'durable' }, { id: 'b', name: 'Two', kind: 'durable', ...(state.parent && { parentAgentId: 'a' }) },
    { id: 'c', name: 'Three', kind: 'durable' }, ...(state.duplicate ? [{ id: 'a', name: 'Duplicate', kind: 'durable' }] : []),
  ] }),
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getVersion: () => state.binding, getBindingsForAgent: () => [
  { targetId: 'b', targetKind: 'agent', disabledTools: state.liveDisabled, enabledTools: state.liveEnabled },
] } }));
vi.mock('./persisted-bindings', () => ({ getConnectionGuidanceSourceVersion: () => state.sources }));
vi.mock('./connection-sources', () => ({ listConnectionSources: async () => ({ unreadable: [], pairs: [{ agentId: 'a', targetId: 'b', bound: true,
  sources: state.kinds.map(kind => ({ kind, sourceId: kind })) }] }) }));
vi.mock('./dispatcher-federation-policy', () => ({ assertEditableConnection: vi.fn(), federationDirection: () => undefined }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./connection-card', async () => {
  const store = await import('./connection-grants-store');
  return {
    addCardConnection: vi.fn(async (request, fence) => {
      await store.linkCardDirections([{ from: { agentId: request.agentId }, to: { agentId: request.targetId }, ...localToolsFromAllow(request.allow) },
        ...(request.twoWay ? [{ from: { agentId: request.targetId }, to: { agentId: request.agentId }, ...localToolsFromAllow(request.allowBack) }] : [])], fence);
      fence.check();
    }),
    removeCardConnection: vi.fn(async (from, to, fence) => {
      await store.removeCardDirection({ agentId: from }, { agentId: to }, fence); fence.check();
      state.kinds = state.kinds.filter(kind => kind !== 'card_link'); state.binding++; state.sources = 'after-personal-removal';
    }),
  };
});
vi.mock('./connection-grants', async () => {
  const store = await import('./connection-grants-store');
  return {
    readLocalDirectionTools: (from: string, to: string) => localDirectionTools(store.getConnectionDirection({ agentId: from }, { agentId: to })),
    removeUserLink: vi.fn(async (from, to, fence) => {
      await store.setConnectionLink({ agentId: from }, { agentId: to }, false, [], fence); fence.check();
    }),
  };
});

import { HostRelationshipDependencies } from './remote-relationships-host';
import { RemoteRelationships, RelationshipError } from './remote-relationships';
import { getConnectionDirection, linkCardDirections, removeConnectionDirection, setConnectionLink, setConnectionTools } from './connection-grants-store';
import { resetAllSettingsStoresForTests } from './settings-store';
import { removeCardConnection } from './connection-card';
import { removeUserLink } from './connection-grants';
import type { RelationshipAction } from '../../shared/remote-relationships';

const selection = { projectId: 'p', agentId: 'a' };
const from = { agentId: 'a' }, to = { agentId: 'b' };
let service: RemoteRelationships;
let authorized: boolean;
const current = () => { if (!authorized) throw new RelationshipError('original_pairing_retired', 403); };
beforeEach(async () => {
  state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'relationship-host-fixture-'));
  state.registry = state.config = state.binding = 0; state.sources = 'original'; state.kinds = ['card_link', 'helper']; state.parent = true; state.duplicate = false;
  state.liveDisabled = []; state.liveEnabled = [];
  authorized = true; resetAllSettingsStoresForTests();
  await linkCardDirections([{ from, to, ...localToolsFromAllow(['get_status']) }]);
  service = new RemoteRelationships(new HostRelationshipDependencies());
});
afterEach(() => { vi.restoreAllMocks(); resetAllSettingsStoresForTests(); removeTestTempDirSync(state.base); });
async function ticket(action: RelationshipAction) {
  const view = await service.read('original-pairing', selection, current);
  return service.admit('original-pairing', selection, view.readToken, action, current);
}

describe('host adapter through actual temporary connection-grants writes', () => {
  it('preserves helper ownership while removing only the actual personal card source', async () => {
    const view = await service.read('original-pairing', selection, current);
    expect(view.directions[0]).toMatchObject({ sources: ['card_link', 'helper'], editableWake: false, removable: ['card_link'] });
    const intent = await ticket({ kind: 'remove-source', fromId: 'a', toId: 'b', source: 'card_link' });
    expect(await service.submit('original-pairing', intent, current)).toEqual({ state: 'completed', changed: true });
    expect(removeCardConnection).toHaveBeenCalledOnce(); expect(removeUserLink).not.toHaveBeenCalled();
    expect(getConnectionDirection(from, to)?.cardLink).toBeUndefined();
    expect((await service.read('original-pairing', selection, current)).directions[0].sources).toEqual(['helper']);
  });
  it.each(['pairing', 'target', 'registry', 'source'] as const)('refuses %s retirement after temp-file awaits and before replacing saved direction', async change => {
    const intent = await ticket({ kind: 'set-tools', fromId: 'a', toId: 'b', allow: ['get_status', 'send_message'] });
    const before = fs.readFileSync(path.join(state.base, 'connection-grants.json'), 'utf8');
    const open = fs.promises.open.bind(fs.promises);
    vi.spyOn(fs.promises, 'open').mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const sync = handle.sync.bind(handle);
      vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
        await sync();
        if (change === 'pairing') authorized = false;
        if (change === 'target') state.config++;
        if (change === 'registry') state.registry++;
        if (change === 'source') state.sources = 'replaced-source';
      });
      return handle;
    });
    if (change === 'pairing') await expect(service.submit('original-pairing', intent, current)).rejects.toMatchObject({ code: 'original_pairing_retired' });
    else expect(await service.submit('original-pairing', intent, current)).toEqual({ state: 'unknown' });
    expect(fs.readFileSync(path.join(state.base, 'connection-grants.json'), 'utf8')).toBe(before);
  });
  it('removes only the user source and keeps the personal card and helper relationship', async () => {
    await setConnectionLink(from, to, true);
    state.kinds = ['user_link', 'card_link', 'helper'];
    const intent = await ticket({ kind: 'remove-source', fromId: 'a', toId: 'b', source: 'user_link' });
    expect(await service.submit('original-pairing', intent, current)).toEqual({ state: 'completed', changed: true });
    expect(removeUserLink).toHaveBeenCalledOnce(); expect(removeCardConnection).not.toHaveBeenCalled();
    expect(getConnectionDirection(from, to)?.cardLink).toEqual({ createdAt: expect.any(String) });
    expect(getConnectionDirection(from, to)?.link).toBeUndefined();
  });
  it('writes reviewed tools without changing personal or inherited ownership', async () => {
    const intent = await ticket({ kind: 'set-tools', fromId: 'a', toId: 'b', allow: ['get_status', 'send_message'] });
    expect(await service.submit('original-pairing', intent, current)).toEqual({ state: 'completed', changed: true });
    expect(getConnectionDirection(from, to)?.cardLink).toEqual({ createdAt: expect.any(String) });
    expect(localDirectionTools(getConnectionDirection(from, to)).allowed).toEqual(['get_status', 'send_message']);
    expect(state.kinds).toEqual(['card_link', 'helper']);
  });
  it.each(['saved', 'source'] as const)('preserves unknown %s switches while changing the reviewed known tools', async location => {
    if (location === 'saved') await setConnectionTools(from, to, ['future_denied', ...localToolsFromAllow(['get_status']).disabledTools], ['future_enabled']);
    else {
      await removeConnectionDirection(from, to); state.kinds = ['helper'];
      state.liveDisabled = ['future_denied']; state.liveEnabled = ['future_enabled'];
    }
    const intent = await ticket({ kind: 'set-tools', fromId: 'a', toId: 'b', allow: ['get_status', 'send_message'] });
    expect(await service.submit('original-pairing', intent, current)).toEqual({ state: 'completed', changed: true });
    expect(getConnectionDirection(from, to)?.disabledTools).toContain('future_denied');
    expect(getConnectionDirection(from, to)?.enabledTools).toContain('future_enabled');
    expect(localDirectionTools(getConnectionDirection(from, to)).allowed).toEqual(['get_status', 'send_message']);
  });
  it('keeps a saved enabled-list absence from adopting unknown live source switches', async () => {
    state.liveEnabled = ['future_enabled'];
    const intent = await ticket({ kind: 'set-tools', fromId: 'a', toId: 'b', allow: ['get_status', 'send_message'] });
    expect(await service.submit('original-pairing', intent, current)).toEqual({ state: 'completed', changed: true });
    expect(getConnectionDirection(from, to)?.enabledTools).toBeUndefined();
  });
  it('adds both reviewed personal directions for another ordinary host agent', async () => {
    const intent = await ticket({ kind: 'connect', targetId: 'c', twoWay: true, allow: ['get_status'], allowBack: ['send_message'] });
    expect(await service.submit('original-pairing', intent, current)).toEqual({ state: 'completed', changed: true });
    expect(getConnectionDirection(from, { agentId: 'c' })?.cardLink).toEqual({ createdAt: expect.any(String) });
    expect(localDirectionTools(getConnectionDirection(from, { agentId: 'c' })).allowed).toEqual(['get_status']);
    expect(getConnectionDirection({ agentId: 'c' }, from)?.cardLink).toEqual({ createdAt: expect.any(String) });
    expect(localDirectionTools(getConnectionDirection({ agentId: 'c' }, from)).allowed).toEqual(['send_message']);
    expect(getConnectionDirection(from, to)?.cardLink).toEqual({ createdAt: expect.any(String) });
  });
  it.each([false, true])('Connect carries each tool-only direction unknown switches through the host fence, twoWay=%s', async twoWay => {
    const candidate = { agentId: 'c' };
    await setConnectionTools(from, candidate, ['send_message', 'future_denied_forward'], ['future_allowed_forward']);
    await setConnectionTools(candidate, from, ['get_status', 'future_denied_reverse'], ['wake_agent', 'future_allowed_reverse']);
    const opposite = structuredClone(getConnectionDirection(candidate, from));
    const unrelated = structuredClone(getConnectionDirection(from, to));
    const intent = await ticket({ kind: 'connect', targetId: 'c', twoWay, allow: ['get_status', 'wake_agent'], allowBack: twoWay ? ['send_message'] : [] });
    expect(await service.submit('original-pairing', intent, current)).toEqual({ state: 'completed', changed: true });
    expect(getConnectionDirection(from, candidate)?.disabledTools).toEqual([...localToolsFromAllow(['get_status', 'wake_agent']).disabledTools, 'future_denied_forward']);
    expect(getConnectionDirection(from, candidate)?.enabledTools).toEqual(['wake_agent', 'future_allowed_forward']);
    if (twoWay) {
      expect(getConnectionDirection(candidate, from)?.disabledTools).toEqual([...localToolsFromAllow(['send_message']).disabledTools, 'future_denied_reverse']);
      expect(getConnectionDirection(candidate, from)?.enabledTools).toEqual(['future_allowed_reverse']);
    } else expect(getConnectionDirection(candidate, from)).toEqual(opposite);
    expect(getConnectionDirection(from, to)).toEqual(unrelated); expect(state.kinds).toEqual(['card_link', 'helper']);
  });
  it('compares the actual current direction inside the serialized writer before changing it', async () => {
    const original = structuredClone(getConnectionDirection(from, to));
    await setConnectionTools(from, to, ['send_message']);
    await expect(setConnectionTools(from, to, [], [], {
      prepare: async () => {}, check: () => {}, direction: (_f, _t, current) => {
        if (JSON.stringify(current) !== JSON.stringify(original)) throw new Error('stale-direction');
      },
    })).rejects.toThrow('stale-direction');
    expect(getConnectionDirection(from, to)?.disabledTools).toEqual(['send_message']);
  });
  it('refuses same-ID agent ambiguity and a different selected project', async () => {
    state.duplicate = true;
    await expect(service.read('original-pairing', selection, current)).rejects.toMatchObject({ code: 'relationship_agent_unavailable' });
    state.duplicate = false;
    await expect(service.read('original-pairing', { ...selection, projectId: 'other-project' }, current)).rejects.toMatchObject({ code: 'relationship_agent_unavailable' });
  });
});
