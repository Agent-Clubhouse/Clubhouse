import { ClaudeCodeProvider } from '../orchestrators/claude-code-provider';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { constants, realpathSync, lstatSync } from 'node:fs';
import { assertManagedProviderPlatform, managedProviderPlatformCapability } from './managed-provider-platform';
import type { DurableAgentConfig } from '../../shared/types';
import type { OrchestratorProvider } from '../orchestrators/types';
import { providerSettingsCommitFence, managedProviderCommitFence, managedProviderMarker, managedProviderStartGuard, prepareManagedProviderTransition, previewManagedProviderTransition, type ManagedProviderPlan } from './managed-provider-transition';
import { setGrantedSkills } from './managed-agents/delivery';
import { CODEX_HELPER_TOOLS_NOTE } from './managed-agents/codex-helper-note';

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>(), open: vi.fn(), lstat: vi.fn() }));
const state = vi.hoisted(() => ({ catalog: '', revision: 1, text: 'managed instructions', missing: false, runtime: 'terminal' }));
vi.mock('./asset-catalog/store', async (original) => ({ ...await original<typeof import('./asset-catalog/store')>(), assetCatalogDir: () => state.catalog }));
vi.mock('./agent-config', () => ({ peekDurableConfigsChecked: async () => ({ readable: true, agents: [] }) }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => new Map() } }));
vi.mock('./managed-agents', () => ({ managedAgents: () => ({
  headContent: async (id: string) => state.missing ? null : ({
    entry: { name: id, source: { kind: 'library' }, headRevision: state.revision },
    content: id === 'block' ? { kind: 'block', content: state.text }
      : id === 'skill' ? { kind: 'skill', skillName: 'kept', files: [] }
        : { kind: 'mcp', serverKey: 'clubhouse' }, droppedEnvValues: [],
  }),
}) }));
vi.mock('./chat-runtime-settings', () => ({ resolveRuntimeMode: () => ({ mode: state.runtime }) }));

const provider = (id: string) => ({ id, conventions: { legacyInstructionsFile: id === 'codex-cli' ? 'AGENTS.md' : 'CLAUDE.md', settingsFormat: id === 'codex-cli' ? 'toml' : 'json' }, buildMcpArgs: () => [] }) as unknown as OrchestratorProvider;
let root: string;
let project: string;
let agent: DurableAgentConfig;
const preview = () => previewManagedProviderTransition(project, agent, provider('claude-code'), provider('codex-cli'));
beforeEach(async () => {
  vi.mocked(fs.lstat).mockImplementation((await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).lstat);
  vi.mocked(fs.open).mockImplementation((await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).open);
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-provider-'));
  project = path.join(root, 'project');
  state.catalog = path.join(root, 'catalog'); state.revision = 1; state.missing = false; state.text = 'managed instructions'; state.runtime = 'terminal';
  await fs.mkdir(project); await fs.mkdir(state.catalog);
  const cwd = path.join(project, 'work'); await fs.mkdir(cwd);
  await fs.writeFile(path.join(cwd, 'CLAUDE.md'), state.text, { mode: 0o640 });
  agent = { id: 'a', name: 'a', color: 'indigo', createdAt: 'now', worktreePath: cwd, orchestrator: 'claude-code',
    sessionHistory: [{ sessionId: 'old', startedAt: 'then', lastActiveAt: 'then', orchestrator: 'claude-code' }], managed: { version: 1, blocks: ['block'], skills: [], mcps: [] } };
});
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(root, { recursive: true, force: true }); });

describe.skipIf(!managedProviderPlatformCapability().supported)('managed native preparation', () => {
  // Independent QA3731 regression, copied with attribution from qa-provider-apply-v2.
  it('QA3731 rollback preserves a replacement arriving during root validation', async () => {
    const plan = await preview();
    const undo = await prepareManagedProviderTransition(plan, async () => {});
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let replaced = false;
    vi.mocked(fs.lstat).mockImplementation(async (...args: Parameters<typeof fs.lstat>) => {
      if (args[0] === plan.root.real && !replaced) {
        replaced = true;
        await actual.rename(plan.targetPath, plan.targetPath + '.operation-file');
        await actual.writeFile(plan.targetPath, 'human replacement');
      }
      return actual.lstat(...args);
    });
    await expect(undo()).rejects.toMatchObject({ extra: { transition: { nativePreparation: 'may_remain' } } });
    expect(await actual.readFile(plan.targetPath, 'utf8')).toBe('human replacement');
  });

  it('is read-only at preview, creates private target only, and reports retention on rejection', async () => {
    const original = structuredClone(agent);
    const plan = await preview(); expect(plan.blocked).toBeNull();
    await expect(fs.stat(plan.targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const undo = await prepareManagedProviderTransition(plan, async () => {});
    expect(await fs.readFile(plan.targetPath, 'utf8')).toBe(state.text);
    expect((await fs.stat(plan.targetPath)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(plan.sourcePath)).mode & 0o777).toBe(0o640);
    expect(agent).toEqual(original);
    await expect(undo()).rejects.toMatchObject({ code: 'managed_preparation_retained' }); expect(await fs.readFile(plan.targetPath, 'utf8')).toBe(state.text);
  });
  it('keeps custom source and target content, and binds same-byte file replacements', async () => {
    await fs.writeFile(path.join(agent.worktreePath!, 'AGENTS.md'), 'custom');
    expect(await preview()).toMatchObject({ blocked: 'managed_target_conflict' });
    await fs.unlink(path.join(agent.worktreePath!, 'AGENTS.md'));
    const before = await preview();
    await fs.rename(before.sourcePath, `${before.sourcePath}.kept`);
    await fs.writeFile(before.sourcePath, state.text);
    expect((await preview()).fingerprint).not.toBe(before.fingerprint);
    await fs.writeFile(before.sourcePath, 'custom source');
    expect(await preview()).toMatchObject({ blocked: 'managed_source_conflict' });
  });
  it('refuses stale target creation, authorization revocation and source edits during preparation', async () => {
    const plan = await preview();
    await expect(prepareManagedProviderTransition(plan, async () => { throw new Error('revoked'); })).rejects.toThrow('revoked');
    await expect(fs.stat(plan.targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(plan.targetPath, 'custom');
    await expect(prepareManagedProviderTransition(plan, async () => {})).rejects.toMatchObject({ code: 'stale_state' });
    expect(await fs.readFile(plan.targetPath, 'utf8')).toBe('custom');
    await fs.unlink(plan.targetPath);
    await expect(prepareManagedProviderTransition(plan, async () => { await fs.writeFile(plan.sourcePath, 'changed'); })).rejects.toMatchObject({ code: 'managed_preparation_retained' });
    expect(await fs.readFile(plan.targetPath, 'utf8')).toBe(state.text);
  });
  it('never removes a person’s edit or replacement and never overwrites an equivalent target', async () => {
    const plan = await preview();
    const undo = await prepareManagedProviderTransition(plan, async () => {});
    await fs.writeFile(plan.targetPath, 'person edit');
    await expect(undo()).rejects.toMatchObject({ code: 'managed_rollback_conflict' });
    expect(await fs.readFile(plan.targetPath, 'utf8')).toBe('person edit');
    await fs.writeFile(plan.targetPath, state.text);
    const equivalent = await preview();
    const unchanged = await prepareManagedProviderTransition(equivalent, async () => {});
    await unchanged(); expect((await fs.stat(plan.targetPath, { bigint: true })).ino).toBe(equivalent.target!.ino);
  });
  it('supports retry after interruption between native preparation and config commit', async () => {
    const original = structuredClone(agent);
    const plan = await preview(); await prepareManagedProviderTransition(plan, async () => {});
    // Simulated crash: no undo and no config commit. A new preview sees equivalent inert bytes.
    const retry = await preview(); expect(retry.blocked).toBeNull(); expect(retry.target).not.toBeNull();
    expect(agent).toEqual(original); expect(retry.fingerprint).not.toBe(plan.fingerprint);
  });
  it('retains a partial target write and refuses a workspace swap before opening output', async () => {
    const plan = await preview();
    const open = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).open;
    vi.mocked(fs.open).mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      if (file === plan.targetPath && typeof flags === 'number' && (flags & constants.O_CREAT)) {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, 'writeFile').mockImplementationOnce(async () => { await write('partial', 'utf8'); throw new Error('disk full'); });
      }
      return handle;
    });
    await expect(prepareManagedProviderTransition(plan, async () => {})).rejects.toMatchObject({ code: 'managed_preparation_retained' });
    expect(await fs.readFile(plan.targetPath, 'utf8')).toBe('partial'); await fs.unlink(plan.targetPath); vi.mocked(fs.open).mockImplementation(open);
    await expect(prepareManagedProviderTransition(plan, async () => {
      await fs.rename(agent.worktreePath!, `${agent.worktreePath}.old`); await fs.mkdir(agent.worktreePath!);
    })).rejects.toMatchObject({ code: 'stale_state' });
    await expect(fs.stat(plan.targetPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('refuses skills, chat, missing parts, ambient folders and links before any write', async () => {
    agent.managed!.skills = ['skill']; await expect(preview()).rejects.toMatchObject({ code: 'managed_delivery_unsupported' }); agent.managed!.skills = [];
    state.runtime = 'chat'; await expect(preview()).rejects.toMatchObject({ code: 'managed_delivery_unsupported' }); state.runtime = 'terminal';
    state.missing = true; await expect(preview()).rejects.toMatchObject({ code: 'managed_delivery_unsupported' }); state.missing = false;
    await fs.mkdir(path.join(agent.worktreePath!, '.agents', 'skills', 'custom'), { recursive: true });
    await expect(preview()).rejects.toMatchObject({ code: 'managed_delivery_unsupported' });
    await fs.rm(path.join(agent.worktreePath!, '.agents'), { recursive: true });
    await fs.symlink(root, path.join(agent.worktreePath!, '.agents'));
    await expect(preview()).rejects.toMatchObject({ code: 'managed_delivery_unsupported' });
    await fs.unlink(path.join(agent.worktreePath!, '.agents'));
    await fs.symlink(path.join(agent.worktreePath!, 'CLAUDE.md'), path.join(agent.worktreePath!, 'AGENTS.md'));
    await expect(preview()).rejects.toThrow();
  });
});

describe.skipIf(!managedProviderPlatformCapability().supported)('persisted read-only managed start contract', () => {
  async function ready() {
    await prepareManagedProviderTransition(await preview(), async () => {});
    agent.providerTransition = managedProviderMarker(agent.id, await preview()); agent.orchestrator = 'codex-cli';
    await fs.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    await fs.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([agent]));
    return managedProviderStartGuard(project, agent, provider('codex-cli'), agent.worktreePath!, () => agent);
  }
  it('revalidates a serialized marker and performs zero managed writes at wake', async () => {
    await ready(); agent = JSON.parse(JSON.stringify(agent));
    const before = await fs.readdir(agent.worktreePath!);
    const guard = await managedProviderStartGuard(project, agent, provider('codex-cli'), agent.worktreePath!, () => agent);
    expect(() => guard()).not.toThrow(); expect(await fs.readdir(agent.worktreePath!)).toEqual(before);
    expect(agent.sessionHistory![0].sessionId).toBe('old');
    await expect(fs.stat(path.join(agent.worktreePath!, '.agents'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('validates legacy default effort against the live default entry without rewriting stored fields', async () => {
    await ready(); agent.model = 'default'; agent.effort = 'high';
    const file = path.join(project, '.clubhouse', 'agents.json'); await fs.writeFile(file, JSON.stringify([agent]));
    let efforts = ['low', 'high'];
    const list = () => ({ source: 'live' as const, via: 'handshake' as const, fetchedAt: Date.now(), models: [{ id: 'offered-model', label: 'Offered', isDefault: true, efforts }] });
    const codex = { ...provider('codex-cli'), listModels: async () => list(), peekModels: list };
    const before = structuredClone(agent);
    const guard = await managedProviderStartGuard(project, agent, codex, agent.worktreePath!, () => agent);
    expect(guard).not.toThrow(); expect(agent).toEqual(before);
    efforts = ['low']; expect(guard).toThrow('managed_transition_stale');
    await expect(managedProviderStartGuard(project, agent, codex, agent.worktreePath!, () => agent)).rejects.toMatchObject({ code: 'effort_not_offered' });
    agent.model = 'not-offered'; delete agent.effort; await fs.writeFile(file, JSON.stringify([agent]));
    await expect(managedProviderStartGuard(project, agent, codex, agent.worktreePath!, () => agent)).rejects.toMatchObject({ code: 'model_not_offered' });
  });
  it('refuses an unproven Codex alias before creating a marked start guard', async () => {
    await ready(); agent.model = 'offered-model[1m]'; agent.effort = 'high';
    await fs.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([agent]));
    const list = () => ({ source: 'live' as const, via: 'handshake' as const, fetchedAt: Date.now(), models: [{ id: 'offered-model', label: 'Offered', isDefault: true, efforts: ['high'] }] });
    const codex = { ...provider('codex-cli'), listModels: async () => list(), peekModels: list, acceptsModel: (model: string, models: import('../orchestrators/types').ModelList) => ClaudeCodeProvider.prototype.acceptsModel(model, models) };
    const before = structuredClone(agent);
    await expect(managedProviderStartGuard(project, agent, codex, agent.worktreePath!, () => agent)).rejects.toMatchObject({ code: 'model_not_offered' });
    expect(agent).toEqual(before);
  });
  it('refuses native edits, workspace swaps and setup changes after preparation', async () => {
    const guard = await ready();
    await fs.writeFile(path.join(agent.worktreePath!, 'AGENTS.md'), 'custom');
    expect(guard).toThrow();
    await expect(managedProviderStartGuard(project, agent, provider('codex-cli'), agent.worktreePath!, () => agent)).rejects.toMatchObject({ code: 'managed_transition_stale' });
  });
  it('uses current config and grant-derived skills at the last synchronous boundary', async () => {
    const guard = await ready();
    agent.model = 'someone-selected'; expect(guard).toThrow(); delete agent.model;
    const reset = setGrantedSkills(() => ['builtin-skill-prepare-handoff']);
    try { expect(guard).toThrow(); } finally { reset(); }
    await fs.mkdir(path.join(agent.worktreePath!, '.agents', 'skills', 'custom'), { recursive: true });
    expect(guard).toThrow();
  });
  it('rejects changed catalog payloads and wrapper/default evidence before creation', async () => {
    const guard = await ready();
    await fs.writeFile(path.join(state.catalog, 'catalog.json'), '{}'); expect(guard).toThrow();
    await fs.unlink(path.join(state.catalog, 'catalog.json'));
    await fs.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    await fs.writeFile(path.join(project, '.clubhouse', 'settings.json'), JSON.stringify({ launchWrapper: { command: 'custom' } }));
    expect(guard).toThrow();
    await expect(preview()).rejects.toMatchObject({ code: 'managed_delivery_unsupported' });
  });
  it('sees an external saved-config edit even while the in-memory record is unchanged', async () => {
    const guard = await ready();
    await fs.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([{ ...agent, model: 'external' }]));
    expect(guard).toThrow();
    expect(agent.model).toBeUndefined();
  });
  it('refuses a copied marker for a different agent/provider/path and later composition revisions', async () => {
    await ready(); const history = structuredClone(agent.sessionHistory);
    const copied = { ...agent, id: 'other' };
    await expect(managedProviderStartGuard(project, copied, provider('codex-cli'), agent.worktreePath!, () => copied)).rejects.toMatchObject({ code: 'managed_transition_stale' });
    state.revision++;
    await expect(managedProviderStartGuard(project, agent, provider('codex-cli'), agent.worktreePath!, () => agent)).rejects.toMatchObject({ code: 'managed_transition_stale' });
    expect(agent.sessionHistory).toEqual(history);
  });
});

// A helper reaches guided provider changes like any durable agent; on Codex it gets the tool-access note (#3781).
describe.skipIf(!managedProviderPlatformCapability().supported)('a helper\'s guided provider change (#3781)', () => {
  const withNote = () => `${state.text}\n\n${CODEX_HELPER_TOOLS_NOTE}`;
  beforeEach(() => { agent.parentAgentId = 'orchestrator-1'; });
  async function startOnCodex() {
    agent.providerTransition = managedProviderMarker(agent.id, await preview()); agent.orchestrator = 'codex-cli';
    await fs.mkdir(path.join(project, '.clubhouse'), { recursive: true });
    await fs.writeFile(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([agent]));
    return managedProviderStartGuard(project, agent, provider('codex-cli'), agent.worktreePath!, () => agent);
  }

  it('Claude to Codex: the source matches without the note, the target is prepared with it, and the start isn\'t stale', async () => {
    const plan = await preview();
    expect(plan.blocked).toBeNull();
    expect(plan.instructions).toBe(withNote());
    await prepareManagedProviderTransition(plan, async () => {});
    expect(await fs.readFile(plan.targetPath, 'utf8')).toBe(withNote());
    expect(await fs.readFile(plan.sourcePath, 'utf8')).toBe(state.text);
    const guard = await startOnCodex();
    expect(() => guard()).not.toThrow();
  });

  it('a target prepared without the note is stale at the Codex start', async () => {
    await prepareManagedProviderTransition(await preview(), async () => {});
    const guard = await startOnCodex();
    await fs.writeFile(path.join(agent.worktreePath!, 'AGENTS.md'), state.text);
    expect(guard).toThrow();
  });

  it('a source that already has the note conflicts: Claude Code was never given it', async () => {
    await fs.writeFile(path.join(agent.worktreePath!, 'CLAUDE.md'), withNote());
    expect(await preview()).toMatchObject({ blocked: 'managed_source_conflict' });
  });

  it('Codex to Codex (re-establishing the marker) reads the delivered AGENTS.md, note included, as in sync', async () => {
    agent.orchestrator = 'codex-cli';
    await fs.writeFile(path.join(agent.worktreePath!, 'AGENTS.md'), withNote());
    const plan = await previewManagedProviderTransition(project, agent, provider('codex-cli'), provider('codex-cli'), { reestablishMarker: true });
    expect(plan.blocked).toBeNull();
    // Without the note it's not what Codex was given.
    await fs.writeFile(path.join(agent.worktreePath!, 'AGENTS.md'), state.text);
    expect(await previewManagedProviderTransition(project, agent, provider('codex-cli'), provider('codex-cli'), { reestablishMarker: true }))
      .toMatchObject({ blocked: 'managed_source_conflict' });
  });

  it('Codex to Claude Code isn\'t a guided change: the read-only lane refuses it', async () => {
    agent.orchestrator = 'codex-cli';
    await fs.writeFile(path.join(agent.worktreePath!, 'AGENTS.md'), withNote());
    await expect(previewManagedProviderTransition(project, agent, provider('codex-cli'), provider('claude-code')))
      .rejects.toMatchObject({ code: 'managed_delivery_unsupported' });
  });

  it('an agent that isn\'t a helper is unchanged: no note on either side', async () => {
    delete agent.parentAgentId;
    const plan = await preview();
    expect(plan.blocked).toBeNull();
    expect(plan.instructions).toBe(state.text);
  });
});

// These refusal controls run on Windows too; POSIX positive suites above keep their applicability.
describe('unsupported managed platform boundary', () => {
  it('rejects preview/prepare/marker/commit/start before callbacks or native IO and keeps history', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const before = structuredClone(agent);
    const plan = {} as ManagedProviderPlan;
    const callback = vi.fn(async () => {});
    let commit: ReturnType<typeof managedProviderCommitFence>;
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try { commit = managedProviderCommitFence(project, plan); }
    finally { Object.defineProperty(process, 'platform', platform); }
    vi.mocked(fs.open).mockClear(); vi.mocked(fs.lstat).mockClear();
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try {
      await expect(preview()).rejects.toMatchObject({ code: 'managed_platform_unsupported' });
      await expect(prepareManagedProviderTransition(plan, callback)).rejects.toMatchObject({ code: 'managed_platform_unsupported' });
      expect(() => managedProviderMarker(agent.id, plan)).toThrow('managed_platform_unsupported');
      expect(() => managedProviderCommitFence(project, plan)).toThrow('managed_platform_unsupported');
      expect(() => commit!(agent)).toThrow('managed_platform_unsupported');
      await expect(managedProviderStartGuard(project, agent, provider('codex-cli'), agent.worktreePath!, () => agent)).rejects.toMatchObject({ code: 'managed_platform_unsupported' });
      expect(callback).not.toHaveBeenCalled(); expect(fs.open).not.toHaveBeenCalled(); expect(fs.lstat).not.toHaveBeenCalled();
      expect(agent).toEqual(before);
    } finally { Object.defineProperty(process, 'platform', platform); }
    expect(await fs.readFile(path.join(agent.worktreePath!, 'CLAUDE.md'), 'utf8')).toBe(state.text);
    await expect(fs.stat(path.join(agent.worktreePath!, 'AGENTS.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('keeps support advisory, closes unknown platforms, and leaves the generic settings fence usable', async () => {
    expect(managedProviderPlatformCapability('win32')).toMatchObject({ supported: false });
    expect(managedProviderPlatformCapability('unknown')).toMatchObject({ supported: false });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'unknown' });
    try { expect(() => assertManagedProviderPlatform()).toThrow('managed_platform_unsupported'); }
    finally { Object.defineProperty(process, 'platform', platform); }
    const advisory = managedProviderPlatformCapability('win32'); Object.assign(advisory, { current: 'darwin', supported: true, supportedPlatforms: ['win32'] });
    expect(managedProviderPlatformCapability('win32').supported).toBe(false);
    expect(managedProviderPlatformCapability('darwin').supported).toBe(true);
    expect(managedProviderPlatformCapability('linux').supported).toBe(true);
    const generic = providerSettingsCommitFence(project);
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    try { expect(() => assertManagedProviderPlatform()).toThrow('managed_platform_unsupported'); expect(generic).not.toThrow(); } finally { Object.defineProperty(process, 'platform', platform); }
  });
  it.runIf(process.platform === 'win32')('records test-owned Windows metadata for bounded stale-positive triage without admitting the lane', async () => {
    const cwd = agent.worktreePath!; const source = path.join(cwd, 'CLAUDE.md');
    const fields = (s: Awaited<ReturnType<typeof fs.stat>>) => ({ dev: s.dev, ino: s.ino, mode: s.mode, size: s.size, mtime: s.mtimeMs, ctime: s.ctimeMs });
    const asyncRoot = await fs.lstat(cwd); const syncRoot = lstatSync(cwd);
    const handle = await fs.open(source, 'r'); let asyncFile;
    try { asyncFile = fields(await handle.stat()); } finally { await handle.close(); }
    console.log('managed-windows-metadata-diagnostic', JSON.stringify({ scope: 'new test-owned read-only fixture, not original failure capture or equivalence acceptance', cwd,
      asyncReal: await fs.realpath(cwd), syncReal: realpathSync(cwd), asyncRoot: fields(asyncRoot), syncRoot: fields(syncRoot), asyncFile, syncFile: fields(lstatSync(source)) }));
    expect(() => assertManagedProviderPlatform()).toThrow('managed_platform_unsupported');
  });
});
