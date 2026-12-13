import { describe, expect, it } from 'vitest';
import type { InstallationId, InstallationRef } from '../../../shared/mcp-installation';
import { advance, readHead, slotDigest, verifiedSlots, type VaultHead, type VaultWriter } from './rollback';

const slots = 'sealed';
const head: VaultHead = {
  hostInstance: 'host', projectRegistration: 'project', agentIncarnation: 'agent', partId: 'part',
  installationId: 'id' as InstallationId, partRevision: 1, revision: 1, generation: 1, sequence: 2,
  vaultVersion: 1, family: 'first' as InstallationRef<'family'>, digest: slotDigest(slots),
  attempt: null, denial: null, journal: 'clean', spent: [slotDigest('a'), slotDigest('b')],
};

function fixture(): VaultWriter {
  return {
    cleanStart: true, current: () => true, readWitness: () => head,
    readSlots: () => slots, replaceSlots: () => false, advance: () => false, release() {},
  };
}

describe('independent vault witness', () => {
  it.each([null, { ...head, installationId: 'other' as InstallationId }, { ...head, sequence: 0 },
    { ...head, journal: 'intent' as const }, { ...head, digest: null }, { ...head, spent: [] }, { ...head, generation: NaN }])(
    'rejects missing or inconsistent witness %#', witness => {
      const writer = fixture();
      writer.readWitness = () => witness;
      expect(() => readHead(writer, head.installationId)).toThrow();
    },
  );

  it('checks the full witness again after reading the snapshot', () => {
    const writer = fixture();
    expect(verifiedSlots(writer, head)).toBe(slots);
    writer.readSlots = () => {
      writer.readWitness = () => ({ ...head, sequence: 3 });
      return slots;
    };
    expect(() => verifiedSlots(writer, head)).toThrow();
  });

  it('rejects a claimed CAS without matching readback', () => {
    const writer = fixture();
    writer.advance = () => true;
    expect(() => advance(writer, head, { generation: 2 })).toThrow();
  });

  it('refuses a missing local snapshot or an older one', () => {
    const writer = fixture();
    writer.readSlots = () => null;
    expect(() => verifiedSlots(writer, head)).toThrow();
    writer.readSlots = () => 'older';
    expect(() => verifiedSlots(writer, head)).toThrow();
  });
});
