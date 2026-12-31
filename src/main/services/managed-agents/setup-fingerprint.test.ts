import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLUBHOUSE_MCP_PART_ID, PREPARE_HANDOFF_SKILL_ID, type ManagedAgentSetup } from '../../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../../shared/types';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import type { DisplayPartHead } from '../asset-catalog/display-metadata';
import type { DisplayInput, DisplayReceipt } from '../display-settings';
import type { ManagedAgentsService } from './service';
import {
  builtinSkillStatus, resolveManagedSetupForDisplay, setupFingerprint, type DeliveryRecord, type ResolvedSetupMetadata,
} from './setup-fingerprint';

const agent: DurableAgentConfig = { id: 'a', name: 'Agent', color: 'blue', createdAt: '2026-01-01T00:00:00Z' };
const block: DisplayPartHead = { id: 'rules', name: 'Rules', revision: 2, kind: 'block', builtin: false };
const skill: DisplayPartHead = { id: 'review', name: 'Review', revision: 4, kind: 'skill', skillName: 'review', builtin: false };
const handoff: DisplayPartHead = {
  id: PREPARE_HANDOFF_SKILL_ID, name: 'Handoff', revision: 7, kind: 'skill', skillName: 'prepare-handoff', builtin: true,
};
const mcp: DisplayPartHead = { id: CLUBHOUSE_MCP_PART_ID, name: 'Clubhouse', revision: 1, kind: 'mcp', builtin: true };
const resolved: ResolvedSetupMetadata = { blocks: [block], skills: [skill], mcps: [mcp], missing: [] };
const setup: ManagedAgentSetup = { version: 1, blocks: [block.id], skills: [skill.id], mcps: [] };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('setupFingerprint', () => {
  it('preserves the legacy hash for CLI defaults while recording the default context in the receipt', () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-03T02:01:00Z') });
    const parts = {
      rules: { name: 'Rules', revision: 2 }, review: { name: 'Review', revision: 4 },
      [CLUBHOUSE_MCP_PART_ID]: { name: 'Clubhouse', revision: 1 },
    };
    const order = ['rules', '|', 'review', '|', CLUBHOUSE_MCP_PART_ID];
    const defaults: DeliveryRecord['launch'] = { model: null, effort: null, freeAgentMode: null, access: null };
    const fingerprint = canonicalHash({ parts, order, orchestrator: null, ...defaults });
    expect(setupFingerprint(agent, resolved)).toStrictEqual({
      fingerprint, parts, order, deliveredAt: '2026-04-03T02:01:00.000Z', launch: { ...defaults, contextWindow: null },
    });
    vi.setSystemTime(0);
    expect(setupFingerprint({ ...agent, access: 'ask', orchestration: { maxHelpers: 3 } }, {
      ...resolved, missing: ['deleted'], blocks: [{ ...block, builtin: true }],
    }).fingerprint).toBe(fingerprint);
  });

  it('records provider and launch overrides, including explicit false', () => {
    const launch = {
      model: 'custom', effort: 'high', access: 'auto', sandbox: 'read-only',
      approvalPolicy: 'on-request', freeAgentMode: false, contextWindow: 'large',
    } as const;
    const record = setupFingerprint({ ...agent, ...launch, orchestrator: 'codex' }, { ...resolved, pluginPlan: 'digest' });
    expect(record.launch).toStrictEqual(launch);
    expect(record.orchestrator).toBe('codex');
    expect(record.fingerprint).toBe(canonicalHash({
      parts: record.parts, order: record.order, orchestrator: 'codex', ...launch, pluginPlan: 'digest',
    }));
  });

  it('keeps sandbox and approval policy independent and preserves empty launch strings', () => {
    const sandbox = setupFingerprint({ ...agent, sandbox: 'read-only', model: '' }, resolved);
    const approval = setupFingerprint({ ...agent, approvalPolicy: 'never', effort: '' }, resolved);
    expect(sandbox.launch).toStrictEqual({
      sandbox: 'read-only', model: '', effort: null, access: null, freeAgentMode: null, contextWindow: null,
    });
    expect(approval.launch).toStrictEqual({
      approvalPolicy: 'never', model: null, effort: '', access: null, freeAgentMode: null, contextWindow: null,
    });
  });

  it('treats legacy managed agents as isolated and marks an opt-out as a new launch setup', () => {
    const existing = { ...agent, managed: setup };
    const old = setupFingerprint(existing, resolved);
    expect(old.launch?.isolateMcps).toBe(true);
    expect(setupFingerprint({ ...existing, isolateMcps: true }, resolved).fingerprint).toBe(old.fingerprint);
    expect(setupFingerprint({ ...existing, isolateMcps: false }, resolved).fingerprint).not.toBe(old.fingerprint);
  });

  it('detects part revisions, relative order and plugin projection changes', () => {
    const extra = { ...block, id: 'extra' };
    const base = {
      ...resolved, blocks: [block, extra], skills: [skill, handoff], mcps: [mcp, { ...mcp, id: 'docs' }],
    };
    expect(setupFingerprint(agent, base).order).toEqual(['rules', 'extra', '|', 'review', handoff.id, '|', mcp.id, 'docs']);
    const hash = (metadata: ResolvedSetupMetadata) => setupFingerprint(agent, metadata).fingerprint;
    const before = hash(base);
    expect(hash({ ...base, blocks: [extra, block] })).not.toBe(before);
    expect(hash({ ...base, skills: [{ ...skill, revision: 5 }, handoff] })).not.toBe(before);
    expect(hash({ ...base, pluginPlan: 'new plan' })).not.toBe(before);
  });
});

describe('builtinSkillStatus', () => {
  const current = { ...resolved, skills: [{ ...skill, builtin: true }, handoff] };
  const record: DeliveryRecord = {
    fingerprint: 'prior', deliveredAt: '2026-03-01T00:00:00Z', deliveredSkillIds: [handoff.id],
    parts: { [handoff.id]: { name: 'Handoff', revision: 7 } }, order: ['|', handoff.id, '|'],
  };
  const listed = { id: handoff.id, name: handoff.name };

  it('shows only currently granted skills and credits a matching delivery', () => {
    expect(builtinSkillStatus(current, record)).toStrictEqual([{ ...listed, deliveredAt: record.deliveredAt }]);
    expect(builtinSkillStatus(resolved, record)).toStrictEqual([]);
  });

  it('requires both a delivered ID and matching part revision, even on older receipts', () => {
    for (const previous of [
      undefined, { ...record, deliveredSkillIds: undefined }, { ...record, deliveredSkillIds: [skill.id] },
      { ...record, parts: {} },
    ]) expect(builtinSkillStatus(current, previous)).toStrictEqual([listed]);

    const updated = { ...current, skills: [{ ...handoff, name: 'Updated', revision: 8 }] };
    expect(builtinSkillStatus(updated, record)).toStrictEqual([{ id: handoff.id, name: 'Updated' }]);
  });
});

function library(heads: DisplayPartHead[] = [block, skill, handoff, mcp]) {
  const head = vi.fn(async (id: string) => heads.find(part => part.id === id) ?? null);
  const receipt = { current: vi.fn(() => true) };
  const open = vi.fn<ManagedAgentsService['openSetupMetadataForDisplay']>().mockResolvedValue({
    head, receipt, source: 'primary', observedAt: 123, payloadsVerified: false,
  });
  const service: Pick<ManagedAgentsService, 'openSetupMetadataForDisplay'> = { openSetupMetadataForDisplay: open };
  return { service: service as ManagedAgentsService, open, head, receipt };
}

describe('resolveManagedSetupForDisplay', () => {
  it('ignores saved gated selections, adds the required MCP and publishes current evidence', async () => {
    const { service, head, receipt } = library();
    const receipts: DisplayReceipt[] = [], inputs: DisplayInput[] = [];
    const managed = { ...setup, skills: [handoff.id, skill.id] };
    expect(await resolveManagedSetupForDisplay(service, { ...agent, managed }, [], { receipts, inputs })).toStrictEqual(resolved);
    expect(head.mock.calls.flat()).toEqual([block.id, skill.id, mcp.id]);
    expect(receipts).toEqual([receipt]);
    expect(inputs).toEqual([{ field: 'Recorded library heads; revision payloads not verified', source: 'primary', observedAt: 123 }]);
  });

  it('appends a grant as built in after the selected skills', async () => {
    const { service } = library([block, skill, { ...handoff, builtin: false }, mcp]);
    expect(await resolveManagedSetupForDisplay(service, { ...agent, managed: setup }, [handoff.id])).toStrictEqual({
      ...resolved, skills: [skill, handoff],
    });
  });

  it('keeps the selected skill when its folder conflicts with the granted one ignoring case', async () => {
    const local = { ...skill, skillName: 'Prepare-Handoff' };
    const { service } = library([block, local, { ...handoff, skillName: 'PREPARE-HANDOFF' }, mcp]);
    expect(await resolveManagedSetupForDisplay(service, { ...agent, managed: setup }, [handoff.id])).toStrictEqual({
      ...resolved, skills: [local], grantedSkipped: [{ name: 'Handoff', folder: 'PREPARE-HANDOFF', keptName: 'Review' }],
    });
  });

  it.each([null, { ...block, id: handoff.id }])('collects missing or wrong-kind heads in resolution order (grant %j)', async grant => {
    const { service } = library(grant ? [block, skill, mcp, grant] : [block, skill, mcp]);
    const managed = { ...setup, blocks: ['gone', skill.id], skills: [block.id, 'absent'], mcps: ['missing', skill.id] };
    expect(await resolveManagedSetupForDisplay(service, { ...agent, managed }, [handoff.id])).toStrictEqual({
      blocks: [], skills: [], mcps: [mcp], missing: ['gone', skill.id, block.id, 'absent', handoff.id, 'missing', skill.id],
    });
  });

  it('rejects unavailable setups and invalid grant evidence before opening the catalog', async () => {
    const { service, open } = library();
    await expect(resolveManagedSetupForDisplay(service, agent, [])).rejects.toThrow('evidence is unavailable');
    await expect(resolveManagedSetupForDisplay(service, { ...agent, managed: { ...setup, version: 2 } }, []))
      .rejects.toThrow('evidence is unavailable');
    for (const ids of [[skill.id], [handoff.id, handoff.id], null]) {
      await expect(resolveManagedSetupForDisplay(service, { ...agent, managed: setup }, ids)).rejects.toThrow('evidence is unavailable');
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('checks the shape and ID bounds of every saved list before reading metadata', async () => {
    const { service, open } = library();
    for (const invalid of [{ blocks: 'rules' }, { skills: [['id']] }, { mcps: [''] }, { mcps: ['x'.repeat(2049)] }]) {
      const managed = { ...setup, ...invalid } as ManagedAgentSetup;
      await expect(resolveManagedSetupForDisplay(service, { ...agent, managed }, [])).rejects.toThrow('setup is unreadable');
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('passes a 2048-character ID to the reader and propagates its own validation error', async () => {
    const { service, head, receipt } = library();
    const id = 'x'.repeat(2048);
    const error = new Error('catalog refused id');
    head.mockRejectedValueOnce(error);
    const managed = { ...setup, blocks: [id] };
    await expect(resolveManagedSetupForDisplay(service, { ...agent, managed }, [])).rejects.toBe(error);
    expect(head).toHaveBeenCalledExactlyOnceWith(id);
    expect(receipt.current).not.toHaveBeenCalled();
  });

  it('includes the implicit MCP and grants in the 100-part budget', async () => {
    const { service, head, open } = library();
    const blocks = Array.from({ length: 98 }, (_, i) => 'part-' + i);
    const managed = { ...setup, blocks, skills: [skill.id, handoff.id] };
    await expect(resolveManagedSetupForDisplay(service, { ...agent, managed }, [handoff.id])).rejects.toThrow('exceeds the part limit');
    expect(open).not.toHaveBeenCalled();
    await resolveManagedSetupForDisplay(service, { ...agent, managed }, []);
    expect(head).toHaveBeenCalledTimes(100);
  });

  it('withholds evidence if the catalog changed during the read', async () => {
    const { service, receipt } = library();
    receipt.current.mockReturnValue(false);
    const receipts: DisplayReceipt[] = [], inputs: DisplayInput[] = [];
    await expect(resolveManagedSetupForDisplay(service, { ...agent, managed: setup }, [], { receipts, inputs }))
      .rejects.toThrow('metadata changed while reading');
    expect(receipts).toEqual([]);
    expect(inputs).toEqual([]);
  });
});
