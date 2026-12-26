import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { CatalogEntry, McpAssetPayload, SkillAssetPayload } from '../../shared/asset-catalog-types';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup } from '../../shared/managed-agents-types';
import type { ManagedMcpDraft } from '../../shared/remote-managed-mcps';
import type { ManagedSkillDraft } from '../../shared/remote-managed-payloads';
import type { ManagedSetupSelection } from '../../shared/remote-managed-setup';
import type { DurableAgentConfig } from '../../shared/types';
import { HostOperationError } from './annex-host-operations';
import { canonicalHash } from './asset-catalog/canonical-hash';
import { BUILTIN_SKILL_IDS } from './managed-agents/builtins';
import { builtinPart, ManagedError } from './managed-agents/service';
import type { ManagedAgentsService, ManagedPartWritePrecondition } from './managed-agents/service';
import { SKILL_PAYLOADS } from './managed-payload-kind';
import {
  createManagedMcpSource,
  createManagedPayloadSource,
  createManagedSkillSource,
  type ManagedPayloadSourceDeps,
} from './managed-payload-source';
import type { createManagedSetupTarget } from './managed-setup-target';

type TargetHandle = Awaited<ReturnType<ReturnType<typeof createManagedSetupTarget>>>;

let tempDir = '';
let catalogDir = '';
let stateDir = '';
let projectPath = '';
let agentsJsonPath = '';
let activeFence = true;

const AGENT_ID = 'durable_agent_1';
const OTHER_AGENT_ID = 'durable_agent_2';
const AGENT_CREATED_AT = '2026-01-01T00:00:00.000Z';
const SKILL_ID = 'skill-1';
const OTHER_SKILL_ID = 'skill-other';
const MCP_ID = 'mcp-1';

const defaultSkillPayload: SkillAssetPayload = {
  skillName: 'test-skill',
  files: [{ path: 'SKILL.md', content: '# Skill instructions' }],
};

const defaultMcpPayload: McpAssetPayload = {
  serverKey: 'my-server',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', 'server'],
  envVars: ['API_KEY'],
  env: { API_KEY: 'secret-value' },
  auth: 'external',
  upstream: { package: 'my-pkg', version: '1.0.0' },
};

const defaultSkillDraft: ManagedSkillDraft = {
  name: 'Updated Skill',
  description: 'Updated description',
  content: {
    skillName: 'updated-skill',
    files: [{ path: 'SKILL.md', content: '# Updated' }],
  },
};

const defaultMcpDraft: ManagedMcpDraft = {
  name: 'Updated MCP',
  description: 'Updated MCP desc',
  content: {
    serverKey: 'updated-server',
    transport: 'stdio',
    command: 'node',
    args: ['index.js'],
    envVars: ['TOKEN'],
  },
};

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: AGENT_ID,
    name: 'Agent One',
    color: 'indigo',
    createdAt: AGENT_CREATED_AT,
    worktreePath: path.join(projectPath, 'wt'),
    managed: {
      version: 1,
      blocks: [],
      skills: [SKILL_ID, OTHER_SKILL_ID],
      mcps: [CLUBHOUSE_MCP_PART_ID, MCP_ID],
    },
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    ...overrides,
  };
}

function makeCatalogEntry(
  id: string,
  kind: 'skill' | 'mcp',
  name: string,
  payload: unknown,
  opts: { revision?: number; builtin?: boolean; deletedAt?: string } = {},
): CatalogEntry {
  const revision = opts.revision ?? 1;
  const projection =
    kind === 'skill'
      ? { kind: 'skill' as const, skillName: (payload as SkillAssetPayload).skillName, filePaths: (payload as SkillAssetPayload).files.map((f) => f.path) }
      : { kind: 'mcp' as const, serverKey: (payload as McpAssetPayload).serverKey, transport: (payload as McpAssetPayload).transport, envVars: (payload as McpAssetPayload).envVars ?? [] };
  return {
    id,
    kind,
    name,
    owner: { kind: 'library' },
    headRevision: revision,
    source: opts.builtin ? { kind: 'builtin', builtinId: id } : { kind: 'user' },
    revisions: [
      {
        revision,
        contentHash: canonicalHash(payload),
        savedAt: '2026-01-01T00:00:00.000Z',
        projection,
      },
    ],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(opts.deletedAt ? { deletedAt: opts.deletedAt } : {}),
  };
}

function writeCatalog(assets: Record<string, unknown>, version = 3): void {
  fs.mkdirSync(catalogDir, { recursive: true });
  fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify({ version, assets }, null, 2));
}

function writeRevision(
  assetId: string,
  kind: 'skill' | 'mcp',
  revision: number,
  payload: unknown,
  envelopeOverrides: Record<string, unknown> = {},
): void {
  const dir = path.join(catalogDir, 'revisions', assetId);
  fs.mkdirSync(dir, { recursive: true });
  const contentHash = canonicalHash(payload);
  fs.writeFileSync(
    path.join(dir, `${revision}.json`),
    JSON.stringify({ assetId, kind, revision, contentHash, payload, ...envelopeOverrides }),
  );
}

function writeState(state: Record<string, unknown>): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify(state, null, 2));
}

function writeAgentsFile(agents: unknown): void {
  fs.mkdirSync(path.dirname(agentsJsonPath), { recursive: true });
  fs.writeFileSync(agentsJsonPath, JSON.stringify(agents, null, 2));
}

let inodeSeq = 0;
function recreateDirWithNewInode(dir: string): void {
  const backup = `${dir}-old-${++inodeSeq}`;
  fs.renameSync(dir, backup);
  fs.cpSync(backup, dir, { recursive: true });
  removeTestTempDirSync(backup);
}

const unloadedSnapshot = (): ReturnType<ManagedPayloadSourceDeps['cached']> => ({
  state: 'unloaded',
  current: () => true,
});

const loadedSnapshot = (
  agents: DurableAgentConfig[],
  sameEntry: () => boolean = () => true,
): ReturnType<ManagedPayloadSourceDeps['cached']> => ({
  state: 'loaded',
  agents,
  current: () => true,
  sameEntry,
});

function makeTargetHandle(overrides: Partial<Record<keyof TargetHandle, unknown>> = {}): TargetHandle {
  const agent = makeAgent();
  const setup: ManagedSetupSelection = {
    blocks: [],
    skills: [SKILL_ID, OTHER_SKILL_ID],
    mcps: [CLUBHOUSE_MCP_PART_ID, MCP_ID],
  };
  return {
    revision: 'target-rev-1',
    setup,
    parts: [],
    publicationCurrent: vi.fn(),
    targetPublicationCurrent: vi.fn(),
    targetCommitCurrent: vi.fn(),
    projectCurrent: vi.fn(),
    projectPath,
    agent,
    close: vi.fn(async () => {}),
    validate: vi.fn(async (next: ManagedSetupSelection) => next),
    apply: vi.fn(async () => ({ applied: true as const, result: { saved: true as const, persistence: 'observed' as const } })),
    ...overrides,
  } as unknown as TargetHandle;
}

function makeDeps(
  targetHandle: TargetHandle,
  overrides: Partial<ManagedPayloadSourceDeps> = {},
  serviceOverrides: Partial<Record<keyof ManagedAgentsService, unknown>> = {},
): Partial<ManagedPayloadSourceDeps> {
  const svc = {
    createPart: vi.fn(),
    updatePart: vi.fn(),
    forkPart: vi.fn(),
    backToShared: vi.fn(),
    saveSetup: vi.fn(),
    consumers: vi.fn(async () => []),
    ...serviceOverrides,
  } as unknown as ManagedAgentsService;
  return {
    target: vi.fn(async () => targetHandle),
    catalogDir: () => catalogDir,
    stateDir: () => stateDir,
    consumers: vi.fn(async () => []),
    service: () => svc,
    cached: vi.fn(() => unloadedSnapshot()),
    flush: vi.fn(async () => {}),
    retire: vi.fn(),
    ...overrides,
  };
}

const currentFence = (): void => {
  if (!activeFence) throw new HostOperationError('managed_skills_authorization_revoked');
};

beforeEach(() => {
  activeFence = true;
  tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'managed-payload-source-test-')));
  catalogDir = path.join(tempDir, 'catalog');
  stateDir = path.join(tempDir, 'state');
  projectPath = path.join(tempDir, 'project');
  agentsJsonPath = path.join(projectPath, '.clubhouse', 'agents.json');

  const skillEntry = makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload);
  const mcpEntry = makeCatalogEntry(MCP_ID, 'mcp', 'Original MCP', defaultMcpPayload);
  writeCatalog({ [SKILL_ID]: skillEntry, [MCP_ID]: mcpEntry });
  writeRevision(SKILL_ID, 'skill', 1, defaultSkillPayload);
  writeRevision(MCP_ID, 'mcp', 1, defaultMcpPayload);
  writeAgentsFile([makeAgent()]);
});

afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(tempDir);
});

describe('preparation, integrity checks, and publication witness', () => {
  it('checks current fence before and after target resolution and maps managed_setup errors', async () => {
    activeFence = false;
    const targetFn = vi.fn();
    const skillSource = createManagedSkillSource({ target: targetFn });
    await expect(skillSource({ projectId: 'p1', agentId: AGENT_ID }, currentFence)).rejects.toThrow(
      'managed_skills_authorization_revoked',
    );
    expect(targetFn).not.toHaveBeenCalled();

    activeFence = true;
    const mcpSource = createManagedMcpSource({
      target: vi.fn(async () => {
        throw new HostOperationError('managed_setup_target_unavailable');
      }),
    });
    await expect(mcpSource({ projectId: 'p1', agentId: AGENT_ID }, currentFence)).rejects.toThrow(
      'managed_mcps_target_unavailable',
    );

    // Final publicationCurrent() during prepare closes target lease on failure.
    const hPubFail = makeTargetHandle({
      targetPublicationCurrent: vi.fn(() => {
        throw new HostOperationError('managed_setup_stale');
      }),
    });
    await expect(
      createManagedSkillSource(makeDeps(hPubFail))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_stale');
    expect(hPubFail.close).toHaveBeenCalledTimes(1);

    // Final current() at end of prepare closes target lease on failure and awaits close completion.
    let closeStarted!: () => void;
    const onCloseStarted = new Promise<void>((resolve) => {
      closeStarted = resolve;
    });
    let resolveClose!: () => void;
    const closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });
    const hFenceFail = makeTargetHandle({
      close: vi.fn(() => {
        closeStarted();
        return closePromise;
      }),
    });
    let calls = 0;
    const lateFailFence = () => {
      calls++;
      if (calls >= 2) throw new HostOperationError('managed_skills_authorization_revoked');
    };
    let settled = false;
    const pending = createManagedSkillSource(makeDeps(hFenceFail))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      lateFailFence,
    ).catch((err: unknown) => {
      settled = true;
      throw err;
    });
    await onCloseStarted;
    await Promise.resolve();
    await Promise.resolve();
    expect(hFenceFail.close).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    resolveClose();
    await expect(pending).rejects.toThrow('managed_skills_authorization_revoked');
    expect(settled).toBe(true);
  });

  it('closes target lease when preparation fails on malformed catalog, revision mismatch, metadata, parseDraft, or agents', async () => {
    // 1. Corrupt catalog.
    const h1 = makeTargetHandle();
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'S', defaultSkillPayload) }, 999);
    await expect(
      createManagedSkillSource(makeDeps(h1))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_unavailable');
    expect(h1.close).toHaveBeenCalledTimes(1);

    // 2. Revision hash mismatch.
    const h2 = makeTargetHandle();
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'S', defaultSkillPayload) });
    writeRevision(SKILL_ID, 'skill', 1, { ...defaultSkillPayload, skillName: 'tampered' });
    await expect(
      createManagedSkillSource(makeDeps(h2))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_unavailable');
    expect(h2.close).toHaveBeenCalledTimes(1);

    // 3. Revision assetId mismatch.
    const h3 = makeTargetHandle();
    writeRevision(SKILL_ID, 'skill', 1, defaultSkillPayload, { assetId: 'other-skill' });
    await expect(
      createManagedSkillSource(makeDeps(h3))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_unavailable');
    expect(h3.close).toHaveBeenCalledTimes(1);

    // 3b. Revision number mismatch with matching assetId and payload hash.
    const h3b = makeTargetHandle();
    writeRevision(SKILL_ID, 'skill', 1, defaultSkillPayload, { revision: 2 });
    await expect(
      createManagedSkillSource(makeDeps(h3b))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_unavailable');
    expect(h3b.close).toHaveBeenCalledTimes(1);

    // 4. Falsy non-nullish part metadata ('' -> ?? retains '' and fails isRecord).
    const h4 = makeTargetHandle();
    writeRevision(SKILL_ID, 'skill', 1, defaultSkillPayload);
    writeState({ version: 1, parts: { [SKILL_ID]: '' } });
    await expect(
      createManagedSkillSource(makeDeps(h4))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_unavailable');
    expect(h4.close).toHaveBeenCalledTimes(1);

    // 5. Falsy non-nullish description (false -> ?? retains false and fails kind.parseDraft).
    const h5 = makeTargetHandle();
    writeState({ version: 1, parts: { [SKILL_ID]: { description: false } } });
    await expect(
      createManagedSkillSource(makeDeps(h5))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_invalid_payload');
    expect(h5.close).toHaveBeenCalledTimes(1);

    // 6. Invalid name fails kind.parseDraft during prepare.
    const h6 = makeTargetHandle();
    writeState({ version: 1, parts: {} });
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', '', defaultSkillPayload) });
    await expect(
      createManagedSkillSource(makeDeps(h6))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_invalid_payload');
    expect(h6.close).toHaveBeenCalledTimes(1);

    // 7. Non-array agents.json.
    const h7 = makeTargetHandle();
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });
    writeAgentsFile({ notAnArray: true });
    await expect(
      createManagedSkillSource(makeDeps(h7))({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence),
    ).rejects.toThrow('managed_skills_unavailable');
    expect(h7.close).toHaveBeenCalledTimes(1);

    // 8. Cached agents state is too_large.
    const h8 = makeTargetHandle();
    writeAgentsFile([makeAgent()]);
    await expect(
      createManagedSkillSource(makeDeps(h8, { cached: () => ({ state: 'too_large' as const }) }))(
        { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
        currentFence,
      ),
    ).rejects.toThrow('managed_skills_unavailable');
    expect(h8.close).toHaveBeenCalledTimes(1);
  });

  it('invokes kind.parseDraft with preserve=true during preparation', async () => {
    const parseDraft = vi.fn(SKILL_PAYLOADS.parseDraft);
    const customKind = { ...SKILL_PAYLOADS, parseDraft };
    await createManagedPayloadSource(customKind, makeDeps(makeTargetHandle()))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect(parseDraft).toHaveBeenCalledWith(expect.any(Buffer), { builtin: false, preserve: true });
  });

  it('resolves forkedFrom only for live same-kind origin and strips secret MCP fields via visible()', async () => {
    const originSkill = makeCatalogEntry('origin-skill', 'skill', 'Origin', defaultSkillPayload);
    const deletedOrigin = makeCatalogEntry('deleted-skill', 'skill', 'Deleted', defaultSkillPayload, {
      deletedAt: '2026-01-02T00:00:00.000Z',
    });
    const childSkill = makeCatalogEntry(SKILL_ID, 'skill', 'Child Skill', defaultSkillPayload);
    const mcpEntry = makeCatalogEntry(MCP_ID, 'mcp', 'Original MCP', defaultMcpPayload);
    writeCatalog({
      'origin-skill': originSkill,
      'deleted-skill': deletedOrigin,
      [SKILL_ID]: childSkill,
      [MCP_ID]: mcpEntry,
    });
    writeState({
      version: 1,
      parts: {
        [SKILL_ID]: { description: 'Custom desc', forkedFrom: 'origin-skill' },
        [MCP_ID]: { description: 'MCP desc', forkedFrom: 'origin-skill' },
      },
      templates: {
        'tpl-1': { name: 'Dev Template', setup: { blocks: [], skills: [SKILL_ID], mcps: [MCP_ID] } },
      },
    });

    const h1 = makeTargetHandle();
    const skillPrepared = await createManagedSkillSource(
      makeDeps(h1, { consumers: async () => [{ agentId: AGENT_ID, agentName: 'Agent One', projectName: 'Proj', projectPath, color: 'indigo', running: true }] }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);

    expect(skillPrepared.part).toMatchObject({
      id: SKILL_ID,
      name: 'Child Skill',
      description: 'Custom desc',
      forkedFrom: 'origin-skill',
      builtin: false,
    });
    expect(skillPrepared.selected).toBe(true);
    expect(skillPrepared.consumers).toEqual([{ name: 'Agent One', project: 'Proj', running: true }]);
    expect(skillPrepared.templates).toEqual(['Dev Template']);

    const h2 = makeTargetHandle();
    const mcpPrepared = await createManagedMcpSource(makeDeps(h2))(
      { projectId: 'p1', agentId: AGENT_ID, partId: MCP_ID },
      currentFence,
    );
    expect(mcpPrepared.part?.forkedFrom).toBeUndefined();
    expect(mcpPrepared.part?.content).toEqual({
      serverKey: 'my-server',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server'],
      envVars: ['API_KEY'],
    });
    expect('env' in (mcpPrepared.part?.content ?? {})).toBe(false);
    expect('auth' in (mcpPrepared.part?.content ?? {})).toBe(false);

    writeState({ version: 1, parts: { [SKILL_ID]: { description: 'Desc', forkedFrom: 'deleted-skill' } } });
    const h3 = makeTargetHandle();
    const deletedOriginPrepared = await createManagedSkillSource(makeDeps(h3))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect(deletedOriginPrepared.part?.forkedFrom).toBeUndefined();
  });

  it('uses builtinPart description for known builtins and empty string fallback for unlisted builtins', async () => {
    const builtinId = BUILTIN_SKILL_IDS.build;
    const expectedBuiltinDesc = builtinPart(builtinId)!.description;
    expect(expectedBuiltinDesc.length).toBeGreaterThan(0);

    const unlistedBuiltinId = 'builtin-skill-unlisted';
    writeCatalog({
      [builtinId]: makeCatalogEntry(builtinId, 'skill', 'Build', defaultSkillPayload, { builtin: true }),
      [unlistedBuiltinId]: makeCatalogEntry(unlistedBuiltinId, 'skill', 'Unlisted', defaultSkillPayload, { builtin: true }),
    });
    writeRevision(builtinId, 'skill', 1, defaultSkillPayload);
    writeRevision(unlistedBuiltinId, 'skill', 1, defaultSkillPayload);
    writeState({ version: 1, parts: { [builtinId]: { description: 'ignored custom' } } });

    const known = await createManagedSkillSource(makeDeps(makeTargetHandle()))(
      { projectId: 'p1', agentId: AGENT_ID, partId: builtinId },
      currentFence,
    );
    expect(known.part?.builtin).toBe(true);
    expect(known.part?.description).toBe(expectedBuiltinDesc);
    expect(known.selected).toBe(false);

    const unlisted = await createManagedSkillSource(makeDeps(makeTargetHandle()))(
      { projectId: 'p1', agentId: AGENT_ID, partId: unlistedBuiltinId },
      currentFence,
    );
    expect(unlisted.part?.description).toBe('');
  });

  it('invalidates publicationCurrent on disk file changes and all cache transitions', async () => {
    writeState({ version: 1, parts: { [SKILL_ID]: { description: 'Desc' } } });

    // Start unloaded (sameEntry === undefined) to test too_large independently of sameEntry.
    let unloadedCache: ReturnType<ManagedPayloadSourceDeps['cached']> = unloadedSnapshot();
    const unloadedPrepared = await createManagedSkillSource(makeDeps(makeTargetHandle(), { cached: () => unloadedCache }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect(() => unloadedPrepared.publicationCurrent()).not.toThrow();
    unloadedCache = { state: 'too_large' };
    expect(() => unloadedPrepared.publicationCurrent()).toThrow('managed_skills_stale');
    unloadedCache = unloadedSnapshot();

    // Individual disk witnesses: catalog, metadata, revision, primary.
    const checkFileWitness = async (mutate: () => void) => {
      const prepared = await createManagedSkillSource(makeDeps(makeTargetHandle()))(
        { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
        currentFence,
      );
      expect(() => prepared.publicationCurrent()).not.toThrow();
      mutate();
      expect(() => prepared.publicationCurrent()).toThrow();
    };

    await checkFileWitness(() => {
      writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Changed Name', defaultSkillPayload) });
    });
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });

    await checkFileWitness(() => {
      writeState({ version: 1, parts: { [SKILL_ID]: { description: 'Changed Desc' } } });
    });

    await checkFileWitness(() => {
      writeRevision(SKILL_ID, 'skill', 1, { ...defaultSkillPayload, skillName: 'changed-skill' });
    });
    writeRevision(SKILL_ID, 'skill', 1, defaultSkillPayload);

    await checkFileWitness(() => {
      writeAgentsFile([makeAgent({ name: 'Disk Changed' })]);
    });
    writeAgentsFile([makeAgent()]);

    // Loaded cache witness transitions.
    const warmAgent = makeAgent({ model: 'warm-model' });
    let sameEntryOk = true;
    let cacheState: ReturnType<ManagedPayloadSourceDeps['cached']> = loadedSnapshot([warmAgent], () => sameEntryOk);
    const h = makeTargetHandle();
    const prepared = await createManagedSkillSource(makeDeps(h, { cached: () => cacheState }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    const unloadedRev = (
      await createManagedSkillSource(makeDeps(makeTargetHandle()))(
        { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
        currentFence,
      )
    ).revision;
    // Loaded warm cache agents are used in revision instead of disk agents.
    expect(prepared.revision).not.toBe(unloadedRev);

    expect(() => prepared.publicationCurrent()).not.toThrow();
    sameEntryOk = false;
    expect(() => prepared.publicationCurrent()).toThrow('managed_skills_stale');
    sameEntryOk = true;

    cacheState = loadedSnapshot([makeAgent({ name: 'Changed' })]);
    expect(() => prepared.publicationCurrent()).toThrow('managed_skills_stale');

    cacheState = unloadedSnapshot();
    expect(() => prepared.publicationCurrent()).toThrow('managed_skills_stale');

    cacheState = loadedSnapshot([warmAgent]);
    vi.mocked(h.targetPublicationCurrent).mockImplementation(() => {
      throw new HostOperationError('managed_setup_stale');
    });
    expect(() => prepared.publicationCurrent()).toThrow('managed_skills_stale');
  });
});

describe('validate() and selectionPolicies()', () => {
  it('enforces action/part compatibility, MCP fork ban, draft requirement, and name uniqueness rules', async () => {
    const existingOther = makeCatalogEntry('skill-2', 'skill', 'Taken Name', defaultSkillPayload);
    // Two skills already sharing 'Original Skill' prove update keeping part.name skips checkPartName.
    const dupSibling = makeCatalogEntry('skill-dup', 'skill', 'Original Skill', defaultSkillPayload);
    const mainSkill = makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload);
    writeCatalog({ [SKILL_ID]: mainSkill, 'skill-2': existingOther, 'skill-dup': dupSibling });

    const createPrepared = await createManagedSkillSource(makeDeps(makeTargetHandle()))(
      { projectId: 'p1', agentId: AGENT_ID },
      currentFence,
    );
    expect(() => createPrepared.validate('update', defaultSkillDraft)).toThrow('managed_skills_invalid');
    expect(() => createPrepared.validate('create')).toThrow('managed_skills_invalid');
    expect(() => createPrepared.validate('create', { ...defaultSkillDraft, name: 'Taken Name' })).toThrow(
      'managed_skills_name_taken',
    );
    expect(createPrepared.validate('create', defaultSkillDraft)).toEqual(defaultSkillDraft);

    const partPrepared = await createManagedSkillSource(makeDeps(makeTargetHandle()))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect(() => partPrepared.validate('create', defaultSkillDraft)).toThrow('managed_skills_invalid');
    expect(() => partPrepared.validate('back_to_shared')).toThrow('managed_skills_invalid');
    expect(() => partPrepared.validate('update')).toThrow('managed_skills_invalid');
    expect(() => partPrepared.validate('update', { ...defaultSkillDraft, name: 'Taken Name' })).toThrow(
      'managed_skills_name_taken',
    );
    // Keeping exact existing name skips checkPartName even when a sibling shares that name.
    expect(partPrepared.validate('update', { ...defaultSkillDraft, name: 'Original Skill' })).toEqual({
      ...defaultSkillDraft,
      name: 'Original Skill',
    });
    expect(partPrepared.validate('fork')).toEqual({
      name: 'Original Skill',
      description: '',
      content: defaultSkillPayload,
    });

    // Clubhouse MCP cannot be forked or updated.
    const clubhouseMcpPayload: McpAssetPayload = { serverKey: 'clubhouse', transport: 'stdio', command: 'clubhouse' };
    writeCatalog({ [CLUBHOUSE_MCP_PART_ID]: makeCatalogEntry(CLUBHOUSE_MCP_PART_ID, 'mcp', 'Clubhouse', clubhouseMcpPayload, { builtin: true }) });
    writeRevision(CLUBHOUSE_MCP_PART_ID, 'mcp', 1, clubhouseMcpPayload);
    const chPrepared = await createManagedMcpSource(makeDeps(makeTargetHandle()))(
      { projectId: 'p1', agentId: AGENT_ID, partId: CLUBHOUSE_MCP_PART_ID },
      currentFence,
    );
    expect(() => chPrepared.validate('fork')).toThrow('managed_mcps_invalid');
    expect(() => chPrepared.validate('update', defaultMcpDraft)).toThrow('managed_mcps_invalid');
  });

  it('validates disk and warm-cache agent row identity and stored execution policy independently', async () => {
    // 1. Multiple unrelated/non-record rows on disk alongside the single matching target row pass.
    writeAgentsFile([
      null,
      makeAgent({ id: OTHER_AGENT_ID, createdAt: AGENT_CREATED_AT }),
      makeAgent({ id: AGENT_ID, createdAt: '2025-01-01T00:00:00.000Z' }),
      makeAgent(),
    ]);
    const mixedPrepared = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {
        cached: () => loadedSnapshot([makeAgent()]),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    expect(() => mixedPrepared.validate('fork')).not.toThrow();

    // 2. Duplicate target rows on disk fail selectionPolicies.
    writeAgentsFile([makeAgent(), makeAgent()]);
    const dupPrepared = await createManagedSkillSource(makeDeps(makeTargetHandle()))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect(() => dupPrepared.validate('fork')).toThrow('managed_skills_unavailable');

    // 3. Valid disk row but warm cache missing matching createdAt fails selectionPolicies.
    writeAgentsFile([makeAgent()]);
    const missingCached = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {
        cached: () => loadedSnapshot([makeAgent({ createdAt: '2025-01-01T00:00:00.000Z' })]),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    expect(() => missingCached.validate('fork')).toThrow('managed_skills_unavailable');

    // 3b. Valid disk row but warm cache row has matching createdAt and different id fails selectionPolicies.
    const wrongIdCached = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {
        cached: () => loadedSnapshot([makeAgent({ id: OTHER_AGENT_ID, createdAt: AGENT_CREATED_AT })]),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    expect(() => wrongIdCached.validate('fork')).toThrow('managed_skills_unavailable');

    // 4. Corrupt disk policy with valid warm cache policy fails (proves rows[0] validated).
    writeAgentsFile([makeAgent({ sandbox: null as unknown as DurableAgentConfig['sandbox'] })]);
    const serviceFn = vi.fn();
    const retire = vi.fn();
    const corruptDisk = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {
        retire,
        service: serviceFn,
        cached: () => loadedSnapshot([makeAgent()]),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    expect(() => corruptDisk.validate('fork')).toThrow('managed_skills_unavailable');
    await expect(corruptDisk.apply('fork', undefined, currentFence)).rejects.toThrow('managed_skills_unavailable');
    expect(serviceFn).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
    // Update is allowed even with corrupt stored execution policy.
    expect(corruptDisk.validate('update', defaultSkillDraft)).toEqual(defaultSkillDraft);

    // 5. Valid disk policy with corrupt warm cache policy fails (proves resulting validated).
    writeAgentsFile([makeAgent()]);
    const corruptCache = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {
        cached: () =>
          loadedSnapshot([makeAgent({ approvalPolicy: null as unknown as DurableAgentConfig['approvalPolicy'] })]),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    expect(() => corruptCache.validate('fork')).toThrow('managed_skills_unavailable');

    // 6. Captures a deep clone of warm cache agents so in-place live mutation cannot corrupt validate()
    // and is detected as stale by publicationCurrent().
    const warm = makeAgent();
    const clonedPrepared = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {
        cached: () => loadedSnapshot([warm]),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    warm.approvalPolicy = null as unknown as DurableAgentConfig['approvalPolicy'];
    expect(() => clonedPrepared.validate('fork')).not.toThrow();
    expect(() => clonedPrepared.publicationCurrent()).toThrow('managed_skills_stale');
  });
});

describe('apply() guarded writes, partial outcomes, and retirement', () => {
  it('applies create end-to-end and skips selectedTargetCurrent once setup is accepted', async () => {
    const newId = 'skill-created';
    const newEntry = makeCatalogEntry(newId, 'skill', defaultSkillDraft.name, defaultSkillDraft.content);
    const flush = vi.fn(async () => {});
    const originalDiskText = fs.readFileSync(agentsJsonPath, 'utf8');
    // Simulate real targetPublicationCurrent failing once agents.json changes after setup acceptance.
    const targetHandle = makeTargetHandle({
      targetPublicationCurrent: vi.fn(() => {
        if (fs.readFileSync(agentsJsonPath, 'utf8') !== originalDiskText) {
          throw new HostOperationError('managed_setup_stale');
        }
      }),
    });

    const createPart = vi.fn(async (input, _opts, guard?: ManagedPartWritePrecondition) => {
      expect(input).toEqual({
        name: defaultSkillDraft.name,
        description: defaultSkillDraft.description,
        content: { kind: 'skill', ...defaultSkillDraft.content },
      });
      guard?.catalog?.check();
      guard?.catalog?.effect?.('catalog');
      const currentCatalog = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
      currentCatalog.assets[newId] = newEntry;
      fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(currentCatalog));
      guard?.catalog?.committed?.(newEntry);

      await guard?.metadata?.prepare?.();
      guard?.metadata?.check();
      const stateBody = JSON.stringify({ version: 1, parts: { [newId]: { description: defaultSkillDraft.description } } });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'state.json'), stateBody);
      guard?.metadata?.atomicCommitted?.(stateBody);
      return { id: newId };
    });

    const saveSetup = vi.fn(async (_root, _agentId, next: ManagedSetupSelection, opts?: { precondition?: ManagedPartWritePrecondition['setup'] }) => {
      await opts?.precondition?.prepare?.();
      const agentBefore = makeAgent();
      opts?.precondition?.check?.(agentBefore);
      const updatedAgent: DurableAgentConfig = {
        ...agentBefore,
        managed: { version: 1, ...next } as ManagedAgentSetup,
      };
      writeAgentsFile([updatedAgent]);
      opts?.precondition?.accepted?.(updatedAgent);
    });

    const prepared = await createManagedSkillSource(makeDeps(targetHandle, { flush }, { createPart, saveSetup }))(
      { projectId: 'p1', agentId: AGENT_ID },
      currentFence,
    );

    const outcome = await prepared.apply('create', defaultSkillDraft, currentFence);
    expect(outcome).toEqual({
      applied: true,
      result: {
        partId: newId,
        complete: true,
        catalog: 'committed',
        metadata: 'saved',
        selection: 'observed',
      },
    });
    expect(flush).toHaveBeenCalledWith(projectPath);
    expect(saveSetup).toHaveBeenCalledWith(
      projectPath,
      AGENT_ID,
      { blocks: [], skills: [SKILL_ID, OTHER_SKILL_ID, newId], mcps: [CLUBHOUSE_MCP_PART_ID, MCP_ID] },
      expect.objectContaining({ precondition: expect.any(Object) }),
    );
  });

  it('applies update even on corrupt execution policy without flushing agents.json', async () => {
    writeAgentsFile([makeAgent({ sandbox: null as unknown as DurableAgentConfig['sandbox'] })]);
    const flush = vi.fn(async () => {});
    const updatedEntry = makeCatalogEntry(SKILL_ID, 'skill', defaultSkillDraft.name, defaultSkillDraft.content, { revision: 2 });
    const updatePart = vi.fn(async (input, guard?: ManagedPartWritePrecondition) => {
      expect(input).toEqual({
        id: SKILL_ID,
        expectedRevision: 1,
        expectedName: 'Original Skill',
        expectedDescription: '',
        name: defaultSkillDraft.name,
        description: defaultSkillDraft.description,
        content: { kind: 'skill', ...defaultSkillDraft.content },
      });
      guard?.catalog?.check();
      guard?.catalog?.effect?.('catalog');
      const currentCatalog = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
      currentCatalog.assets[SKILL_ID] = updatedEntry;
      fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(currentCatalog));
      guard?.catalog?.committed?.(updatedEntry);
      const stateBody = JSON.stringify({ version: 1, parts: { [SKILL_ID]: { description: defaultSkillDraft.description } } });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'state.json'), stateBody);
      guard?.metadata?.atomicCommitted?.(stateBody);
    });

    const prepared = await createManagedSkillSource(makeDeps(makeTargetHandle(), { flush }, { updatePart }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );

    const outcome = await prepared.apply('update', defaultSkillDraft, currentFence);
    expect(outcome).toEqual({
      applied: true,
      result: {
        partId: SKILL_ID,
        complete: true,
        catalog: 'committed',
        metadata: 'saved',
        selection: 'not_requested',
      },
    });
    expect(flush).not.toHaveBeenCalled();
  });

  it('applies fork end-to-end replacing only target partId in expected setup', async () => {
    const forkedId = 'skill-forked';
    const forkedEntry = makeCatalogEntry(forkedId, 'skill', 'Original Skill (copy)', defaultSkillPayload);
    const forkPart = vi.fn(async (input, guard?: ManagedPartWritePrecondition) => {
      expect(input).toEqual({ id: SKILL_ID, agent: { projectPath, agentId: AGENT_ID } });
      guard?.catalog?.check();
      guard?.catalog?.effect?.('catalog');
      const currentCatalog = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
      currentCatalog.assets[forkedId] = forkedEntry;
      fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(currentCatalog));
      guard?.catalog?.committed?.(forkedEntry);

      const stateBody = JSON.stringify({ version: 1, parts: { [forkedId]: { forkedFrom: SKILL_ID } } });
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'state.json'), stateBody);
      guard?.metadata?.atomicCommitted?.(stateBody);

      const before = makeAgent();
      guard?.setup?.check?.(before);
      const after: DurableAgentConfig = {
        ...before,
        managed: { version: 1, blocks: [], skills: [forkedId, OTHER_SKILL_ID], mcps: [CLUBHOUSE_MCP_PART_ID, MCP_ID] },
      };
      writeAgentsFile([after]);
      guard?.setup?.accepted?.(after);
    });

    const prepared = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { forkPart }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    const outcome = await prepared.apply('fork', undefined, currentFence);
    expect(outcome).toEqual({
      applied: true,
      result: {
        partId: forkedId,
        complete: true,
        catalog: 'committed',
        metadata: 'saved',
        selection: 'observed',
      },
    });
  });

  it('applies back_to_shared preserving sibling agents and sibling skills in expected setup', async () => {
    const otherAgent = makeAgent({ id: OTHER_AGENT_ID, name: 'Sibling Agent' });
    writeAgentsFile([otherAgent, makeAgent()]);
    const originSkill = makeCatalogEntry('origin-skill', 'skill', 'Origin', defaultSkillPayload);
    writeCatalog({
      'origin-skill': originSkill,
      [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Forked', defaultSkillPayload),
    });
    writeState({ version: 1, parts: { [SKILL_ID]: { description: '', forkedFrom: 'origin-skill' } } });

    const backToShared = vi.fn(async (input, guard?: ManagedPartWritePrecondition) => {
      expect(input).toEqual({ projectPath, agentId: AGENT_ID, id: SKILL_ID });
      const before = makeAgent();
      guard?.setup?.check?.(before);
      const after: DurableAgentConfig = {
        ...before,
        managed: { version: 1, blocks: [], skills: ['origin-skill', OTHER_SKILL_ID], mcps: [CLUBHOUSE_MCP_PART_ID, MCP_ID] },
      };
      writeAgentsFile([otherAgent, after]);
      guard?.setup?.accepted?.(after);
    });

    const prepared = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { backToShared }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    const outcome = await prepared.apply('back_to_shared', undefined, currentFence);
    expect(outcome).toEqual({
      applied: true,
      result: {
        partId: SKILL_ID,
        complete: true,
        catalog: 'not_changed',
        metadata: 'not_changed',
        selection: 'observed',
      },
    });
  });

  it('enforces all pre-action, mid-action, post-action, and post-flush fences and file witnesses', async () => {
    writeState({ version: 1, parts: { [SKILL_ID]: { description: '' } } });

    // 1. Pre-action fence failure prevents service invocation.
    const updatePart = vi.fn();
    const prepared1 = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { updatePart }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    await expect(
      prepared1.apply('update', defaultSkillDraft, () => {
        throw new HostOperationError('managed_skills_authorization_revoked');
      }),
    ).rejects.toThrow('managed_skills_authorization_revoked');
    expect(updatePart).not.toHaveBeenCalled();

    // 2. projectCurrent failure inside check() rejects apply.
    const hProjFail = makeTargetHandle();
    const prepared2 = await createManagedSkillSource(makeDeps(hProjFail, {}, { updatePart }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    vi.mocked(hProjFail.projectCurrent).mockImplementation(() => {
      throw new HostOperationError('managed_setup_stale');
    });
    await expect(prepared2.apply('update', defaultSkillDraft, currentFence)).rejects.toThrow('managed_skills_stale');

    // 3. targetPublicationCurrent failure before acceptance rejects apply.
    const hTargetFail = makeTargetHandle();
    const prepared3 = await createManagedSkillSource(makeDeps(hTargetFail, {}, { updatePart }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    vi.mocked(hTargetFail.targetPublicationCurrent).mockImplementation(() => {
      throw new HostOperationError('managed_setup_stale');
    });
    await expect(prepared3.apply('update', defaultSkillDraft, currentFence)).rejects.toThrow('managed_skills_stale');

    // 4. Each file witness in effectCurrent() rejects apply when modified on disk.
    const assertEffectMutatedFails = async (mutate: () => void) => {
      const p = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { updatePart }))(
        { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
        currentFence,
      );
      mutate();
      await expect(p.apply('update', defaultSkillDraft, currentFence)).rejects.toThrow();
    };
    await assertEffectMutatedFails(() => writeAgentsFile([makeAgent({ name: 'Mutated' })]));
    writeAgentsFile([makeAgent()]);
    await assertEffectMutatedFails(() => writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Mut', defaultSkillPayload) }));
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });
    await assertEffectMutatedFails(() => writeState({ version: 1, parts: { [SKILL_ID]: { description: 'Mut' } } }));
    await assertEffectMutatedFails(() => writeRevision(SKILL_ID, 'skill', 1, { ...defaultSkillPayload, skillName: 'mut' }));
    writeRevision(SKILL_ID, 'skill', 1, defaultSkillPayload);

    // 5. Fence failure between createPart and saveSetup aborts before saveSetup and retains created.id.
    const saveSetup = vi.fn();
    let failNow = false;
    const createPartNoCommit = vi.fn(async (_in, _o, guard?: ManagedPartWritePrecondition) => {
      guard?.catalog?.effect?.('catalog');
      failNow = true;
      return { id: 'created-id-only' };
    });
    const preparedCreate = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { createPart: createPartNoCommit, saveSetup }))(
      { projectId: 'p1', agentId: AGENT_ID },
      currentFence,
    );
    const midRes = await preparedCreate.apply('create', defaultSkillDraft, () => {
      if (failNow) throw new HostOperationError('managed_skills_authorization_revoked');
    });
    expect(saveSetup).not.toHaveBeenCalled();
    expect(midRes).toEqual({
      applied: null,
      result: {
        partId: 'created-id-only',
        complete: false,
        catalog: 'unknown',
        metadata: 'unknown',
        selection: 'unknown',
      },
      error: 'managed_skills_partial_or_unknown',
    });

    // 6. Fence failure after action before flush prevents flush; fence failure inside flush marks partial_or_unknown.
    const originSkill = makeCatalogEntry('origin-skill', 'skill', 'Origin', defaultSkillPayload);
    writeCatalog({
      'origin-skill': originSkill,
      [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Forked', defaultSkillPayload),
    });
    writeState({ version: 1, parts: { [SKILL_ID]: { description: '', forkedFrom: 'origin-skill' } } });

    const runBackToSharedFence = async (stage: 'beforeFlush' | 'inFlush') => {
      let tripped = false;
      const flush = vi.fn(async () => {
        if (stage === 'inFlush') tripped = true;
      });
      const backToShared = vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
        const before = makeAgent();
        guard?.setup?.check?.(before);
        const after: DurableAgentConfig = {
          ...before,
          managed: { version: 1, blocks: [], skills: ['origin-skill', OTHER_SKILL_ID], mcps: [CLUBHOUSE_MCP_PART_ID, MCP_ID] },
        };
        writeAgentsFile([after]);
        guard?.setup?.accepted?.(after);
        if (stage === 'beforeFlush') tripped = true;
      });
      const p = await createManagedSkillSource(makeDeps(makeTargetHandle(), { flush }, { backToShared }))(
        { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
        currentFence,
      );
      const outcome = await p.apply('back_to_shared', undefined, () => {
        if (tripped) throw new HostOperationError('managed_skills_authorization_revoked');
      });
      return { outcome, flush };
    };

    const beforeFlush = await runBackToSharedFence('beforeFlush');
    expect(beforeFlush.flush).not.toHaveBeenCalled();
    expect(beforeFlush.outcome).toEqual({
      applied: true,
      result: {
        partId: SKILL_ID,
        complete: false,
        catalog: 'not_changed',
        metadata: 'not_changed',
        selection: 'unknown',
      },
      error: 'managed_skills_partial_or_unknown',
    });
    writeAgentsFile([makeAgent()]);

    const inFlush = await runBackToSharedFence('inFlush');
    expect(inFlush.flush).toHaveBeenCalledTimes(1);
    expect(inFlush.outcome).toEqual({
      applied: true,
      result: {
        partId: SKILL_ID,
        complete: false,
        catalog: 'not_changed',
        metadata: 'not_changed',
        selection: 'unknown',
      },
      error: 'managed_skills_partial_or_unknown',
    });

    // 7. Tripping fence immediately before catalog.check, metadata.prepare, and setup.persistence.check
    // each independently blocks the subsequent stage.
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });
    writeState({ version: 1, parts: {} });
    writeAgentsFile([makeAgent()]);

    // 7a. catalog.check blocks catalog.effect when fence trips right before it.
    let tripCatalogCheck = false;
    const afterCatalogCheck = vi.fn();
    const pCatCheck = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {}, {
        createPart: vi.fn(async (_in, _o, guard?: ManagedPartWritePrecondition) => {
          tripCatalogCheck = true;
          guard?.catalog?.check();
          afterCatalogCheck();
          return { id: 'unreachable' };
        }),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID }, currentFence);
    await expect(
      pCatCheck.apply('create', defaultSkillDraft, () => {
        if (tripCatalogCheck) throw new HostOperationError('managed_skills_authorization_revoked');
      }),
    ).rejects.toThrow('managed_skills_authorization_revoked');
    expect(afterCatalogCheck).not.toHaveBeenCalled();

    // 7b. metadata.prepare blocks metadata write when fence trips right before it.
    let tripMetaPrepare = false;
    const afterMetaPrepare = vi.fn();
    const metaCheckEntry = makeCatalogEntry('skill-meta-guard', 'skill', defaultSkillDraft.name, defaultSkillDraft.content);
    const pMetaPrepare = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {}, {
        createPart: vi.fn(async (_in, _o, guard?: ManagedPartWritePrecondition) => {
          guard?.catalog?.check();
          guard?.catalog?.effect?.('catalog');
          const cat = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
          cat.assets['skill-meta-guard'] = metaCheckEntry;
          fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(cat));
          guard?.catalog?.committed?.(metaCheckEntry);
          tripMetaPrepare = true;
          await guard?.metadata?.prepare?.();
          afterMetaPrepare();
          return { id: 'skill-meta-guard' };
        }),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID }, currentFence);
    const metaOutcome = await pMetaPrepare.apply('create', defaultSkillDraft, () => {
      if (tripMetaPrepare) throw new HostOperationError('managed_skills_authorization_revoked');
    });
    expect(afterMetaPrepare).not.toHaveBeenCalled();
    expect(metaOutcome).toEqual({
      applied: true,
      result: {
        partId: 'skill-meta-guard',
        complete: false,
        catalog: 'committed',
        metadata: 'unknown',
        selection: 'unknown',
      },
      error: 'managed_skills_partial_or_unknown',
    });

    // 7c. metadata.check blocks metadata atomicCommitted when fence trips right before it.
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });
    let tripMetaCheck = false;
    const afterMetaCheck = vi.fn();
    const metaCheckEntry2 = makeCatalogEntry('skill-meta-check-guard', 'skill', defaultSkillDraft.name, defaultSkillDraft.content);
    const pMetaCheck = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {}, {
        createPart: vi.fn(async (_in, _o, guard?: ManagedPartWritePrecondition) => {
          guard?.catalog?.check();
          guard?.catalog?.effect?.('catalog');
          const cat = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
          cat.assets['skill-meta-check-guard'] = metaCheckEntry2;
          fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(cat));
          guard?.catalog?.committed?.(metaCheckEntry2);
          await guard?.metadata?.prepare?.();
          tripMetaCheck = true;
          guard?.metadata?.check();
          afterMetaCheck();
          return { id: 'skill-meta-check-guard' };
        }),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID }, currentFence);
    const metaCheckOutcome = await pMetaCheck.apply('create', defaultSkillDraft, () => {
      if (tripMetaCheck) throw new HostOperationError('managed_skills_authorization_revoked');
    });
    expect(afterMetaCheck).not.toHaveBeenCalled();
    expect(metaCheckOutcome).toEqual({
      applied: true,
      result: {
        partId: 'skill-meta-check-guard',
        complete: false,
        catalog: 'committed',
        metadata: 'unknown',
        selection: 'unknown',
      },
      error: 'managed_skills_partial_or_unknown',
    });

    // 7d. setup.prepare, setup.persistence.prepare, and setup.persistence.check each block when fence trips right before them.
    for (const stage of ['setupPrepare', 'persistencePrepare', 'persistenceCheck'] as const) {
      writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });
      const createdId = `skill-${stage}`;
      let tripped = false;
      const afterStage = vi.fn();
      const pStage = await createManagedSkillSource(
        makeDeps(makeTargetHandle(), {}, {
          createPart: vi.fn(async (_in, _o, guard?: ManagedPartWritePrecondition) => {
            const entry = makeCatalogEntry(createdId, 'skill', defaultSkillDraft.name, defaultSkillDraft.content);
            guard?.catalog?.check();
            guard?.catalog?.effect?.('catalog');
            const cat = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
            cat.assets[createdId] = entry;
            fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(cat));
            guard?.catalog?.committed?.(entry);
            const stateBody = JSON.stringify({ version: 1, parts: { [createdId]: { description: 'ok' } } });
            fs.writeFileSync(path.join(stateDir, 'state.json'), stateBody);
            guard?.metadata?.atomicCommitted?.(stateBody);
            return { id: createdId };
          }),
          saveSetup: vi.fn(async (_r, _a, _n, opts?: { precondition?: ManagedPartWritePrecondition['setup'] }) => {
            tripped = true;
            if (stage === 'setupPrepare') await opts?.precondition?.prepare?.();
            else if (stage === 'persistencePrepare') await opts?.precondition?.persistence?.prepare?.();
            else opts?.precondition?.persistence?.check();
            afterStage();
          }),
        }),
      )({ projectId: 'p1', agentId: AGENT_ID }, currentFence);
      const stageOutcome = await pStage.apply('create', defaultSkillDraft, () => {
        if (tripped) throw new HostOperationError('managed_skills_authorization_revoked');
      });
      expect(afterStage).not.toHaveBeenCalled();
      expect(stageOutcome).toEqual({
        applied: true,
        result: {
          partId: createdId,
          complete: false,
          catalog: 'committed',
          metadata: 'saved',
          selection: 'unknown',
        },
        error: 'managed_skills_partial_or_unknown',
      });
    }
  });

  it('rejects unhealthy catalog/metadata commits and post-acceptance corrupt execution policies', async () => {
    writeState({ version: 1, parts: {} });

    // 1. Catalog committed without disk change (catalog.current() still passes -> ONLY healthy=false catches it).
    const newEntry = makeCatalogEntry('skill-new', 'skill', 'New', defaultSkillPayload);
    const updateCatMismatchNoDiskChange = vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
      guard?.catalog?.effect?.('catalog');
      guard?.catalog?.committed?.(newEntry);
    });
    const p1 = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { updatePart: updateCatMismatchNoDiskChange }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect((await p1.apply('update', defaultSkillDraft, currentFence)).result).toMatchObject({
      complete: false,
      selection: 'not_requested',
    });

    // 2. Catalog directory inode replaced during create (no content witness) -> catalog.namespaceCurrent() catches it.
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });
    const createCatNs = vi.fn(async (_in, _o, guard?: ManagedPartWritePrecondition) => {
      guard?.catalog?.effect?.('catalog');
      const cat = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
      cat.assets['skill-new'] = newEntry;
      fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(cat));
      recreateDirWithNewInode(catalogDir);
      guard?.catalog?.committed?.(newEntry);
      return { id: 'skill-new' };
    });
    const saveSetupNoop = vi.fn();
    const p2 = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { createPart: createCatNs, saveSetup: saveSetupNoop }))(
      { projectId: 'p1', agentId: AGENT_ID },
      currentFence,
    );
    expect((await p2.apply('create', defaultSkillDraft, currentFence)).result?.complete).toBe(false);
    expect(saveSetupNoop).not.toHaveBeenCalled();

    // 3. Metadata committed with mismatched body while state.json on disk is unchanged (ONLY healthy=false catches it).
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });
    const updatedEntry = makeCatalogEntry(SKILL_ID, 'skill', defaultSkillDraft.name, defaultSkillDraft.content, { revision: 2 });
    const updateMetaMismatchNoDiskChange = vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
      guard?.catalog?.effect?.('catalog');
      const cat = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
      cat.assets[SKILL_ID] = updatedEntry;
      fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(cat));
      guard?.catalog?.committed?.(updatedEntry);
      guard?.metadata?.atomicCommitted?.(JSON.stringify({ version: 1, parts: { [SKILL_ID]: { description: 'different-from-disk' } } }));
    });
    const p3 = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { updatePart: updateMetaMismatchNoDiskChange }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect((await p3.apply('update', defaultSkillDraft, currentFence)).result?.complete).toBe(false);

    // 4. State directory inode replaced -> metadata.namespaceCurrent() throws -> healthy=false -> complete=false.
    writeCatalog({ [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Original Skill', defaultSkillPayload) });
    const updateMetaNs = vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
      guard?.catalog?.effect?.('catalog');
      const cat = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
      cat.assets[SKILL_ID] = updatedEntry;
      fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(cat));
      guard?.catalog?.committed?.(updatedEntry);
      const stateBody = JSON.stringify({ version: 1, parts: { [SKILL_ID]: { description: 'ok' } } });
      fs.writeFileSync(path.join(stateDir, 'state.json'), stateBody);
      recreateDirWithNewInode(stateDir);
      guard?.metadata?.atomicCommitted?.(stateBody);
    });
    const p4 = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { updatePart: updateMetaNs }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect((await p4.apply('update', defaultSkillDraft, currentFence)).result?.complete).toBe(false);

    // 5. Post-acceptance corrupt execution policy fails inside check() -> selectionPolicies() catches it.
    const originSkill = makeCatalogEntry('origin-skill', 'skill', 'Origin', defaultSkillPayload);
    writeCatalog({
      'origin-skill': originSkill,
      [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Forked', defaultSkillPayload),
    });
    writeState({ version: 1, parts: { [SKILL_ID]: { description: '', forkedFrom: 'origin-skill' } } });
    const backCorruptAfterAccept = vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
      const before = makeAgent();
      guard?.setup?.check?.(before);
      const corruptAfter: DurableAgentConfig = {
        ...before,
        sandbox: null as unknown as DurableAgentConfig['sandbox'],
        managed: { version: 1, blocks: [], skills: ['origin-skill', OTHER_SKILL_ID], mcps: [CLUBHOUSE_MCP_PART_ID, MCP_ID] },
      };
      writeAgentsFile([corruptAfter]);
      guard?.setup?.accepted?.(corruptAfter);
    });
    const p5 = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { backToShared: backCorruptAfterAccept }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    expect((await p5.apply('back_to_shared', undefined, currentFence)).result?.complete).toBe(false);
  });

  it('enforces setup.check and every setup.accepted guard branch', async () => {
    const originSkill = makeCatalogEntry('origin-skill', 'skill', 'Origin', defaultSkillPayload);
    writeCatalog({
      'origin-skill': originSkill,
      [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Forked', defaultSkillPayload),
    });
    writeState({ version: 1, parts: { [SKILL_ID]: { description: '', forkedFrom: 'origin-skill' } } });

    const validAfter: DurableAgentConfig = {
      ...makeAgent(),
      managed: { version: 1, blocks: [], skills: ['origin-skill', OTHER_SKILL_ID], mcps: [CLUBHOUSE_MCP_PART_ID, MCP_ID] },
    };

    // 1. setup.check runs check() (fence failure before setup.check aborts with fence error).
    let failCheck = false;
    const pFenceCheck = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {}, {
        backToShared: vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
          failCheck = true;
          guard?.setup?.check?.(makeAgent());
        }),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    await expect(
      pFenceCheck.apply('back_to_shared', undefined, () => {
        if (failCheck) throw new HostOperationError('managed_skills_authorization_revoked');
      }),
    ).rejects.toThrow('managed_skills_authorization_revoked');

    // 2. setup.check rejects tampered agent snapshot with managed_skills_stale.
    const pTampered = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {}, {
        backToShared: vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
          guard?.setup?.check?.(makeAgent({ name: 'Tampered' }));
        }),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    await expect(pTampered.apply('back_to_shared', undefined, currentFence)).rejects.toThrow('managed_skills_stale');

    // 3. setup.accepted called without prior setup.check sets healthy=false while untouched -> throws managed_skills_stale!
    const pUncheckedAccept = await createManagedSkillSource(
      makeDeps(makeTargetHandle(), {}, {
        backToShared: vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
          guard?.setup?.accepted?.(validAfter);
        }),
      }),
    )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
    await expect(pUncheckedAccept.apply('back_to_shared', undefined, currentFence)).rejects.toThrow('managed_skills_stale');

    // 4. setup.accepted rejects wrong id, wrong createdAt, missing managed, and wrong setup individually.
    const badSnapshots: DurableAgentConfig[] = [
      { ...validAfter, id: 'wrong-agent-id' },
      { ...validAfter, createdAt: '2099-01-01T00:00:00.000Z' },
      { ...validAfter, managed: undefined },
      makeAgent(), // wrong setup
    ];
    for (const badSnapshot of badSnapshots) {
      const pBad = await createManagedSkillSource(
        makeDeps(makeTargetHandle(), {}, {
          backToShared: vi.fn(async (_in, guard?: ManagedPartWritePrecondition) => {
            guard?.setup?.check?.(makeAgent());
            guard?.setup?.accepted?.(badSnapshot);
          }),
        }),
      )({ projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID }, currentFence);
      const outcome = await pBad.apply('back_to_shared', undefined, currentFence);
      expect(outcome).toEqual({
        applied: null,
        result: {
          partId: SKILL_ID,
          complete: false,
          catalog: 'not_changed',
          metadata: 'not_changed',
          selection: 'unknown',
        },
        error: 'managed_skills_partial_or_unknown',
      });
    }
  });

  it('maps pre-effect errors via notApplied, omits partId when unset, and reports partial outcomes accurately', async () => {
    const retire = vi.fn();
    const updatePart = vi.fn(async () => {
      throw new ManagedError('stale', 'revision changed');
    });
    const prepared = await createManagedSkillSource(makeDeps(makeTargetHandle(), { retire }, { updatePart }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    await expect(prepared.apply('update', defaultSkillDraft, currentFence)).rejects.toThrow('managed_skills_stale');
    expect(retire).toHaveBeenCalledTimes(1);

    updatePart.mockRejectedValueOnce(new Error('unexpected io'));
    await expect(prepared.apply('update', defaultSkillDraft, currentFence)).rejects.toThrow('managed_skills_not_applied');

    // Touched before commit during create (no partId yet) -> partId key omitted from result.
    const createTouchedFail = vi.fn(async (_in, _o, guard?: ManagedPartWritePrecondition) => {
      guard?.catalog?.effect?.('catalog');
      throw new Error('disk write interrupted');
    });
    const preparedCreate = await createManagedSkillSource(makeDeps(makeTargetHandle(), { retire }, { createPart: createTouchedFail }))(
      { projectId: 'p1', agentId: AGENT_ID },
      currentFence,
    );
    const uncertainCreate = await preparedCreate.apply('create', defaultSkillDraft, currentFence);
    expect(uncertainCreate).toStrictEqual({
      applied: null,
      result: {
        complete: false,
        catalog: 'unknown',
        metadata: 'unknown',
        selection: 'unknown',
      },
      error: 'managed_skills_partial_or_unknown',
    });
    expect('partId' in uncertainCreate.result!).toBe(false);

    // Failure after commit during fork -> applied: true, catalog: 'committed'.
    const forkPart = vi.fn(async (_input, guard?: ManagedPartWritePrecondition) => {
      guard?.catalog?.effect?.('catalog');
      const forkedEntry = makeCatalogEntry('skill-fork', 'skill', 'Forked', defaultSkillPayload);
      const currentCatalog = JSON.parse(fs.readFileSync(path.join(catalogDir, 'catalog.json'), 'utf8'));
      currentCatalog.assets['skill-fork'] = forkedEntry;
      fs.writeFileSync(path.join(catalogDir, 'catalog.json'), JSON.stringify(currentCatalog));
      guard?.catalog?.committed?.(forkedEntry);
      throw new Error('setup write failed');
    });
    const preparedFork = await createManagedSkillSource(makeDeps(makeTargetHandle(), { retire }, { forkPart }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    const partial = await preparedFork.apply('fork', undefined, currentFence);
    expect(partial).toEqual({
      applied: true,
      result: {
        partId: 'skill-fork',
        complete: false,
        catalog: 'committed',
        metadata: 'unknown',
        selection: 'unknown',
      },
      error: 'managed_skills_partial_or_unknown',
    });
  });

  it('fails with selection_unconfirmed when a selection action completes without accepted callback', async () => {
    const backToShared = vi.fn(async () => {});
    const originSkill = makeCatalogEntry('origin-skill', 'skill', 'Origin', defaultSkillPayload);
    writeCatalog({
      'origin-skill': originSkill,
      [SKILL_ID]: makeCatalogEntry(SKILL_ID, 'skill', 'Forked', defaultSkillPayload),
    });
    writeState({ version: 1, parts: { [SKILL_ID]: { description: '', forkedFrom: 'origin-skill' } } });

    const prepared = await createManagedSkillSource(makeDeps(makeTargetHandle(), {}, { backToShared }))(
      { projectId: 'p1', agentId: AGENT_ID, partId: SKILL_ID },
      currentFence,
    );
    await expect(prepared.apply('back_to_shared', undefined, currentFence)).rejects.toThrow(
      'managed_skills_selection_unconfirmed',
    );
  });
});
