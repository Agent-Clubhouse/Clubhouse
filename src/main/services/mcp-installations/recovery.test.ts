import { describe, expect, it } from 'vitest';
import type { InstallationId, InstallationRef } from '../../../shared/mcp-installation';
import { recoverVault, type RecoveryHost } from './recovery';
import type { VaultHead, VaultWriter } from './rollback';

const version = {
  hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'agent', partId: 'part',
  installationId: 'id' as InstallationId, partRevision: 1, revision: 1, generation: 1,
};

function fixture(journal: VaultHead['journal']) {
  const events: string[] = [];
  let head: VaultHead = {
    ...version, ...(['denied', 'complete'].includes(journal) ? { generation: 2, revision: 2 } : {}),
    sequence: 3, journal, vaultVersion: 0, family: null, digest: null, attempt: null, refreshTag: null, refreshRejected: false,
    denial: journal === 'clean' ? null
      : { ...version, kind: 'disconnect', transactionId: 'request' as InstallationRef<'transaction'> },
  };
  const hooks = { cut: 0 };
  function step(name: string) {
    events.push(name);
    if (events.length === hooks.cut) throw new Error('interrupted');
    return true;
  }
  const writer: VaultWriter = {
    spent: new Set<string>(),
    cleanStart: true, current: () => true, readWitness: () => head,
    advance(_before, next) { head = next; return step(next.journal); },
    readSlots() { step('snapshot'); return null; },
    replaceSlots: () => step('replace'), release() {},
  };
  const host: RecoveryHost = {
    reset: () => step('reset'), verify: () => step('verify'), replay: () => step('replay'),
    reconcileRemoval: () => step('inspect'),
    restoreFences: () => step('fences'), reconcile: () => step('reconcile'),
  };
  function boot(active = writer) {
    return recoverVault(active, version.installationId, host);
  }
  return { events, boot, writer, host, hooks };
}

describe('vault boot', () => {
  it('projects only the version and fences into recovery callbacks', () => {
    const { boot, host } = fixture('complete');
    const seen: unknown[] = [];
    host.verify = host.reconcile = state => { seen.push(state); return true; };
    const { denial, journal } = boot();
    const expected = { ...version, generation: 2, revision: 2, family: null, vaultVersion: 0, denial, journal };
    expect(seen).toEqual([expected, expected]);
  });

  it('replays completed fences before reading storage without requiring an unlocked key', () => {
    const { boot, events } = fixture('complete');
    expect(boot().journal).toBe('complete');
    expect(events).toEqual(['reset', 'verify', 'replay', 'fences', 'reconcile', 'snapshot']);
  });

  it('commits outstanding intent and keeps an interrupted removal quarantined on every boot', () => {
    const { boot, events, writer } = fixture('intent');
    expect(() => boot()).toThrow();
    expect(events).toEqual(['reset', 'verify', 'replay', 'fences', 'denied', 'inspect']);
    expect(writer.readWitness()?.generation).toBe(2);
    events.length = 0;
    expect(() => boot()).toThrow();
    expect(events).toEqual(['reset', 'verify', 'replay', 'fences', 'inspect']);
  });

  it('refuses unverified continuity and unresolved snapshots', () => {
    for (const check of ['verify', 'restoreFences', 'reconcile'] as const) {
      const { boot, host, events } = fixture('clean');
      host[check] = () => false;
      expect(() => boot()).toThrow();
      expect(events).not.toContain('snapshot');
    }
  });

  it.each(['clean', 'intent', 'denied', 'complete'] as const)(
    'restarts interrupted %s recovery with admission closed', journal => {
      const reference = fixture(journal);
      if (journal === 'intent' || journal === 'denied') expect(() => reference.boot()).toThrow();
      else reference.boot();
      for (let cut = 1; cut <= reference.events.length; cut++) {
        const { boot, hooks, events, writer } = fixture(journal);
        hooks.cut = cut;
        expect(() => boot()).toThrow();
        hooks.cut = 0;
        events.length = 0;
        expect(() => boot({ ...writer, cleanStart: false })).toThrow();
        if (journal !== 'clean') expect(events).toContain('replay');
        expect(events).not.toContain('snapshot');
        expect(events).not.toContain('replace');
      }
    },
  );
});
