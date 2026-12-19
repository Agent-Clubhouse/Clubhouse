import { describe, expect, it } from 'vitest';
import type { InstallationDenial, InstallationId, InstallationRef } from '../../../shared/mcp-installation';
import { recordDenial } from './denials';
import type { VaultHead, VaultWriter } from './rollback';

const head: VaultHead = {
  hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'agent', partId: 'part',
  installationId: 'id' as InstallationId, partRevision: 1, revision: 2, generation: 2, sequence: 3,
  vaultVersion: 1, family: 'family' as InstallationRef<'family'>, digest: 'a'.repeat(64),
  attempt: 'pending' as InstallationRef<'attempt'>, denial: null, journal: 'clean', refreshTag: 'b', refreshRejected: false,
};

function fixture() {
  const events: string[] = [];
  let current = head;
  const writer: VaultWriter = {
    spent: new Set(['a', 'b']),
    cleanStart: true, current: () => true, readWitness: () => current,
    advance(_before, next) {
      events.push(next.journal);
      current = next;
      return true;
    },
    readSlots: () => null, replaceSlots: () => { events.push('clear'); return true; },
    release() {},
  };
  const effects = {
    invalidate() { events.push('invalidate'); return true; },
    acknowledge() { events.push('acknowledge'); return true; },
    remove() { events.push('remove'); return true; },
  };
  return { events, writer, effects };
}

describe('durable local denials', () => {
  for (const kind of ['disconnect', 'retire'] as const) {
    const request: InstallationDenial = { ...head, kind, transactionId: 'request' as InstallationRef<'transaction'> };

    it(`fences a pending refresh before acknowledging ${kind}`, () => {
      const { writer, events, effects } = fixture();
      const result = recordDenial(writer, head, request, effects);
      expect(events).toEqual(['intent', 'denied', 'invalidate', 'acknowledge', 'clear', 'remove', 'complete']);
      expect(result).toMatchObject({
        journal: 'complete', generation: 3, revision: 3, denial: { kind }, attempt: null, digest: null, family: null,
      });
      expect(result.denial).not.toHaveProperty('spent');
      expect(() => recordDenial(writer, result, request, effects)).toThrow();
    });

    it(`stops ${kind} on uncertain durability`, () => {
      const { writer, events, effects } = fixture();
      const advance = writer.advance;
      writer.advance = (before, next, tags) => advance(before, next, tags) && next.journal !== 'denied';
      expect(() => recordDenial(writer, head, request, effects)).toThrow();
      expect(events).toEqual(['intent', 'denied']);
    });

    it(`keeps ${kind} fenced after failed removal`, () => {
      const { writer, events, effects } = fixture();
      effects.remove = () => false;
      expect(() => recordDenial(writer, head, request, effects)).toThrow();
      expect(writer.readWitness()?.journal).toBe('denied');
      expect(events).not.toContain('complete');
    });
  }
});
