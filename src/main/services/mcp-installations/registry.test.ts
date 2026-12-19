import { describe, expect, it } from 'vitest';
import type {
  InstallationRef, InstallationSettings, InstallationTarget,
} from '../../../shared/mcp-installation';
import {
  INSTALLATION_ROUTES, InstallationError, selectionForCopy, type OptInEvidence, type OwnerSnapshot,
} from './policy';
import { InstallationRegistry, type RegistryRow } from './registry';

const target: InstallationTarget = {
  hostInstance: 'host', projectRegistration: 'registration', agentIncarnation: 'incarnation', partId: 'part',
};
const part = { partId: target.partId, lifecycleEpoch: 1, revision: 1, alias: 'example' };
const owner: OwnerSnapshot = { ...target, kind: 'durable', parts: [part], otherAliases: [] };
const settings: InstallationSettings = {
  profile: 'default' as InstallationRef<'profile'>, profileRevision: 1, overrides: null, stdio: [],
};
const optedIn = { kind: 'opted-in', minimumReader: 1, policyEpoch: 1 } as const;

function fixture(newId?: () => string) {
  const store = { owners: [owner], evidence: optedIn as OptInEvidence };
  const registry = new InstallationRegistry({
    owners: () => store.owners, optIn: () => store.evidence, readerVersion: 1, newId,
  });
  function reserve(request = 'request', identity = target, choices = settings) {
    return registry.reserve(identity, request as InstallationRef<'request'>, choices);
  }
  return { store, registry, reserve };
}

function localChange(row: RegistryRow) {
  return {
    installationId: row.installationId,
    settings: {
      ...settings, overrides: 'local' as InstallationRef<'overrides'>,
      stdio: [{ kind: 'port', optionId: 1, port: 8000 }] as const,
    },
    binding: 'binding' as InstallationRef<'binding'>,
    approval: 'approval' as InstallationRef<'approval'>,
  };
}

function rejects(action: () => unknown, code: InstallationError['code']) {
  expect(action).toThrow(expect.objectContaining({ code }));
}

describe('installation reservations', () => {
  it('rejects synchronous reservation reentry from the ID allocator', () => {
    let calls = 0;
    const { registry, reserve } = fixture(() => {
      const id = String(++calls);
      if (calls === 1) reserve();
      return id;
    });
    rejects(() => reserve(), 'conflict');
    expect(calls).toBe(1);
    expect(registry.lookup(target)).toBeUndefined();
    const pending = reserve();
    expect(reserve()).toBe(pending);
    expect(calls).toBe(2);
  });

  it('rejects synchronous retirement from a settings getter during CAS', () => {
    const { registry, reserve } = fixture();
    const base = registry.create(reserve());
    const change = localChange(base);
    rejects(() => registry.compareAndSwap(base, {
      ...change,
      get settings() {
        registry.retire(base);
        return change.settings;
      },
    }), 'conflict');
    expect(registry.lookup(target)).toBe(base);
    registry.retire(base);
    rejects(() => registry.compareAndSwap(base, change), 'conflict');
  });

  it('rechecks lifecycle and policy after allocation and input getters', () => {
    let drift = true;
    const { registry, reserve, store } = fixture(() => {
      if (drift) store.owners = [{ ...owner, parts: [{ ...part, lifecycleEpoch: 2 }] }];
      return 'id';
    });
    rejects(() => reserve(), 'conflict');
    drift = false;
    const base = registry.create(reserve());
    const change = localChange(base);
    rejects(() => registry.compareAndSwap(base, {
      ...change,
      get settings() {
        store.evidence = { kind: 'missing' };
        return change.settings;
      },
    }), 'opt-in');
    store.evidence = optedIn;
    expect(registry.lookup(target)).toBe(base);
  });

  it('shares identical pending retries and commits exactly one concurrent create', async () => {
    const { registry, reserve } = fixture();
    const reservations = await Promise.all(Array.from({ length: 10 }, () => Promise.resolve().then(() => reserve())));
    expect(new Set(reservations.map(row => row.installationId)).size).toBe(1);
    rejects(() => reserve('competing'), 'conflict');
    rejects(() => reserve('request', target, { ...settings, profileRevision: 2 }), 'conflict');

    const results = await Promise.allSettled(reservations.map(row => Promise.resolve().then(() => registry.create(row))));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(registry.lookup(target)).toMatchObject({ state: 'created', revision: 1 });
    rejects(() => reserve(), 'conflict');
  });

  it('accepts one change at a base revision and refuses stale or foreign writes', async () => {
    const { registry, reserve, store } = fixture();
    const base = registry.create(reserve());
    const change = localChange(base);
    const results = await Promise.allSettled([change, base].map(next =>
      Promise.resolve().then(() => registry.compareAndSwap(base, next))));
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(registry.lookup(target)).toMatchObject({ revision: 2, generation: 2 });
    rejects(() => registry.compareAndSwap(base, base), 'conflict');
    rejects(() => registry.retire(base), 'conflict');
    registry.retire(registry.lookup(target)!);
    store.owners = [{ ...owner, parts: [{ ...part, lifecycleEpoch: 2 }] }];
    const fresh = registry.create(reserve('replacement'));
    rejects(() => registry.compareAndSwap(fresh, change), 'conflict');
    rejects(() => registry.compareAndSwap(base, change), 'conflict');
  });

  it('retires abandoned requests and never reissues even a colliding generated ID', () => {
    const { registry, reserve } = fixture(() => 'same');
    const pending = reserve();
    registry.abandonReservations();
    rejects(() => registry.create(pending), 'conflict');
    rejects(() => reserve(), 'conflict');
    rejects(() => reserve('retry'), 'id-collision');
    expect(registry.lookup(target)).toBeUndefined();
  });

  it('pins immutable typed settings and excludes unrelated properties', () => {
    const { reserve } = fixture();
    const choice = { kind: 'flag' as const, optionId: 1, enabled: true, extra: 'ignored' };
    const row = reserve('request', target, { ...settings, stdio: [choice] });
    choice.enabled = false;
    expect(row.settings.stdio).toEqual([{ kind: 'flag', optionId: 1, enabled: true }]);
    expect([row, row.settings, row.settings.stdio, row.settings.stdio[0]].every(Object.isFrozen)).toBe(true);
    rejects(() => reserve('bad', target, { ...settings, stdio: [choice, choice] }), 'settings');
    rejects(() => reserve('bad', target, {
      ...settings, stdio: [{ kind: 'port', optionId: 2, port: 65536 }],
    }), 'settings');
  });

  it('checks assignment, head, alias and policy again at commit', () => {
    const { registry, reserve, store } = fixture();
    const pending = reserve();
    store.owners = [{ ...owner, parts: [] }];
    rejects(() => registry.create(pending), 'assignment');
    store.owners = [{ ...owner, parts: [{ ...part, revision: 2 }] }];
    rejects(() => registry.create(pending), 'conflict');
    store.owners = [{ ...owner, parts: [{ ...part, alias: 'changed' }] }];
    rejects(() => registry.create(pending), 'conflict');
    store.owners = [owner];
    store.evidence = { ...optedIn, policyEpoch: 2 };
    rejects(() => registry.create(pending), 'conflict');
    rejects(() => reserve(), 'conflict');
  });
});

describe('local ownership and lifecycle', () => {
  it('preserves local state across a display rename and template reorder', () => {
    const { registry, reserve, store } = fixture();
    const base = registry.create(reserve());
    const changed = registry.compareAndSwap(base, localChange(base));
    const renamed = { ...owner, displayName: 'renamed', parts: [{ ...part, partId: 'more', alias: 'more' }, part] };
    store.owners = [renamed];
    expect(registry.lookup(target)).toEqual(changed);
    expect(registry.create(reserve('more', { ...target, partId: 'more' })).installationId)
      .not.toBe(changed.installationId);
  });

  it('copies only selected parts, preserving source settings, approval and binding', () => {
    const { registry, reserve, store } = fixture();
    const base = registry.create(reserve());
    const source = registry.compareAndSwap(base, localChange(base));
    const template = { mcps: [part.partId], ...source, text: 'unchanged' };
    const selection = selectionForCopy(template);
    expect(selection).toEqual({ mcps: [part.partId] });
    expect(selection.mcps).not.toBe(template.mcps);
    expect(template.text).toBe('unchanged');
    const copy = { ...target, agentIncarnation: 'copy' };
    store.owners.push({ ...owner, ...copy, parts: selection.mcps.map(partId => ({ ...part, partId })) });
    const created = registry.create(reserve('copy', copy));
    expect(created.installationId).not.toBe(source.installationId);
    expect(created).toMatchObject({ settings, binding: null, approval: null });
    rejects(() => registry.compareAndSwap(created, { ...created, binding: source.binding }), 'conflict');
    rejects(() => registry.compareAndSwap(created, { ...created, approval: source.approval }), 'conflict');
    expect(registry.lookup(copy)).toEqual(created);
    expect(registry.lookup(target)).toEqual(source);
    registry.retire(source);
    rejects(() => registry.compareAndSwap(created, { ...created, binding: source.binding }), 'conflict');
  });

  it('unregisters the entire namespace, including pending rows, while preserving a different host', () => {
    const { registry, reserve, store } = fixture();
    const second = { ...target, agentIncarnation: 'second' };
    const separate = { ...target, hostInstance: 'separate' };
    store.owners.push({ ...owner, ...second }, { ...owner, ...separate });
    const original = registry.create(reserve());
    const pending = reserve('second', second);
    const unaffected = registry.create(reserve('separate', separate));
    registry.unregister(target);
    rejects(() => registry.create(pending), 'owner');
    rejects(() => reserve('again'), 'owner');
    expect(registry.lookup(separate)).toEqual(unaffected);
    const restored = { ...target, projectRegistration: 'new' };
    store.owners.push({ ...owner, ...restored });
    expect(registry.create(reserve('restored', restored)).installationId).not.toBe(original.installationId);
  });

  it('fences disposal and assigns a new ID to a recreated agent', () => {
    const { registry, reserve, store } = fixture();
    const pending = reserve();
    registry.dispose(target);
    rejects(() => registry.create(pending), 'owner');
    rejects(() => reserve('again'), 'owner');
    const recreated = { ...target, agentIncarnation: 'new' };
    store.owners.push({ ...owner, ...recreated });
    expect(registry.create(reserve('new', recreated)).installationId).not.toBe(pending.installationId);
  });

  it('fences failed removal until fresh lifecycle evidence permits reinstall', () => {
    const { registry, reserve, store } = fixture();
    const original = registry.create(reserve());
    store.evidence = { kind: 'missing' };
    registry.retire(original);
    store.evidence = optedIn;
    rejects(() => reserve('during-removal'), 'conflict');
    store.owners = [{ ...owner, parts: [] }];
    rejects(() => reserve('detached'), 'assignment');
    store.owners = [owner];
    rejects(() => reserve('unchanged'), 'conflict');
    store.owners = [{ ...owner, parts: [{ ...part, lifecycleEpoch: 2 }] }];
    const reattached = registry.create(reserve('reattached'));
    rejects(() => registry.retire(original), 'conflict');
    registry.retire(reattached);
    rejects(() => reserve('reinstalled'), 'conflict');
    store.owners = [owner];
    rejects(() => reserve('older'), 'conflict');
    store.owners = [{ ...owner, parts: [{ ...part, lifecycleEpoch: 3 }] }];
    const reinstalled = registry.create(reserve('reinstalled'));
    expect(new Set([original, reattached, reinstalled].map(row => row.installationId)).size).toBe(3);
  });

  it('blocks pending creates across reattachment but allows a fresh request after abandonment', () => {
    const { registry, reserve, store } = fixture();
    const pending = reserve();
    registry.retire(pending);
    rejects(() => reserve('during-removal'), 'conflict');
    store.owners = [{ ...owner, parts: [{ ...part, lifecycleEpoch: 2 }] }];
    rejects(() => registry.create(pending), 'conflict');
    const second = reserve('second');
    store.owners = [{ ...owner, parts: [{ ...part, lifecycleEpoch: 3 }] }];
    rejects(() => registry.create(second), 'conflict');
    registry.abandonReservations();
    const abandoned = reserve('abandoned');
    registry.abandonReservations();
    expect(registry.create(reserve('fresh')).installationId).not.toBe(abandoned.installationId);
  });
});

describe('installation policy', () => {
  it('keeps every registered launch route disabled or unsupported after opt-in', () => {
    const { registry, reserve } = fixture();
    registry.create(reserve());
    const routes = Object.entries(INSTALLATION_ROUTES);
    expect(routes).toHaveLength(17);
    for (const [route, status] of routes) {
      expect(['DISABLED', 'Unsupported'], route).toContain(status);
    }
  });

  it.each(['never', 'missing', 'corrupt', 'rolled-back'] as const)('refuses %s opt-in evidence', kind => {
    const { reserve, store } = fixture();
    store.evidence = { kind };
    rejects(() => reserve(), 'opt-in');
  });

  it('blocks a downgrade at create and after retirement', () => {
    const { registry, reserve, store } = fixture();
    const pending = reserve();
    store.evidence = { ...optedIn, minimumReader: 2 };
    rejects(() => registry.create(pending), 'reader');
    registry.retire(pending);
    rejects(() => reserve('replacement'), 'reader');
  });

  it('rejects missing, ambiguous and temporary owners', () => {
    const { reserve, store } = fixture();
    store.owners = [];
    rejects(() => reserve(), 'owner');
    store.owners = [owner, { ...owner }];
    rejects(() => reserve(), 'owner');
    store.owners = [{ ...owner, kind: 'quick' }];
    rejects(() => reserve(), 'owner');
  });

  it('rejects duplicate assignments and aliases before and after reservation', () => {
    const { registry, reserve, store } = fixture();
    store.owners = [{ ...owner, parts: [part, part] }];
    rejects(() => reserve(), 'assignment');
    store.owners = [{ ...owner, parts: [part, { ...part, partId: 'another' }] }];
    rejects(() => reserve(), 'alias');
    store.owners = [owner];
    const pending = reserve();
    store.owners = [{ ...owner, otherAliases: ['EXAMPLE'] }];
    rejects(() => registry.create(pending), 'alias');
    store.owners = [{ ...owner, otherAliases: ['a.b', 'a_b'] }];
    rejects(() => reserve(), 'alias');
  });

  it('rejects overlapping tool prefixes across current and external aliases in either order', () => {
    const { reserve, store } = fixture();
    for (const [alias, other] of [['a', 'a__b'], ['a__b', 'a'], ['A', 'a..b']]) {
      const first = { ...part, alias };
      store.owners = [{ ...owner, parts: [first, { ...part, partId: 'second', alias: other }] }];
      rejects(() => reserve(), 'alias');
      store.owners = [{ ...owner, parts: [first], otherAliases: [other] }];
      rejects(() => reserve(), 'alias');
    }
    store.owners = [{ ...owner, parts: [{ ...part, alias: 'a' }], otherAliases: ['ab'] }];
    expect(reserve().alias).toBe('a');
  });

  it('blocks unrelated resolution when a pinned alias conflicts with an external entry', () => {
    const { registry, reserve, store } = fixture();
    const pinned = registry.create(reserve());
    const unrelated = { ...target, partId: 'unrelated' };
    const parts = [{ ...part, alias: 'changed' }, { ...part, partId: unrelated.partId, alias: 'other' }];
    for (const alias of [part.alias, `${part.alias}__nested`]) {
      store.owners = [{ ...owner, parts, otherAliases: [alias] }];
      rejects(() => reserve('new', unrelated), 'alias');
    }
    registry.retire(pinned);
    expect(reserve('new', unrelated).alias).toBe('other');
  });

  it('keeps a pinned alias reserved when the catalog changes', () => {
    const { registry, reserve, store } = fixture();
    const pending = reserve();
    const replacement = { ...target, partId: 'replacement' };
    store.owners = [{ ...owner, parts: [
      { ...part, alias: 'changed', revision: 2 },
      { ...part, partId: replacement.partId },
    ] }];
    rejects(() => reserve('new', replacement), 'alias');
    registry.retire(pending);
    expect(reserve('new', replacement).installationId).not.toBe(pending.installationId);
  });
});
