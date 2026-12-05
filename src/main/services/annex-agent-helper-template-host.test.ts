import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import type { DurableAgentConfig } from '../../shared/types';
vi.mock('./agent-config', () => ({ peekDurableConfigsChecked: vi.fn(), peekCachedDurableConfig: vi.fn(), readDurableRegistrationLease: vi.fn(), onAgentConfigChanged: vi.fn(), flushAgentConfig: vi.fn() }));
vi.mock('./project-store', () => ({ peekProjectsChecked: vi.fn(), projectRegistryMutationState: vi.fn() }));
vi.mock('./managed-agents', () => ({ managedAgents: vi.fn() }));
vi.mock('./managed-agents/agents', () => ({ applyManagedSettings: vi.fn() }));
import { createAgentHelperTemplateHost, type AgentHelperTemplateHostDeps } from './annex-agent-helper-template-host';
import type { PreparedAgentHelperTemplate } from './annex-agent-helper-template';
let folder: string, file: string, cached: DurableAgentConfig, prepared: PreparedAgentHelperTemplate | undefined;
let active: boolean, registered: boolean, templatePresent: boolean;
let beforeCheck: (() => void | Promise<void>) | undefined, afterAccept: (() => void) | undefined;
let failAfterCheck: boolean, failAfterAccept: boolean, failFlush: boolean, conflicting: boolean;
let deps: AgentHelperTemplateHostDeps;
const selected = { projectId: 'project', agentId: 'agent' };
const current = () => { if (!active) throw new Error('authority retired'); };
beforeEach(async () => {
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-helper-template-')); file = path.join(folder, 'agents.json');
  cached = { id: 'agent', name: 'Human orchestrator', createdAt: 'original', managed: { version: 1, blocks: [], skills: [], mcps: [] } } as DurableAgentConfig;
  await fs.writeFile(file, JSON.stringify([cached])); active = registered = templatePresent = true;
  beforeCheck = afterAccept = undefined; failAfterCheck = failAfterAccept = failFlush = conflicting = false;
  const subscribers = new Set<(p: string) => void>();
  deps = {
    projects: async () => ({ readable: true, projects: [{ id: 'project', name: 'Project', path: folder }] } as Awaited<ReturnType<NonNullable<typeof deps>['projects']>>),
    generation: () => ({ generation: 0, pending: false }),
    primary: async () => { try { return { readable: true, agents: JSON.parse(await fs.readFile(file, 'utf8')) }; } catch { return { readable: false, agents: [] }; } },
    cached: () => structuredClone(cached),
    namespace: async () => 'inert-owned-root-incarnation',
    witness: () => ({ current: () => registered }),
    registration: async () => ({ isCurrent: () => registered, close: vi.fn(async () => {}) }),
    templates: async () => [{ id: 'default', name: 'Host default' }, { id: 'chosen', name: 'Host choice' }],
    defaultTemplate: async () => 'default',
    template: async (_id, receipts) => { receipts.push({ current: () => templatePresent }); return { name: 'Host choice', source: 'primary', truncated: false }; },
    subscribe: listener => { subscribers.add(listener); return () => { subscribers.delete(listener); }; },
    apply: vi.fn(async (p, _id, value, guard) => {
      await guard.prepare(); await beforeCheck?.(); guard.check(cached);
      if (failAfterCheck) throw new Error('/private/uncertain');
      if (value === null) delete cached.helperTemplateId; else cached.helperTemplateId = value;
      subscribers.forEach(listener => listener(p)); afterAccept?.();
      if (failAfterAccept) throw new Error('/private/audit-notification-failure');
    }),
    flush: vi.fn(async () => { if (failFlush) throw new Error('/private/disk-full'); await fs.writeFile(file, JSON.stringify([{ ...cached, ...(conflicting && { helperTemplateId: 'competing-writer' }) }])); }),
  };
});
afterEach(async () => { await prepared?.close(); prepared = undefined; await removeTestTempDir(folder); });
const prepare = async () => prepared = await createAgentHelperTemplateHost(deps).prepare(selected, current);
it('projects only host template IDs/names and active value, excluding paths/settings/native content', async () => {
  const result = await prepare(); expect(result.view).toMatchObject({ target: selected, value: null, appDefault: { id: 'default', name: 'Host default' } });
  expect(JSON.stringify(result.view)).not.toContain(folder); expect(JSON.stringify(result.view)).not.toContain('blocks'); expect(deps!.apply).not.toHaveBeenCalled(); expect(deps!.flush).not.toHaveBeenCalled();
});
it('accepts only the single helper field at the precondition, then flushes once and observes strict primary bytes', async () => {
  const result = await prepare(); expect(await result.apply('chosen', current)).toEqual({ applied: true, persistence: 'observed' });
  expect(cached.helperTemplateId).toBe('chosen'); expect(JSON.parse(await fs.readFile(file, 'utf8'))[0].helperTemplateId).toBe('chosen');
  expect(deps!.apply).toHaveBeenCalledExactlyOnceWith(folder, 'agent', 'chosen', { prepare: expect.any(Function), check: expect.any(Function) }); expect(deps!.flush).toHaveBeenCalledOnce();
});
it('clears the agent override to App default without applying a template or altering other native settings', async () => {
  cached.helperTemplateId = 'chosen'; await fs.writeFile(file, JSON.stringify([cached])); const before = structuredClone(cached);
  const { apply: applyChoice } = await prepare();
  expect(await applyChoice(null, current)).toMatchObject({ applied: true, persistence: 'observed' });
  delete before.helperTemplateId; expect(cached).toEqual(before);
});
it.each(['pairing', 'registration', 'template', 'expected-value'] as const)('refuses %s retirement during queued native preparation before cache acceptance', async kind => {
  const result = await prepare(); beforeCheck = () => {
    if (kind === 'pairing') active = false;
    if (kind === 'registration') registered = false;
    if (kind === 'template') templatePresent = false;
    if (kind === 'expected-value') cached.helperTemplateId = 'new-local-choice';
  };
  const outcome = await result.apply('chosen', current).catch(() => ({ applied: false }));
  expect(outcome.applied).toBe(false); expect(cached.helperTemplateId).not.toBe('chosen'); expect(deps!.flush).not.toHaveBeenCalled();
});
it('reports uncertainty after the native check if cache acceptance was not observed', async () => {
  failAfterCheck = true; expect(await (await prepare()).apply('chosen', current)).toMatchObject({ applied: null, persistence: 'unknown' }); expect(deps!.flush).not.toHaveBeenCalled();
});
it('never reclassifies accepted cache state when post-acceptance audit fails', async () => {
  failAfterAccept = true; expect(await (await prepare()).apply('chosen', current)).toEqual({ applied: true, persistence: 'observed' }); expect(deps!.apply).toHaveBeenCalledOnce();
});
it('retirement after acceptance does not replay or roll back; persistence remains an observation', async () => {
  afterAccept = () => { active = false; }; expect(await (await prepare()).apply('chosen', current)).toEqual({ applied: true, persistence: 'observed' }); expect(deps!.apply).toHaveBeenCalledOnce();
});
it('a flush failure preserves applied=true and the dirty cache without claiming a disk commit', async () => {
  failFlush = true; expect(await (await prepare()).apply('chosen', current)).toMatchObject({ applied: true, persistence: 'unknown' });
  expect(cached.helperTemplateId).toBe('chosen'); expect(JSON.parse(await fs.readFile(file, 'utf8'))[0].helperTemplateId).toBeUndefined(); expect(deps!.apply).toHaveBeenCalledOnce();
});
it('a competing persisted value is a conflict, not proof this operation owns the disk write', async () => {
  conflicting = true; expect(await (await prepare()).apply('chosen', current)).toEqual({ applied: true, persistence: 'conflict' }); expect(deps!.apply).toHaveBeenCalledOnce();
});
it('unreadable/backup-only primary observation remains unknown with the accepted value retained', async () => {
  deps!.flush = vi.fn(async () => { await fs.rename(file, file + '.bak'); });
  expect(await (await prepare()).apply('chosen', current)).toMatchObject({ applied: true, persistence: 'unknown' }); expect(cached.helperTemplateId).toBe('chosen');
});

it('reads an accepted-but-unflushed native value separately from primary rather than disabling a fresh human choice', async () => {
  cached.helperTemplateId = 'previous-accepted';
  const result = await prepare(); expect(result.view).toMatchObject({ value: 'previous-accepted', primaryValue: null });
  expect(await result.apply('chosen', current)).toEqual({ applied: true, persistence: 'observed' });
});
it('does not serialize an oversized template catalog or retain its lease for a mutation', async () => {
  deps.templates = async () => [{ id: 'default', name: 'Default' }, ...Array.from({ length: 500 }, (_, i) => ({ id: `template-${i}`, name: '界'.repeat(200) }))];
  await expect(prepare()).rejects.toThrow('agent_helper_template_catalog_unavailable'); expect(deps.apply).not.toHaveBeenCalled();
});
it('uses the fresh submit fence after admission HTTP completion, without reviving retired cache authority', async () => {
  const result = await prepare(); active = false;
  expect(await result.apply('chosen', () => {})).toEqual({ applied: true, persistence: 'observed' });
});

it('rejects an active-cache choice changed during catalog lookup before returning a stale read projection', async () => {
  deps.templates = async () => { cached.helperTemplateId = 'newer-local-choice'; return [{ id: 'default', name: 'Default' }, { id: 'chosen', name: 'Chosen' }]; };
  await expect(prepare()).rejects.toThrow('agent_helper_template_stale'); expect(deps.apply).not.toHaveBeenCalled(); expect(deps.flush).not.toHaveBeenCalled();
});

it('known target retirement after cache acceptance stays applied/unknown and does not initiate a new flush', async () => {
  afterAccept = () => { registered = false; };
  expect(await (await prepare()).apply('chosen', current)).toMatchObject({ applied: true, persistence: 'unknown' });
  expect(cached.helperTemplateId).toBe('chosen'); expect(deps.flush).not.toHaveBeenCalled();
});
