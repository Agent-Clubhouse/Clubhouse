/** Portable POSIX-lane model with synthetic ids; no native platform-support claim. */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, DurableConfigUpdates } from '../../shared/types';
import type { OrchestratorProvider } from '../orchestrators/types';
import { syntheticFileIdentity, syntheticFileStat, type IdentityDifference } from '../../../test/synthetic-file-identity';
import { removeTestTempDir } from '../../../test/temp-dir';

const s = vi.hoisted(() => ({ root: '', work: '', file: '', project: '', catalog: '', config: null as DurableAgentConfig | null,
  difference: 'ino' as IdentityDifference, base: 2n ** 60n, changed: false, duringRead: false, writes: 0, authorized: true }));
vi.mock('electron', async original => { const actual = await original<typeof import('electron')>(); return { ...actual, app: { ...actual.app, getPath: () => s.root } }; });
vi.mock('node:fs', async original => {
  const actual = await original<typeof import('node:fs')>();
  const held = new Map<number, { dev: bigint; ino: bigint }>();
  const selected = (file: unknown) => file === s.work || file === s.file;
  const identity = (file: unknown) => { const id = syntheticFileIdentity(s.difference, s.changed), offset = s.base - 2n ** 60n; return { dev: id.dev + offset, ino: id.ino + offset + (file === s.work ? 8n : 16n) }; };
  return { ...actual,
    lstatSync: new Proxy(actual.lstatSync, { apply(target, receiver, args) { const stat = Reflect.apply(target, receiver, args); return selected(args[0]) ? syntheticFileStat(stat, identity(args[0])) : stat; } }),
    openSync: new Proxy(actual.openSync, { apply(target, receiver, args) { const fd = Reflect.apply(target, receiver, args); if (selected(args[0])) held.set(fd, identity(args[0])); return fd; } }),
    fstatSync: new Proxy(actual.fstatSync, { apply(target, receiver, args) { const stat = Reflect.apply(target, receiver, args), id = held.get(args[0]); return id ? syntheticFileStat(stat, id) : stat; } }),
    closeSync: new Proxy(actual.closeSync, { apply(target, receiver, args) { held.delete(args[0]); return Reflect.apply(target, receiver, args); } }),
  };
});
vi.mock('node:fs/promises', async original => {
  const actual = await original<typeof import('node:fs/promises')>();
  const selected = (file: unknown) => file === s.work || file === s.file;
  const identity = (file: unknown) => { const id = syntheticFileIdentity(s.difference, s.changed), offset = s.base - 2n ** 60n; return { dev: id.dev + offset, ino: id.ino + offset + (file === s.work ? 8n : 16n) }; };
  return { ...actual,
    lstat: new Proxy(actual.lstat, { async apply(target, receiver, args) {
      const stat = await Reflect.apply(target, receiver, args);
      if (args[0] === s.file && s.duringRead) s.changed = true;
      return selected(args[0]) ? syntheticFileStat(stat, identity(args[0])) : stat;
    } }),
    open: new Proxy(actual.open, { async apply(target, receiver, args) {
      const handle: import('node:fs/promises').FileHandle = await Reflect.apply(target, receiver, args);
      if (selected(args[0])) { const id = identity(args[0]); handle.stat = new Proxy(handle.stat, { async apply(stat, statReceiver, options) { return syntheticFileStat(await Reflect.apply(stat, statReceiver, options), id); } }); }
      return handle;
    } }),
  };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
// Platform refusal itself remains covered by the existing provider-control tests.
vi.mock('./managed-provider-platform', () => ({ assertManagedProviderPlatform: () => {},
  managedProviderPlatformCapability: () => ({ current: 'linux', supported: true, supportedPlatforms: ['darwin', 'linux'], refusalCode: 'managed_platform_unsupported' }) }));
vi.mock('./asset-catalog/store', async original => ({ ...await original<typeof import('./asset-catalog/store')>(), assetCatalogDir: () => s.catalog }));
vi.mock('./managed-agents', () => ({ managedAgents: () => ({ headContent: async (id: string) => ({ entry: { name: id, source: { kind: 'library' }, headRevision: 1 },
  content: id === 'text' ? { kind: 'block', content: 'original' } : { kind: 'mcp', serverKey: 'clubhouse' }, droppedEnvValues: [] as [] }) }) }));
vi.mock('./agent-config', () => ({
  getDurableConfig: async () => s.config,
  peekCachedDurableConfig: () => s.config,
  peekDurableConfigsChecked: async () => ({ readable: true, agents: s.config ? [s.config] : [] }),
  flushAgentConfig: async () => {},
  updateDurableConfig: async (_project: string, _id: string, update: DurableConfigUpdates, before?: () => Promise<void>,
    precondition?: { prepare(): Promise<void>; check(agent: DurableAgentConfig): void }, accepted?: (agent: DurableAgentConfig) => void) => {
    await before?.(); await precondition?.prepare(); precondition?.check(s.config!);
    expect(Object.keys(update).sort()).toEqual(['orchestrator', 'providerTransition']);
    s.config = { ...s.config!, orchestrator: update.orchestrator, providerTransition: update.providerTransition };
    fs.writeFileSync(path.join(s.project, '.clubhouse', 'agents.json'), JSON.stringify([s.config]));
    s.writes++; accepted?.(structuredClone(s.config));
  },
}));
vi.mock('./agent-system', () => ({ resolveOrchestrator: async () => provider, checkAvailability: async () => ({ available: true }),
  isAgentRunning: () => false, isAgentStopping: () => false, waitForAgentStopped: async () => true }));
vi.mock('./mobile-agents', () => ({ effectiveOrchestrators: () => [{ id: 'codex-cli' }] }));
vi.mock('./agent-settings-service', () => ({ readProjectAgentDefaults: async () => ({}), readLaunchWrapper: async (): Promise<undefined> => undefined }));
vi.mock('./free-agent-settings');
vi.mock('./chat-runtime-settings', () => ({ isChatEnabled: () => true, getSettings: () => ({ 'codex-cli': { mode: 'terminal' } }), resolveRuntimeMode: () => ({ mode: 'terminal' }) }));
vi.mock('./agent-runtime/chat-drivers', () => ({ resolveChatDriver: (): null => null }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: (): undefined => undefined, getAllRegistrations: () => new Map() } }));
vi.mock('./session-capture-barrier', () => ({ sessionCaptureFor: (): undefined => undefined, hasSessionCaptureFailure: () => false, noteSessionCaptureFailure: () => {} }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ isDispatcherPath: () => false }));
vi.mock('./dispatcher/dispatcher-models', () => ({ modelsChosenByHand: () => false }));

import { changeAgentProvider, previewAgentProvider, verifyProviderStartPreview } from './agent-provider-control';
import { managedProviderCommitFence, managedProviderMarker, managedProviderStartGuard, prepareManagedProviderTransition, previewManagedProviderTransition } from './managed-provider-transition';

const catalog = () => ({ source: 'live', via: 'handshake', fetchedAt: Date.now(), models: [{ id: 'fixture', label: 'Fixture', isDefault: true }] });
const provider = { id: 'codex-cli', conventions: { legacyInstructionsFile: 'AGENTS.md', settingsFormat: 'toml' }, buildMcpArgs: (): string[] => [],
  getCapabilities: () => ({ permissions: true }), peekModels: catalog, listModels: async () => catalog() } as unknown as OrchestratorProvider;
const selection = { contractVersion: 2 as const };
const actor = { key: 'fixture-human', assertAuthorized: () => { if (!s.authorized) throw new Error('fixture authority retired'); },
  assertCommitAuthorized: vi.fn(() => { if (!s.authorized) throw new Error('fixture authority retired'); }) };
const preview = () => previewAgentProvider(s.project, 'a', 'codex-cli', actor, undefined, selection);
const nativeStart = () => managedProviderStartGuard(s.project, s.config!, provider, s.work, () => s.config);

beforeEach(async () => {
  s.root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'managed-identity-')));
  s.project = path.join(s.root, 'project'); s.work = path.join(s.root, 'work'); s.file = path.join(s.work, 'AGENTS.md'); s.catalog = path.join(s.root, 'catalog');
  await fsp.mkdir(path.join(s.project, '.clubhouse'), { recursive: true }); await fsp.mkdir(s.work); await fsp.mkdir(s.catalog);
  s.changed = s.duringRead = false; s.difference = 'ino'; s.base = 2n ** 60n; s.writes = 0; s.authorized = true;
  s.config = { id: 'a', name: 'Fixture', color: 'blue', createdAt: '2026-12-01T00:00:00Z', orchestrator: 'codex-cli', worktreePath: s.work,
    managed: { version: 1, blocks: ['text'], skills: [], mcps: [] }, sessionHistory: [] };
  await fsp.writeFile(s.file, 'original');
});
afterEach(async () => { await removeTestTempDir(s.root); });

async function saveMarker(rounded: boolean) {
  const plan = await previewManagedProviderTransition(s.project, s.config!, provider, provider);
  const marker = managedProviderMarker('a', plan);
  if (rounded) {
    // Deliberately reproduce the old lossy saved hash; never used to authorize recovery.
    const old = JSON.stringify([plan.root, plan.target], (_key, value) => typeof value === 'bigint' ? Number(value) : value);
    marker.nativeFingerprint = createHash('sha256').update(old).digest('hex');
  }
  s.config!.providerTransition = marker;
  await fsp.writeFile(path.join(s.project, '.clubhouse', 'agents.json'), JSON.stringify([s.config]));
  return marker;
}

describe('managed exact identity and saved-marker upgrade', () => {
  it.each(['.agents', '.codex', '.codex/config.toml'])('permits an existing %s through reviewed Apply and start', async existing => {
    const directory = path.join(s.work, existing === '.agents' ? '.agents' : '.codex'); await fsp.mkdir(directory);
    const contents = 'model = "fixture"\n# keep this configuration\n';
    if (existing.endsWith('.toml')) await fsp.writeFile(path.join(s.work, existing), contents);
    await saveMarker(true);
    await expect(nativeStart()).rejects.toMatchObject({ code: 'managed_transition_stale' });
    const proposal = await preview(); expect(proposal.canSave).toBe(true);
    const applied = await changeAgentProvider(s.project, 'a', 'codex-cli', proposal.expectedState, actor, selection);
    expect(applied.status).toBe('changed'); expect(s.writes).toBe(1);
    const guard = await nativeStart(); expect(guard).not.toThrow();
    const saved = await preview(), start = await verifyProviderStartPreview(s.project, 'a', 'codex-cli', saved.expectedState, saved.contract!.saved, actor);
    expect(start.assertBeforeCreate).not.toThrow();
    expect(await fsp.readFile(s.file, 'utf8')).toBe('original');
    if (existing.endsWith('.toml')) expect(await fsp.readFile(path.join(s.work, existing), 'utf8')).toBe(contents);
    else expect(await fsp.readdir(directory)).toEqual([]);
  });
  it('keeps a legacy marker with exact safe ids without rewriting it', async () => {
    s.base = 42n; const old = await saveMarker(true), original = structuredClone(s.config);
    const guard = await nativeStart(); expect(guard).not.toThrow(); const proposal = await preview();
    expect((await changeAgentProvider(s.project, 'a', 'codex-cli', proposal.expectedState, actor, selection)).status).toBe('already_selected');
    expect(s.writes).toBe(0); expect(s.config).toEqual(original); expect(s.config!.providerTransition).toEqual(old);
  });
  describe.each(['root', 'source', 'target'] as const)('unavailable plan %s', part => {
    it.each(['number', 'mixed', 'missing', 'zero-dev', 'zero-ino'] as const)('refuses %s evidence before marker/commit/preparation', async form => {
      s.base = 42n; await saveMarker(false);
      const plan = structuredClone(await previewManagedProviderTransition(s.project, s.config!, provider, provider)), witness = plan[part]!;
      if (form === 'number') { Reflect.set(witness, 'dev', Number(witness.dev)); Reflect.set(witness, 'ino', Number(witness.ino)); }
      if (form === 'mixed') Reflect.set(witness, 'ino', Number(witness.ino));
      if (form === 'missing') Reflect.deleteProperty(witness, 'ino');
      if (form === 'zero-dev') Reflect.set(witness, 'dev', 0n);
      if (form === 'zero-ino') Reflect.set(witness, 'ino', 0n);
      expect(() => managedProviderCommitFence(s.project, plan)(s.config!)).toThrow('stale_state');
      expect(() => managedProviderMarker('a', plan)).toThrow('stale_state');
      await expect(prepareManagedProviderTransition(plan, async () => {})).rejects.toMatchObject({ code: 'stale_state' });
      expect(s.writes).toBe(0); expect(await fsp.readFile(s.file, 'utf8')).toBe('original');
    });
  });
  it('refuses a rounded-id marker until a reviewed explicit Apply re-establishes it, then permits start', async () => {
    const old = await saveMarker(true), bytes = await fsp.readFile(s.file), original = structuredClone(s.config), primary = await fsp.readFile(path.join(s.project, '.clubhouse', 'agents.json'));
    await expect(nativeStart()).rejects.toMatchObject({ code: 'managed_transition_stale' });
    const proposal = await preview(); expect(proposal.canSave).toBe(true); expect(s.writes).toBe(0); expect(s.config).toEqual(original);
    await expect(verifyProviderStartPreview(s.project, 'a', 'codex-cli', proposal.expectedState, proposal.contract!.saved, actor)).rejects.toMatchObject({ code: 'managed_transition_stale' });
    expect(actor.assertCommitAuthorized).not.toHaveBeenCalled(); expect(await fsp.readFile(path.join(s.project, '.clubhouse', 'agents.json'))).toEqual(primary);
    const result = await changeAgentProvider(s.project, 'a', 'codex-cli', proposal.expectedState, actor, selection);
    expect(result.status).toBe('changed'); expect(s.writes).toBe(1); expect(actor.assertCommitAuthorized).toHaveBeenCalled(); expect(s.config!.providerTransition!.nativeFingerprint).not.toBe(old.nativeFingerprint);
    expect(await fsp.readFile(s.file)).toEqual(bytes); expect(s.config).toEqual({ ...original, providerTransition: s.config!.providerTransition });
    const saved = await preview(), start = await verifyProviderStartPreview(s.project, 'a', 'codex-cli', saved.expectedState, saved.contract!.saved, actor);
    expect(start.assertBeforeCreate).not.toThrow(); const guard = await nativeStart(); expect(guard).not.toThrow(); expect(() => JSON.stringify(result)).not.toThrow();
    expect((await changeAgentProvider(s.project, 'a', 'codex-cli', saved.expectedState, actor, selection)).status).toBe('already_selected'); expect(s.writes).toBe(1);
  });
  it('never accepts the old rounded hash as Apply authority or a start witness', async () => {
    const old = await saveMarker(true), original = structuredClone(s.config), bytes = await fsp.readFile(s.file), primary = await fsp.readFile(path.join(s.project, '.clubhouse', 'agents.json'));
    await expect(changeAgentProvider(s.project, 'a', 'codex-cli', old.nativeFingerprint, actor, selection)).rejects.toMatchObject({ code: 'stale_state' });
    await expect(nativeStart()).rejects.toMatchObject({ code: 'managed_transition_stale' });
    expect(s.writes).toBe(0); expect(s.config).toEqual(original); expect(await fsp.readFile(s.file)).toEqual(bytes); expect(await fsp.readFile(path.join(s.project, '.clubhouse', 'agents.json'))).toEqual(primary);
  });
  it('requires current authority even for marker recovery', async () => {
    await saveMarker(true); const proposal = await preview(), original = structuredClone(s.config), primary = await fsp.readFile(path.join(s.project, '.clubhouse', 'agents.json'));
    s.authorized = false;
    await expect(changeAgentProvider(s.project, 'a', 'codex-cli', proposal.expectedState, actor, selection)).rejects.toThrow('fixture authority retired');
    expect(s.writes).toBe(0); expect(s.config).toEqual(original); expect(await fsp.readFile(path.join(s.project, '.clubhouse', 'agents.json'))).toEqual(primary);
  });
  it('preserves the old record and edited bytes when the reviewed exact evidence changes', async () => {
    await saveMarker(true); const original = structuredClone(s.config), proposal = await preview(); await fsp.writeFile(s.file, 'personal');
    await expect(changeAgentProvider(s.project, 'a', 'codex-cli', proposal.expectedState, actor, selection)).rejects.toMatchObject({ code: 'stale_state' });
    expect(s.writes).toBe(0); expect(s.config).toEqual(original); expect(await fsp.readFile(s.file, 'utf8')).toBe('personal');
  });
  describe.each(['dev', 'ino'] as const)('synthetic %s', difference => {
    beforeEach(() => { s.difference = difference; });
    it.each([false, true])('refuses a replaced named file during the read, retaining an unchanged control (changed=%s)', async changed => {
      s.duringRead = changed;
      const result = previewManagedProviderTransition(s.project, s.config!, provider, provider);
      if (changed) await expect(result).rejects.toMatchObject({ code: 'stale_state' }); else expect((await result).blocked).toBeNull();
      expect(await fsp.readFile(s.file, 'utf8')).toBe('original'); expect(s.writes).toBe(0);
    });
    it.each([false, true])('rechecks exact identities at the start boundary (changed=%s)', async changed => {
      await saveMarker(false); const guard = await nativeStart(); s.changed = changed;
      if (changed) expect(guard).toThrow('managed_transition_stale'); else expect(guard).not.toThrow();
      expect(s.writes).toBe(0); expect(await fsp.readFile(s.file, 'utf8')).toBe('original');
    });
  });
});
