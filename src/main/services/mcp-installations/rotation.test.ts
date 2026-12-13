import { describe, expect, it } from 'vitest';
import type { InstallationId, InstallationRef } from '../../../shared/mcp-installation';
import { successor, type Attempt } from './rotation';
import type { VaultHead } from './rollback';

const current: VaultHead = {
  hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'agent', partId: 'part',
  installationId: 'id' as InstallationId, partRevision: 1, revision: 7, generation: 3, sequence: 10,
  vaultVersion: 4, family: 'one' as InstallationRef<'family'>, digest: 'a'.repeat(64), attempt: null,
  denial: null, journal: 'clean', refreshTag: 'refresh', refreshRejected: false,
};
const family = 'two' as InstallationRef<'family'>;
const attempt = 'pending' as Attempt;

describe('rotation transitions', () => {
  it('requires a fresh family for a generation change', () => {
    expect(() => successor(current, { kind: 'rotate', family: current.family! })).toThrow();
    expect(successor(current, { kind: 'rotate', family })).toMatchObject({
      generation: 4, revision: 8, vaultVersion: 5, family,
    });
  });

  it('matches the outstanding refresh exactly and forbids competing replacements', () => {
    const reserved = { ...current, attempt };
    expect(() => successor(current, { kind: 'refresh', attempt })).toThrow();
    expect(() => successor(reserved, { kind: 'refresh', attempt: 'old' as Attempt })).toThrow();
    expect(() => successor(reserved, { kind: 'rotate', family })).toThrow();
    expect(successor(reserved, { kind: 'refresh', attempt })).toMatchObject({
      generation: 3, revision: 7, vaultVersion: 5, family: current.family,
    });
  });

  it('prevents reconnect through an incomplete or permanent fence', () => {
    const empty = { ...current, digest: null, family: null };
    const denial = { ...current, transactionId: 'request' as InstallationRef<'transaction'> };
    const reconnect = { kind: 'connect', family } as const;
    expect(() => successor({ ...empty, journal: 'denied' }, reconnect)).toThrow();
    expect(() => successor({
      ...empty, journal: 'complete', denial: { ...denial, kind: 'retire' },
    }, reconnect)).toThrow();
  });
});
