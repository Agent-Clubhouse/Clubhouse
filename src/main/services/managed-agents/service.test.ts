import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ManagedAgentSetup } from '../../../shared/managed-agents-types';
import { CLUBHOUSE_MCP_PART_ID, isListed } from '../../../shared/managed-agents-types';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => os.tmpdir() } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { createAssetCatalogStore, installBuiltinAsset } from '../asset-catalog/store';
import { withSettingsSurface, _resetSettingsAuditForTesting } from '../settings-audit';
import * as audit from '../settings-audit';
import { createManagedStateStore } from './state-store';
import { createManagedAgentsService, diffTemplates, pushSettings, settingsOf, checkTemplateSettings, ManagedError, type ManagedAgentsService } from './service';
import { updateAgentGrantChanges } from '../agent-grants-store';
import { BUILTIN_BLOCK_IDS, BUILTIN_MANIFEST, BUILTIN_SKILL_IDS, builtinParts, builtinTemplates, DEFAULT_HELPER_TEMPLATE_ID } from './builtins';
import { BUILTIN_SKILL_TEXT, BUILTIN_TEXT } from './builtin-text/index';

const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);

let root: string;
let agents: Map<string, DurableAgentConfig>;
let running: Set<string>;
let service: ManagedAgentsService;

function agent(id: string, setup?: Partial<ManagedAgentSetup>): DurableAgentConfig {
  const a: DurableAgentConfig = { id, name: id, color: 'indigo', createdAt: '2026-11-07T00:00:00.000Z', worktreePath: `/p/.clubhouse/agents/${id}` };
  if (setup) a.managed = { version: 1, blocks: [], skills: [], mcps: [], ...setup };
  agents.set(id, a);
  return a;
}

async function expectCode(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toBeInstanceOf(ManagedError);
  await p.catch((err) => expect((err as ManagedError).code).toBe(code));
}

function serviceAt(dir: string, reads: Partial<Pick<import('./service').ManagedAgentsDeps, 'listProjectsChecked' | 'listAgentsChecked'>> = {}): ManagedAgentsService {
  return createManagedAgentsService({
    catalog: createAssetCatalogStore({ dir: path.join(dir, 'catalog') }),
    state: createManagedStateStore(path.join(dir, 'managed')),
    listProjects: async () => [{ path: '/p', name: 'Project' }],
    listAgents: async () => [...agents.values()],
    listProjectsChecked: async () => ({ projects: [{ path: '/p', name: 'Project' }], readable: true }),
    listAgentsChecked: async () => ({ agents: [...agents.values()], readable: true }),
    getAgent: async (_p, id) => agents.get(id) ?? null,
    setManagedSetup: async (_p, id, setup) => {
      const a = agents.get(id);
      if (!a) throw new Error('missing');
      if (setup) a.managed = setup; else delete a.managed;
    },
    isRunning: (id) => running.has(id),
    ...reads,
  });
}

// Installing every built-in writes each part to disk, which ran past the 10s
// hook timeout on a loaded Windows runner (#3122). Install them once per file
// and copy the result in for each test; ensureBuiltins then finds them current
// and writes nothing. Each test still has its own folder (#3027's pattern).
let seed: string;
beforeAll(async () => {
  seed = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-agents-seed-'));
  _resetSettingsAuditForTesting(false);
  agents = new Map();
  running = new Set();
  await serviceAt(seed).ensureBuiltins();
});
afterAll(() => { removeTestTempDirSync(seed); });

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-agents-'));
  _resetSettingsAuditForTesting(false);
  agents = new Map();
  running = new Set();
  for (const name of fs.readdirSync(seed)) fs.cpSync(path.join(seed, name), path.join(root, name), { recursive: true });
  service = serviceAt(root);
  await service.ensureBuiltins();
});

describe('failed fork reconciliation (#5233)', () => {
  it.each(['metadata', 'setup'] as const)('refreshes the library after %s fails without retrying the fork', async (failure) => {
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const state = createManagedStateStore(path.join(root, 'managed'));
    const original = agent('a', { blocks: [BUILTIN_BLOCK_IDS.identity] });
    const create = vi.spyOn(catalog, 'createAsset');
    const error = new Error(`${failure} failed`);
    const refreshed: Array<ReturnType<ManagedAgentsService['listParts']>> = [];
    const setSetup = vi.fn(async () => { throw error; });
    service = createManagedAgentsService({
      catalog, state,
      listProjects: async () => [{ path: '/p', name: 'Project' }],
      listAgents: async () => [...agents.values()],
      getAgent: async (_p, id) => agents.get(id) ?? null,
      setManagedSetup: setSetup,
      isRunning: () => false,
      // This is the notification that makes both renderer libraries reload.
      onChanged: () => { refreshed.push(service.listParts('block')); },
    });
    if (failure === 'metadata') vi.spyOn(state, 'update').mockRejectedValueOnce(error);
    await expect(user(() => service.forkPart({
      id: BUILTIN_BLOCK_IDS.identity,
      ...(failure === 'setup' && { agent: { projectPath: '/p', agentId: 'a' } }),
    }))).rejects.toBe(error);
    expect(create).toHaveBeenCalledTimes(1);
    expect(refreshed).toHaveLength(1);
    const library = await refreshed[0];
    const copies = library.filter((p) => !p.builtin);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ usedBy: [], builtin: false });
    expect((await service.getPart(copies[0].id)).content.kind).toBe('block');
    expect(original.managed!.blocks).toEqual([BUILTIN_BLOCK_IDS.identity]);
    expect(setSetup).toHaveBeenCalledTimes(failure === 'setup' ? 1 : 0);
  });
});

describe('a delete that fails part way (#5393)', () => {
  /** A service whose setup writes fail for `broken`, with the state store to spy on. */
  function failingFor(broken: string | null, onChanged = vi.fn()) {
    const state = createManagedStateStore(path.join(root, 'managed'));
    service = createManagedAgentsService({
      catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }), state,
      listProjects: async () => [{ path: '/p', name: 'Project' }],
      listAgents: async () => [...agents.values()],
      getAgent: async (_p, id) => agents.get(id) ?? null,
      setManagedSetup: async (_p, id, setup) => {
        if (id === broken) throw new Error('disk full');
        agents.get(id)!.managed = setup!;
      },
      isRunning: () => false,
      onChanged,
    });
    return { state, onChanged };
  }

  async function sharedPart() {
    const part = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'text' } }));
    for (const id of ['a', 'b', 'c']) agent(id, { blocks: [part.id] });
    await user(() => service.templateFromAgent('/p', 'a', 'Reviewer'));
    return part;
  }

  it('says which agents got a copy, which didn\'t, and which templates still list it', async () => {
    const { onChanged } = failingFor('b');
    const part = await sharedPart();
    onChanged.mockClear();
    await expect(user(() => service.deletePart({ id: part.id, expectedRevision: part.revision, mode: 'copy' }))).rejects.toMatchObject({
      code: 'failed',
      message: 'Rules was deleted from the library, but the cleanup didn\'t finish. Agents updated: a. Not updated: b, c. It\'s skipped when they start. Copies made but not given to an agent: Rules, b. Templates that still list it: Reviewer.',
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    await expectCode(user(() => service.getPart(part.id)), 'not_found');
    expect(agents.get('a')!.managed!.blocks).not.toContain(part.id);
    expect(agents.get('b')!.managed!.blocks).toEqual([part.id]);
  });

  it('doesn\'t call a copy unused once its agent has it', async () => {
    const { state } = failingFor(null);
    const part = await sharedPart();
    // One metadata write for each of the three copies, then the cleanup, which fails.
    const update = state.update.bind(state);
    let writes = 0;
    vi.spyOn(state, 'update').mockImplementation((...args) => (++writes === 4 ? Promise.reject(new Error('disk full')) : update(...args)));
    await expect(user(() => service.deletePart({ id: part.id, expectedRevision: part.revision, mode: 'copy' }))).rejects.toMatchObject({
      message: 'Rules was deleted from the library, but the cleanup didn\'t finish. Agents updated: a, b, c. Templates that still list it: Reviewer.',
    });
    expect(writes).toBe(4);
  });

  it('says the templates are left when only their cleanup fails', async () => {
    const { state, onChanged } = failingFor(null);
    const part = await sharedPart();
    onChanged.mockClear();
    vi.spyOn(state, 'update').mockRejectedValueOnce(new Error('disk full'));
    await expect(user(() => service.deletePart({ id: part.id, expectedRevision: part.revision, mode: 'remove' }))).rejects.toMatchObject({
      message: 'Rules was deleted from the library, but the cleanup didn\'t finish. Agents updated: a, b, c. Templates that still list it: Reviewer.',
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});

describe('built-ins', () => {
  it('installs every built-in once and leaves an unchanged one alone on a second run', async () => {
    const blocks = await user(() => service.listParts('block'));
    // Every built-in block but the retired ones, which are never installed (D99).
    expect(blocks.filter((b) => b.builtin).map((b) => b.id).sort()).toEqual(builtinParts().filter((p) => p.kind === 'block' && !p.retired).map((p) => p.id).sort());
    const before = (await user(() => service.getPart(BUILTIN_BLOCK_IDS.identity))).revision;
    await service.ensureBuiltins();
    expect((await user(() => service.getPart(BUILTIN_BLOCK_IDS.identity))).revision).toBe(before);
  });

  it('includes helper-lifecycle disposal defaults and preservation exceptions in Clubhouse basics, and updates inheriting catalog revisions (#4723)', async () => {
    const basics = await user(() => service.getPart(BUILTIN_BLOCK_IDS.basics));
    expect(basics.content.kind).toBe('block');
    if (basics.content.kind !== 'block') return;
    expect(basics.content.content).toContain('`start_helper`');
    expect(basics.content.content).toContain('`hand_off`');
    expect(basics.content.content).toContain('`dispose_helper`');
    expect(basics.content.content).toContain('idle helpers');
    expect(basics.content.content).toContain('unique work in progress');
    expect(basics.content.content).toContain('completed source not yet landed');
    expect(basics.content.content).toContain('named agent identities');
    expect(basics.content.content).toContain('user-edited custom text or setups');

    // Simulating an older installed built-in revision: ensureBuiltins bumps headRevision so inheriting agents pick up the new text on next start.
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog-upgrade') });
    await withSettingsSurface('system', undefined, () => installBuiltinAsset(catalog, {
      assetId: BUILTIN_BLOCK_IDS.basics, kind: 'block', name: 'Clubhouse basics', builtinId: BUILTIN_BLOCK_IDS.basics,
      expectedRevision: 0, payload: { content: '# Working in Clubhouse\n\nOld text.' },
    }));
    const fresh = createManagedAgentsService({
      catalog, state: createManagedStateStore(path.join(root, 'managed-upgrade')),
      listProjects: async () => [], listAgents: async () => [], getAgent: async () => null, setManagedSetup: async () => {}, isRunning: () => false,
    });
    await fresh.ensureBuiltins();
    const upgraded = await user(() => fresh.getPart(BUILTIN_BLOCK_IDS.basics));
    expect(upgraded.revision).toBe(2);
    expect(upgraded.content).toEqual(basics.content);
  });

  it('logs and skips one built-in that won\'t install, installs the rest, and fails at the end so a later start retries', async () => {
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog-bad') });
    // A built-in record of another kind under the Identity block's id: the install of the block is refused.
    await withSettingsSurface('system', undefined, () => installBuiltinAsset(catalog, {
      assetId: BUILTIN_BLOCK_IDS.identity, kind: 'mcp', name: 'Wrong', builtinId: BUILTIN_BLOCK_IDS.identity, expectedRevision: 0,
      payload: { serverKey: 'wrong', transport: 'stdio', command: 'wrong' },
    }));
    const fresh = createManagedAgentsService({
      catalog, state: createManagedStateStore(path.join(root, 'managed-bad')),
      listProjects: async () => [], listAgents: async () => [], getAgent: async () => null, setManagedSetup: async () => {}, isRunning: () => false,
    });
    await expect(fresh.ensureBuiltins()).rejects.toThrow(`Built-in agent parts could not be installed: ${BUILTIN_BLOCK_IDS.identity}`);
    const installed = (await user(() => fresh.listParts('block'))).map((p) => p.id);
    expect(installed).toContain(BUILTIN_BLOCK_IDS.basics);
    expect(installed).toContain(BUILTIN_BLOCK_IDS.groupProjects);
    expect((await user(() => fresh.listParts('skill'))).map((p) => p.id)).toContain(BUILTIN_SKILL_IDS.validate);
  });

  it('ships the built-ins from the maintainer\'s builder review (#2902), without the cut ones (D71, D99)', async () => {
    const blocks = (await user(() => service.listParts('block'))).filter((b) => b.builtin);
    expect(blocks.filter(isListed).map((b) => b.name)).toEqual([
      'Artifacts', 'Clubhouse basics', 'Developer', 'Group project admin', 'Group project lead', 'Group project member', 'Helper', 'Identity', 'Identity (working)',
      'Merging', 'Orchestrator', 'Product owner', 'Pull requests', 'Quality assurance', 'Researcher',
    ]);
    expect(blocks.filter((b) => b.retired)).toEqual([]);
    // A cut block stays in the manifest, retired, while an install that had it may still need a copy (D99).
    // The ones no released build installed are removed (#3958, D257, D258).
    expect(BUILTIN_MANIFEST.blocks.filter((b) => b.retired)).toEqual([]);
    for (const id of ['builtin-block-project-manager', 'builtin-block-developer-full-merge', 'builtin-block-developer-no-merge', 'builtin-block-code-reviewer']) {
      expect(BUILTIN_MANIFEST.blocks.map((b) => b.id), id).not.toContain(id);
    }
    const templates = await user(() => service.listTemplates());
    expect(templates.filter(isListed).map((t) => t.name)).toEqual([
      'Orchestrator', 'Group Project Lead', 'Quality Assurance (pull request)', 'Quality Assurance (group project)',
      'Developer (Full Merge)', 'Developer (No Merge)',
      'Product Owner', 'Researcher', 'Helper', 'Developer helper', 'Research helper', 'QA helper',
    ]);
    expect(templates.filter((t) => t.retired)).toEqual([]);
    expect(builtinTemplates().filter((t) => t.retired)).toEqual([]);
    expect(builtinTemplates().map((t) => t.id)).not.toContain('builtin-template-project-manager');
    expect(DEFAULT_HELPER_TEMPLATE_ID).toBe('builtin-template-helper');
    expect(await service.defaultHelperTemplateId()).toBe('builtin-template-helper');
  });

  it('keeps the manifest whole: every id code uses, every block file, and every template block exist', () => {
    const ids = new Set(BUILTIN_MANIFEST.blocks.map((b) => b.id));
    for (const id of Object.values(BUILTIN_BLOCK_IDS)) expect(ids, id).toContain(id);
    expect(Object.keys(BUILTIN_TEXT).sort()).toEqual(BUILTIN_MANIFEST.blocks.map((b) => b.file).sort());
    const retired = new Set(BUILTIN_MANIFEST.blocks.filter((b) => b.retired).map((b) => b.id));
    for (const t of builtinTemplates()) {
      for (const id of t.setup.blocks) expect(ids, `${t.id} lists ${id}`).toContain(id);
      if (!t.retired) expect(t.setup.blocks.filter((id) => retired.has(id)), t.id).toEqual([]);
      expect(t.setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
    }
    expect(new Set(builtinTemplates().map((t) => t.id)).size).toBe(builtinTemplates().length);
    const skillIds = new Set(BUILTIN_MANIFEST.skills.map((sk) => sk.id));
    for (const id of Object.values(BUILTIN_SKILL_IDS)) expect(skillIds, id).toContain(id);
    expect(Object.keys(BUILTIN_SKILL_TEXT).sort()).toEqual(BUILTIN_MANIFEST.skills.map((sk) => sk.file).sort());
    for (const sk of BUILTIN_MANIFEST.skills) expect(sk.file).toBe(`skills/${sk.id.slice('builtin-skill-'.length)}/SKILL.md`);
    for (const t of builtinTemplates()) for (const id of t.setup.skills) expect(skillIds, `${t.id} lists ${id}`).toContain(id);
  });

  it('installs the built-in skills and lists them as built-in and read-only, forkable (#2902)', async () => {
    const skills = (await user(() => service.listParts('skill'))).filter((p) => p.builtin);
    expect(skills.filter(isListed).map((p) => p.name)).toEqual([
      'Build', 'Lint', 'Post result to parent', 'Post result to the board', 'Post result to the pull request', 'Test', 'Validate',
    ]);
    // The generic Post result was cut before any release, so it is removed (D258).
    expect(skills.filter((p) => p.retired)).toEqual([]);
    expect(BUILTIN_MANIFEST.skills.filter((sk) => sk.retired)).toEqual([]);
    expect(BUILTIN_MANIFEST.skills.map((sk) => sk.id)).not.toContain('builtin-skill-post-result');
    const validate = await user(() => service.getPart(BUILTIN_SKILL_IDS.validate));
    expect(validate).toMatchObject({ builtin: true, kind: 'skill' });
    expect(validate.description).not.toBe('');
    if (validate.content.kind !== 'skill') throw new Error('not a skill');
    expect(validate.content.skillName).toBe('validate');
    expect(validate.content.files.map((f) => f.path)).toEqual(['SKILL.md']);
    expect(validate.content.files[0].content).toBe(BUILTIN_SKILL_TEXT['skills/validate/SKILL.md']);
    // Every SKILL.md starts with front matter naming its folder, and the library shows its description.
    for (const sk of builtinParts().filter((p) => p.kind === 'skill')) {
      const { skillName, files } = sk.payload as { skillName: string; files: Array<{ path: string; content: string }> };
      expect(files[0].content, sk.id).toMatch(new RegExp(`^---\\r?\\n(?:.*\\r?\\n)*?name: ${skillName}\\r?\\n`));
      expect(sk.description, sk.id).not.toBe('');
    }

    await expectCode(user(() => service.updatePart({ id: validate.id, expectedRevision: validate.revision, content: { kind: 'skill', skillName: 'validate', files: [{ path: 'SKILL.md', content: '# mine' }] } })), 'builtin_read_only');
    await expectCode(user(() => service.updatePart({ id: validate.id, expectedRevision: validate.revision, name: 'Mine' })), 'builtin_read_only');
    await expectCode(user(() => service.deletePart({ id: validate.id, expectedRevision: validate.revision, mode: 'remove' })), 'builtin_read_only');
    const copy = await user(() => service.forkPart({ id: validate.id }));
    expect(copy).toMatchObject({ builtin: false, name: 'Validate copy', forkedFrom: validate.id, description: validate.description });
    // A fork keeps the folder, so it takes the built-in's place at delivery.
    const forked = await user(() => service.getPart(copy.id));
    expect(forked.content.kind === 'skill' && forked.content.skillName).toBe('validate');

    // A second install leaves them alone.
    await service.ensureBuiltins();
    expect((await user(() => service.getPart(BUILTIN_SKILL_IDS.validate))).revision).toBe(validate.revision);
  });

  it('templates carry the built-in skills the maintainer chose (#2902)', async () => {
    const S = BUILTIN_SKILL_IDS;
    const dev = [S.build, S.test, S.lint, S.validate];
    const expected: Record<string, string[]> = {
      'builtin-template-developer-full-merge': dev,
      'builtin-template-developer-no-merge': dev,
      'builtin-template-developer-helper': dev,
      'builtin-template-quality-assurance': [...dev, S.postResultPr],
      'builtin-template-qa-group-project': [...dev, S.postResultBoard],
      'builtin-template-qa-helper': [...dev, S.postResultParent],
    };
    const templates = await user(() => service.listTemplates());
    for (const t of templates.filter((x) => x.builtin)) expect(t.setup.skills, t.id).toEqual(expected[t.id] ?? []);
    const { setup } = await user(() => service.setupFromTemplate('builtin-template-quality-assurance'));
    expect(setup.skills).toEqual(expected['builtin-template-quality-assurance']);
  });

  it('gives each QA template exactly one post-result variant, the one for where it reports (#2902)', async () => {
    const S = BUILTIN_SKILL_IDS;
    const variants = new Set<string>(['builtin-skill-post-result', S.postResultParent, S.postResultBoard, S.postResultPr]);
    const want: Record<string, string> = {
      'builtin-template-quality-assurance': S.postResultPr,
      'builtin-template-qa-group-project': S.postResultBoard,
      'builtin-template-qa-helper': S.postResultParent,
    };
    // The pull request one keeps the id Quality Assurance shipped with, so its agents keep their template.
    expect((await user(() => service.getTemplate('builtin-template-quality-assurance'))).name).toBe('Quality Assurance (pull request)');
    for (const [id, variant] of Object.entries(want)) {
      const t = await user(() => service.getTemplate(id));
      expect(t.setup.blocks, id).toContain(BUILTIN_BLOCK_IDS.qa);
      expect(t.setup.skills.filter((sk) => variants.has(sk)), id).toEqual([variant]);
      // It saves as a setup: one skill per folder.
      const { setup } = await user(() => service.setupFromTemplate(id));
      agent(`qa-${id}`, {});
      await user(() => service.saveSetup('/p', `qa-${id}`, setup));
    }
    const groupQa = await user(() => service.getTemplate('builtin-template-qa-group-project'));
    expect(groupQa.setup.blocks).toContain(BUILTIN_BLOCK_IDS.groupProjects);
    // No other template carries a post-result variant.
    for (const t of (await user(() => service.listTemplates())).filter((x) => x.builtin && !(x.id in want))) {
      expect(t.setup.skills.filter((sk) => variants.has(sk)), t.id).toEqual([]);
    }
  });

  it('installs every post-result variant as post-result/, so a setup carries only one (#2902)', async () => {
    const S = BUILTIN_SKILL_IDS;
    const variants = [S.postResultParent, S.postResultBoard, S.postResultPr];
    for (const id of variants) {
      const part = await user(() => service.getPart(id));
      expect(part.content.kind === 'skill' && part.content.skillName, id).toBe('post-result');
    }
    for (const id of [S.build, S.test, S.lint, S.validate]) {
      const part = await user(() => service.getPart(id));
      expect(part.content.kind === 'skill' && part.content.skillName, id).toBe(id.slice('builtin-skill-'.length));
    }
    agent('qa', { skills: [S.postResultPr] });
    const refused = async (skills: string[], message: string) => {
      const save = user(() => service.saveSetup('/p', 'qa', { blocks: [], skills, mcps: [] }));
      await expectCode(save, 'invalid');
      await expect(save).rejects.toThrow(message);
      // A template is refused the same way.
      await expect(user(() => service.saveTemplate({ name: `Clash ${skills.join(' ')}`, description: '', setup: { blocks: [], skills, mcps: [] }, settings: {} }))).rejects.toThrow(message);
    };
    // Built-in and built-in.
    await refused([S.postResultParent, S.postResultPr], 'Post result to parent and Post result to the pull request both install to post-result/. Pick one.');
    // Built-in and a fork: a fork keeps the folder, so it can't sit beside the built-in it came from.
    const fork = await user(() => service.forkPart({ id: S.postResultPr }));
    await refused([S.postResultPr, fork.id], `Post result to the pull request and ${fork.name} both install to post-result/. Pick one.`);
    // Fork and fork, of different built-ins.
    const other = await user(() => service.forkPart({ id: S.postResultBoard }));
    await refused([fork.id, other.id], `${fork.name} and ${other.name} both install to post-result/. Pick one.`);
    // A user skill that happens to use the folder.
    const mine = await user(() => service.createPart({ name: 'Mine', content: { kind: 'skill', skillName: 'post-result', files: [{ path: 'SKILL.md', content: '# mine' }] } }));
    await refused([S.postResultBoard, mine.id], 'Post result to the board and Mine both install to post-result/. Pick one.');
    // A skill listed twice is that skill once, not a clash with itself.
    const twice = await user(() => service.saveTemplate({ name: 'Twice', description: '', setup: { blocks: [], skills: [S.postResultPr, S.build, S.postResultPr], mcps: [] }, settings: {} }));
    expect(twice.setup.skills).toEqual([S.postResultPr, S.build]);
    // One at a time is fine, and the library says which folder each uses.
    await user(() => service.saveSetup('/p', 'qa', { blocks: [], skills: [fork.id], mcps: [] }));
    expect((await user(() => service.getPart(fork.id))).skillName).toBe('post-result');
    // Forking for an agent swaps the fork in for the part it came from: a replace, not a clash.
    agent('qa2', { skills: [S.build, S.postResultPr] });
    const swapped = await user(() => service.forkPart({ id: S.postResultPr, agent: { projectPath: '/p', agentId: 'qa2' } }));
    expect(agents.get('qa2')!.managed!.skills).toEqual([S.build, swapped.id]);
  });

  it('keeps the Identity line the E2E specs look for', () => {
    const identity = builtinParts().find((p) => p.id === BUILTIN_BLOCK_IDS.identity)!;
    expect((identity.payload as { content: string }).content.split('\n')[0]).toBe('You are @@AgentName, an agent working in Clubhouse.');
  });

  it('frees a retired built-in\'s name for new parts and templates (D71)', async () => {
    const block = await user(() => service.createPart({ name: 'Code reviewer', content: { kind: 'block', content: 'Review hard.' } }));
    expect(block.builtin).toBe(false);
    const t = await user(() => service.saveTemplate({ name: 'Project Manager', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    expect(t.retired).toBeUndefined();
    await expectCode(user(() => service.createPart({ name: 'Identity', content: { kind: 'block', content: 'x' } })), 'name_taken');
    await expectCode(user(() => service.saveTemplate({ name: 'Helper', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} })), 'name_taken');
  });

  it('a rename to a taken name changes nothing, the content included (#3099)', async () => {
    const notes = await user(() => service.createPart({ name: 'Notes 3099', content: { kind: 'block', content: 'old' } }));
    await user(() => service.createPart({ name: 'Review 3099', content: { kind: 'block', content: 'r' } }));
    await expectCode(user(() => service.updatePart({ id: notes.id, expectedRevision: notes.revision, name: 'review 3099', description: 'd', content: { kind: 'block', content: 'new' } })), 'name_taken');
    const after = await user(() => service.getPart(notes.id));
    expect(after).toMatchObject({ name: 'Notes 3099', revision: notes.revision, content: { kind: 'block', content: 'old' } });
    // A name the catalog refuses (too long) changes nothing either.
    await expectCode(user(() => service.updatePart({ id: notes.id, expectedRevision: notes.revision, name: 'x'.repeat(121), content: { kind: 'block', content: 'new' } })), 'invalid');
    expect(await user(() => service.getPart(notes.id))).toMatchObject({ name: 'Notes 3099', revision: notes.revision, content: { kind: 'block', content: 'old' } });
    // The same edit with a free name still saves from the original revision.
    const saved = await user(() => service.updatePart({ id: notes.id, expectedRevision: notes.revision, name: 'Notes renamed 3099', content: { kind: 'block', content: 'new' } }));
    expect(saved).toMatchObject({ name: 'Notes renamed 3099', revision: notes.revision + 1 });
  });

  it('refuses edits to a built-in but lets it be forked', async () => {
    const identity = await user(() => service.getPart(BUILTIN_BLOCK_IDS.identity));
    await expectCode(user(() => service.updatePart({ id: identity.id, expectedRevision: identity.revision, content: { kind: 'block', content: 'x' } })), 'builtin_read_only');
    const copy = await user(() => service.forkPart({ id: identity.id }));
    expect(copy.builtin).toBe(false);
    expect(copy.name).toBe('Identity copy');
    expect(copy.forkedFrom).toBe(identity.id);
  });
});

describe('parts by reference', () => {
  it('lists who uses a part and refuses a duplicate name', async () => {
    const part = await user(() => service.createPart({ name: 'Coding standards', description: 'Rules', content: { kind: 'block', content: 'Use strict mode.' } }));
    agent('a', { blocks: [part.id] });
    agent('b', { blocks: [part.id] });
    agent('c', { blocks: [] });
    running.add('a');
    const listed = (await user(() => service.listParts('block'))).find((p) => p.id === part.id)!;
    expect(listed.usedBy.map((u) => u.agentId).sort()).toEqual(['a', 'b']);
    expect(listed.usedBy.find((u) => u.agentId === 'a')?.running).toBe(true);
    expect(listed.description).toBe('Rules');
    await expectCode(user(() => service.createPart({ name: 'coding standards', content: { kind: 'block', content: 'x' } })), 'name_taken');
  });

  it('edits once for everyone, and a stale edit is refused', async () => {
    const part = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'one' } }));
    const edited = await user(() => service.updatePart({ id: part.id, expectedRevision: part.revision, content: { kind: 'block', content: 'two' } }));
    expect(edited.revision).toBe(part.revision + 1);
    expect((await user(() => service.getPart(part.id))).content).toEqual({ kind: 'block', content: 'two' });
    await expectCode(user(() => service.updatePart({ id: part.id, expectedRevision: part.revision, content: { kind: 'block', content: 'three' } })), 'stale');
  });

  it('forks for one agent: that agent switches, others stay shared, and back to shared restores it', async () => {
    const part = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'shared' } }));
    agent('a', { blocks: [BUILTIN_BLOCK_IDS.identity, part.id] });
    agent('b', { blocks: [part.id] });
    const fork = await user(() => service.forkPart({ id: part.id, agent: { projectPath: '/p', agentId: 'a' } }));
    expect(fork.name).toBe('Rules, a');
    expect(agents.get('a')!.managed!.blocks).toEqual([BUILTIN_BLOCK_IDS.identity, fork.id]);
    expect(agents.get('b')!.managed!.blocks).toEqual([part.id]);
    await user(() => service.backToShared({ projectPath: '/p', agentId: 'a', id: fork.id }));
    expect(agents.get('a')!.managed!.blocks).toEqual([BUILTIN_BLOCK_IDS.identity, part.id]);
  });

  it('back to shared never leaves the origin twice', async () => {
    const part = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'shared' } }));
    agent('a', { blocks: [part.id] });
    const fork = await user(() => service.forkPart({ id: part.id, agent: { projectPath: '/p', agentId: 'a' } }));
    agents.get('a')!.managed!.blocks = [fork.id, part.id];
    await user(() => service.backToShared({ projectPath: '/p', agentId: 'a', id: fork.id }));
    expect(agents.get('a')!.managed!.blocks).toEqual([part.id]);
  });

  it('a stale delete changes nothing', async () => {
    const part = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'one' } }));
    agent('a', { blocks: [part.id] });
    await user(() => service.updatePart({ id: part.id, expectedRevision: part.revision, content: { kind: 'block', content: 'two' } }));
    await expectCode(user(() => service.deletePart({ id: part.id, expectedRevision: part.revision, mode: 'remove' })), 'stale');
    expect(agents.get('a')!.managed!.blocks).toEqual([part.id]);
  });

  it('refuses literal env values on create and edit: MCP parts keep names only (D46)', async () => {
    const err = await user(() => service.createPart({ name: 'Svc', content: { kind: 'mcp', serverKey: 'svc', transport: 'stdio', command: 'svc', env: { MODE: 'fast' } } })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ManagedError);
    expect((err as ManagedError).code).toBe('invalid');
    expect((err as ManagedError).message).toMatch(/variable names only.*MODE/);
    const mcp = await user(() => service.createPart({ name: 'Svc', content: { kind: 'mcp', serverKey: 'svc', transport: 'stdio', command: 'svc', envVars: ['MODE'] } }));
    await expectCode(user(() => service.updatePart({ id: mcp.id, expectedRevision: mcp.revision, content: { kind: 'mcp', serverKey: 'svc', transport: 'stdio', command: 'svc', env: { MODE: 'fast' } } })), 'invalid');
  });

  it('never returns a stored part\'s literal env values: they read, fork and copy as names (D46)', async () => {
    // A part saved before D46 still holds literal values in the catalog.
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const entry = await user(() => catalog.createAsset({ kind: 'mcp', name: 'Old', payload: { serverKey: 'old', transport: 'stdio', command: 'old', env: { MODE: 'fast' }, envVars: ['HOME_DIR'] } }));
    const full = await user(() => service.getPart(entry.id));
    expect(full.content).toEqual({ kind: 'mcp', serverKey: 'old', transport: 'stdio', command: 'old', envVars: ['HOME_DIR', 'MODE'] });
    expect(JSON.stringify(full)).not.toContain('fast');
    const head = await user(() => service.headContent(entry.id));
    expect(JSON.stringify(head!.content)).not.toContain('fast');
    const fork = await user(() => service.forkPart({ id: entry.id }));
    expect(JSON.stringify(await catalog.readRevision(fork.id, fork.revision))).not.toContain('fast');
    // An edit saves names only.
    await user(() => service.updatePart({ id: entry.id, expectedRevision: entry.headRevision, content: { ...full.content, command: 'old2' } as never }));
    const saved = await catalog.readRevision(entry.id, entry.headRevision + 1);
    expect(saved).toEqual({ serverKey: 'old', transport: 'stdio', command: 'old2', envVars: ['HOME_DIR', 'MODE'] });
  });

  it('reports the names a part stored literal env values for, never the values (D46)', async () => {
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const entry = await user(() => catalog.createAsset({ kind: 'mcp', name: 'Old', payload: { serverKey: 'old', transport: 'stdio', command: 'old', env: { MODE: 'fast', REGION: 'eu' }, envVars: ['HOME_DIR'] } }));
    const full = await user(() => service.getPart(entry.id));
    expect(full.droppedEnvValues).toEqual(['MODE', 'REGION']);
    const listed = (await user(() => service.listParts('mcp'))).find((p) => p.id === entry.id)!;
    expect(listed.droppedEnvValues).toEqual(['MODE', 'REGION']);
    expect((await user(() => service.headContent(entry.id)))!.droppedEnvValues).toEqual(['MODE', 'REGION']);
    expect(JSON.stringify(listed)).not.toContain('fast');
    // A part with names only, and one saved again after the edit, report nothing.
    const clean = await user(() => service.createPart({ name: 'Clean', content: { kind: 'mcp', serverKey: 'clean', transport: 'stdio', command: 'c', envVars: ['CLEAN_MODE'] } }));
    expect((await user(() => service.getPart(clean.id))).droppedEnvValues).toBeUndefined();
    await user(() => service.updatePart({ id: entry.id, expectedRevision: entry.headRevision, content: { ...full.content, command: 'old2' } as never }));
    expect((await user(() => service.getPart(entry.id))).droppedEnvValues).toBeUndefined();
  });

  it('refuses a setup for an agent without its own folder', async () => {
    const a = agent('a', {});
    delete a.worktreePath;
    await expectCode(user(() => service.saveSetup('/p', 'a', { blocks: [], skills: [], mcps: [] })), 'invalid');
  });

  it('deleting a part in use either gives each agent a copy or removes it', async () => {
    const part = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'text' } }));
    agent('a', { blocks: [part.id] });
    agent('b', { blocks: [part.id, BUILTIN_BLOCK_IDS.basics] });
    await user(() => service.deletePart({ id: part.id, expectedRevision: part.revision, mode: 'copy' }));
    const copyA = agents.get('a')!.managed!.blocks[0];
    expect(copyA).not.toBe(part.id);
    expect((await user(() => service.getPart(copyA))).content).toEqual({ kind: 'block', content: 'text' });
    const second = await user(() => service.createPart({ name: 'Second', content: { kind: 'block', content: 't' } }));
    agent('c', { blocks: [second.id, BUILTIN_BLOCK_IDS.basics] });
    await user(() => service.deletePart({ id: second.id, expectedRevision: second.revision, mode: 'remove' }));
    expect(agents.get('c')!.managed!.blocks).toEqual([BUILTIN_BLOCK_IDS.basics]);
    await expectCode(user(() => service.getPart(second.id)), 'not_found');
  });
});

describe('setups', () => {
  it('saves a setup in order, dropping duplicates and refusing unknown parts', async () => {
    agent('a', {});
    const saved = await user(() => service.saveSetup('/p', 'a', { blocks: [BUILTIN_BLOCK_IDS.basics, BUILTIN_BLOCK_IDS.identity, BUILTIN_BLOCK_IDS.basics], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }));
    expect(saved.blocks).toEqual([BUILTIN_BLOCK_IDS.basics, BUILTIN_BLOCK_IDS.identity]);
    await expectCode(user(() => service.saveSetup('/p', 'a', { blocks: ['no-such-part'], skills: [], mcps: [] })), 'not_found');
  });

  it('refuses two skills that deliver to one folder', async () => {
    agent('a', {});
    const one = await user(() => service.createPart({ name: 'One', content: { kind: 'skill', skillName: 'deploy', files: [{ path: 'SKILL.md', content: '# one' }] } }));
    const two = await user(() => service.createPart({ name: 'Two', content: { kind: 'skill', skillName: 'deploy', files: [{ path: 'SKILL.md', content: '# two' }] } }));
    await expectCode(user(() => service.saveSetup('/p', 'a', { blocks: [], skills: [one.id, two.id], mcps: [] })), 'invalid');
  });

  it('unmanage clears the setup and asks for Clubhouse\'s own additions to the agent folder to be removed (D49)', async () => {
    const onUnmanaged = vi.fn(async () => {});
    const withHook = createManagedAgentsService({
      catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }),
      state: createManagedStateStore(path.join(root, 'managed')),
      listProjects: async () => [{ path: '/p', name: 'Project' }],
      listAgents: async () => [...agents.values()],
      getAgent: async (_p, id) => agents.get(id) ?? null,
      setManagedSetup: async (_p, id, setup) => { const a = agents.get(id)!; if (setup) a.managed = setup; else delete a.managed; },
      isRunning: () => false,
      onUnmanaged,
    });
    agent('a', {});
    await user(() => withHook.unmanage('/p', 'a'));
    expect(agents.get('a')!.managed).toBeUndefined();
    expect(onUnmanaged).toHaveBeenCalledTimes(1);
    expect(onUnmanaged).toHaveBeenCalledWith('/p', expect.objectContaining({ id: 'a', worktreePath: agents.get('a')!.worktreePath }));
    // An agent that wasn't managed has nothing of Clubhouse's to remove.
    agent('b');
    await user(() => withHook.unmanage('/p', 'b'));
    expect(onUnmanaged).toHaveBeenCalledTimes(1);
  });
});

describe('templates', () => {
  it('lists built-ins, builds a setup from one, and saves an agent as a template', async () => {
    const templates = await user(() => service.listTemplates());
    expect(templates.map((t) => t.name)).toContain('Orchestrator');
    const { setup, settings } = await user(() => service.setupFromTemplate('builtin-template-orchestrator'));
    expect(setup.blocks[0]).toBe(BUILTIN_BLOCK_IDS.identity);
    expect(setup.templateId).toBe('builtin-template-orchestrator');
    expect(settings.orchestration?.orchestrate).toBe(true);
    const a = agent('a', { blocks: setup.blocks, mcps: setup.mcps });
    a.orchestration = { orchestrate: true };
    const saved = await user(() => service.templateFromAgent('/p', 'a', 'Release team'));
    expect(saved.setup.blocks).toEqual(setup.blocks);
    expect(saved.settings.orchestration).toEqual({ orchestrate: true });
    await expectCode(user(() => service.saveTemplate({ id: 'builtin-template-orchestrator', name: 'x', description: '', setup: saved.setup, settings: {} })), 'builtin_read_only');
  });

  it('round-trips explicit policies independently and preserves target grants (#3686)', async () => {
    const grants = [{ action: 'agent.message' as const, target: { kind: 'connected' as const }, mode: 'ask' as const }];
    const t = await user(() => service.saveTemplate({ name: 'Sandbox policy', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: { orchestrator: 'codex-cli', access: 'full_access', sandbox: 'read-only', approvalPolicy: 'never', grants } }));
    expect(t.settings).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'never', grants });
    const changed = await user(() => service.saveTemplate({ ...t, settings: { ...t.settings, approvalPolicy: 'on-request' } }));
    expect(changed.settings).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request', grants });
    const reset = await user(() => service.saveTemplate({ ...changed, settings: { ...changed.settings, sandbox: null } }));
    expect(reset.settings).not.toHaveProperty('sandbox');
    expect(reset.settings).toMatchObject({ approvalPolicy: 'on-request', grants });
    await expect(user(() => service.saveTemplate({ ...reset, settings: { ...reset.settings, sandbox: 'invalid' as never } }))).rejects.toThrow('Unknown sandbox');
    expect((await user(() => service.getTemplate(t.id))).settings).toEqual(reset.settings);
  });

  it('pushes a template edit only to ticked agents and counts what already matches', async () => {
    const skill = await user(() => service.createPart({ name: 'Notes', content: { kind: 'skill', skillName: 'notes', files: [{ path: 'SKILL.md', content: '# n' }] } }));
    const t = await user(() => service.saveTemplate({ name: 'Team', description: '', setup: { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: {} }));
    agent('a', { blocks: [BUILTIN_BLOCK_IDS.identity], mcps: [CLUBHOUSE_MCP_PART_ID], templateId: t.id });
    agent('b', { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [skill.id], mcps: [CLUBHOUSE_MCP_PART_ID], templateId: t.id });
    agent('c', { blocks: [BUILTIN_BLOCK_IDS.identity], mcps: [CLUBHOUSE_MCP_PART_ID], templateId: t.id });
    const next = { setup: { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [skill.id], mcps: [] }, settings: { orchestration: { maxHelpers: 3 } } };
    const preview = await user(() => service.previewTemplatePush(t.id, next));
    // Leaving the Clubhouse part out is no change: it stays in every template (D69).
    expect(preview.changes.map((c) => c.kind)).toEqual(['add', 'setting']);
    expect(preview.targets.find((x) => x.agentId === 'b')).toMatchObject({ applicable: 1, total: 2 });
    const settings = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'a' }, { projectPath: '/p', agentId: 'b' }]));
    expect(agents.get('a')!.managed!.skills).toEqual([skill.id]);
    expect(agents.get('a')!.managed!.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
    expect(agents.get('c')!.managed!.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
    expect((await user(() => service.getTemplate(t.id))).setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
    expect(settings.map((x) => [x.agentId, x.changed])).toEqual([['a', true], ['b', true]]);
    expect((await user(() => service.getTemplate(t.id))).setup.skills).toEqual([skill.id]);
  });

  it('pushes every orchestration change, resets unset settings, and reports an agent it could not update', async () => {
    const one = await user(() => service.createPart({ name: 'One', content: { kind: 'skill', skillName: 'deploy', files: [{ path: 'SKILL.md', content: '# 1' }] } }));
    const two = await user(() => service.createPart({ name: 'Two', content: { kind: 'skill', skillName: 'deploy', files: [{ path: 'SKILL.md', content: '# 2' }] } }));
    const t = await user(() => service.saveTemplate({ name: 'Team', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: { model: 'opus', orchestration: { orchestrate: true } } }));
    agent('a', { templateId: t.id });
    agent('b', { skills: [one.id], templateId: t.id });
    const next = { setup: { blocks: [], skills: [two.id], mcps: [] }, settings: { orchestration: { maxHelpers: 3, autoHelpers: true } } };
    const results = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'a' }, { projectPath: '/p', agentId: 'b' }]));
    const a = results.find((r) => r.agentId === 'a')!;
    expect(a.settings).toEqual({ model: 'default', orchestration: { orchestrate: null, maxHelpers: 3, autoHelpers: true } });
    expect(results.find((r) => r.agentId === 'b')!.failed).toBe('One and Two both install to deploy/. Pick one.');
    expect(agents.get('b')!.managed!.skills).toEqual([one.id]);
    await expectCode(user(() => service.pushTemplate(t.id, { setup: { blocks: ['gone'], skills: [], mcps: [] }, settings: {} }, [])), 'not_found');
  });

  it('reports an agent the push did not change, and leaves it as it was', async () => {
    const t = await user(() => service.saveTemplate({ name: 'Already', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    agent('a', { templateId: t.id });
    agent('b', { blocks: [BUILTIN_BLOCK_IDS.identity], templateId: t.id });
    const next = { setup: { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] }, settings: {} };
    const results = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'a' }, { projectPath: '/p', agentId: 'b' }]));
    expect(results.map((r) => [r.agentId, r.changed])).toEqual([['a', true], ['b', false]]);
    expect(agents.get('a')!.managed!.blocks).toEqual([BUILTIN_BLOCK_IDS.identity]);
  });

  it('diffs reorder of shared blocks as one change', () => {
    const changes = diffTemplates(
      { setup: { blocks: ['a', 'b'], skills: [], mcps: [] }, settings: {} },
      { setup: { blocks: ['b', 'a'], skills: [], mcps: [] }, settings: {} },
      (id) => id,
    );
    expect(changes).toEqual([{ kind: 'order' }]);
  });

  it('falls back to the built-in Helper template when the default is unset or gone', async () => {
    expect(await service.defaultHelperTemplateId()).toBe('builtin-template-helper');
    const t = await user(() => service.saveTemplate({ name: 'Careful reviewer', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    await user(() => service.setDefaultHelperTemplateId(t.id));
    expect(await service.defaultHelperTemplateId()).toBe(t.id);
    await user(() => service.deleteTemplate(t.id));
    expect(await service.defaultHelperTemplateId()).toBe('builtin-template-helper');
  });
});

describe('what a push did not leave on an agent can be pushed again (#4434)', () => {
  const at = (agentId: string) => ({ projectPath: '/p', agentId });
  const empty = { blocks: [], skills: [], mcps: [] };
  const asDispatcher = <T>(fn: () => T) => withSettingsSurface('dispatcher', 'dispatcher-1', fn);
  const modelTemplate = (...ids: string[]) => user(() => service.saveTemplate({ name: 'Models', description: '', setup: empty, settings: { model: 'opus' } })).then((t) => {
    for (const id of ids) Object.assign(agent(id, { templateId: t.id }), { model: 'opus' });
    return t;
  });

  it('applies it to the agent that failed, and rewrites no other', async () => {
    const skill = (name: string) => user(() => service.createPart({ name, content: { kind: 'skill', skillName: 'deploy', files: [{ path: 'SKILL.md', content: `# ${name}` }] } }));
    const one = await skill('One');
    const two = await skill('Two');
    const t = await user(() => service.saveTemplate({ name: 'Team', description: '', setup: empty, settings: {} }));
    agent('a', { templateId: t.id });
    agent('b', { skills: [one.id], templateId: t.id });
    agent('c', { templateId: t.id });
    const next = { setup: { blocks: [], skills: [two.id], mcps: [] }, settings: {} };
    const all = [at('a'), at('b'), at('c')];
    const first = await user(() => service.pushTemplate(t.id, next, all));
    expect(first.map((r) => [r.agentId, !!r.failed])).toEqual([['a', false], ['b', true], ['c', false]]);
    // The template is saved all the same (D28).
    expect((await user(() => service.getTemplate(t.id))).setup.skills).toEqual([two.id]);
    // The person clears b's clash, and turns the new skill off on a.
    agents.get('b')!.managed!.skills = [];
    agents.get('a')!.managed!.skills = [];

    const preview = await user(() => service.previewTemplatePush(t.id, next));
    expect(preview.changes).toEqual([{ kind: 'add', part: 'skill', id: two.id, name: 'Two' }]);
    expect(preview.targets.map((x) => [x.agentId, x.applicable])).toEqual([['a', 0], ['b', 1], ['c', 0]]);
    const again = await user(() => service.pushTemplate(t.id, next, all));
    expect(again.map((r) => [r.agentId, r.changed])).toEqual([['a', false], ['b', true], ['c', false]]);
    expect(agents.get('b')!.managed!.skills).toEqual([two.id]);
    expect(agents.get('a')!.managed!.skills).toEqual([]);
    expect((await user(() => service.previewTemplatePush(t.id, next))).changes).toEqual([]);
  });

  it('offers only the settings when the setup was saved and they were not, also after a restart', async () => {
    const t = await modelTemplate('a', 'b');
    const next = { setup: { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] }, settings: { model: 'sonnet' } };
    await user(() => service.pushTemplate(t.id, next, [at('a'), at('b')]));
    // a's settings were applied and reported; b's never were.
    agents.get('a')!.model = 'sonnet';
    await user(() => service.settleTemplatePush(t.id, [at('a')]));
    // The person later puts a back on the old model: that is a's own choice.
    agents.get('a')!.model = 'opus';

    const restarted = serviceAt(root);
    await restarted.ensureBuiltins();
    const preview = await user(() => restarted.previewTemplatePush(t.id, next));
    expect(preview.changes).toEqual([{ kind: 'setting', key: 'model', from: 'opus', to: 'sonnet' }]);
    expect(preview.targets.map((x) => [x.agentId, x.applicable])).toEqual([['a', 0], ['b', 1]]);
    const again = await user(() => restarted.pushTemplate(t.id, next, [at('a'), at('b')]));
    expect(again.map((r) => [r.agentId, r.changed, r.settings])).toEqual([['a', false, {}], ['b', true, { model: 'sonnet' }]]);
    await user(() => restarted.settleTemplatePush(t.id, [at('b')]));
    expect((await user(() => restarted.previewTemplatePush(t.id, next))).changes).toEqual([]);
  });

  it('keeps it for an agent the caller held back, until the template says something else', async () => {
    const t = await modelTemplate('b');
    const next = { setup: empty, settings: { model: 'sonnet' } };
    await user(() => service.pushTemplate(t.id, next, [], { deferred: [at('b')] }));
    expect((await user(() => service.previewTemplatePush(t.id, next))).targets).toMatchObject([{ agentId: 'b', applicable: 1 }]);
    // Saved without applying: the newer model replaces the one b missed.
    const later = { setup: empty, settings: { model: 'haiku' } };
    await user(() => service.saveTemplate({ id: t.id, name: 'Models', description: '', ...later }));
    expect((await user(() => service.previewTemplatePush(t.id, later))).changes).toEqual([]);
  });

  it('never gives an agent\'s push what a person\'s push chose', async () => {
    const t = await modelTemplate('b');
    const next = { setup: empty, settings: { model: 'sonnet' } };
    await user(() => service.pushTemplate(t.id, next, [], { deferred: [at('b')] }));
    expect((await asDispatcher(() => service.previewTemplatePush(t.id, next))).changes).toEqual([]);
    const [result] = await asDispatcher(() => service.pushTemplate(t.id, next, [at('b')]));
    expect(result).toMatchObject({ changed: false, settings: {} });
    // The Dispatcher's push left the person's retry in place.
    expect((await user(() => service.previewTemplatePush(t.id, next))).targets).toMatchObject([{ agentId: 'b', applicable: 1 }]);
  });

  it('takes a permission away again when it was not taken away the first time', async () => {
    const msg = { action: 'agent.message' as const, target: { kind: 'connected' as const } };
    const t = await user(() => service.saveTemplate({ name: 'Perms', description: '', setup: empty, settings: { grants: [{ ...msg, mode: 'off' }] } }));
    agent('a', { templateId: t.id });
    await updateAgentGrantChanges('a', () => ({ changes: [], template: [{ ...msg, mode: 'off' }] }));
    try {
      const next = { setup: empty, settings: {} };
      await user(() => service.pushTemplate(t.id, next, [at('a')]));
      const [again] = await user(() => service.pushTemplate(t.id, next, [at('a')]));
      expect(again.settings.grants).toEqual([{ ...msg, mode: null }]);
    } finally {
      await updateAgentGrantChanges('a', () => undefined);
    }
  });

  it('forgets agents that are gone at the next push, and only on a list it could read (#5618)', async () => {
    const t = await modelTemplate('stays', 'deleted', 'disposed', 'moved', 'plain');
    const next = { setup: empty, settings: { model: 'sonnet' } };
    await user(() => service.pushTemplate(t.id, next, [], { deferred: [...['stays', 'deleted', 'disposed', 'moved', 'plain'].map(at), { projectPath: '/removed', agentId: 'stays' }] }));
    const kept = async () => ((await createManagedStateStore(path.join(root, 'managed')).read()).unapplied?.[t.id] ?? []).map((m) => `${m.projectPath} ${m.agentId}`);
    const everyone = await kept();
    expect(everyone).toHaveLength(6);
    agents.delete('deleted');
    agents.get('disposed')!.disposedAt = '2026-01-01T00:00:00.000Z';
    agents.get('moved')!.managed!.templateId = 'template-other';
    delete agents.get('plain')!.managed;

    // The project list can't be read: nothing is known to be gone.
    const noRegistry = serviceAt(root, { listProjectsChecked: async () => ({ projects: [], readable: false }) });
    await noRegistry.ensureBuiltins();
    await user(() => noRegistry.pushTemplate(t.id, next, []));
    expect(await kept()).toEqual(everyone);
    // Nor can the project's agents: only the removed project's entry goes.
    const listAgentsChecked = vi.fn(async (_projectPath: string, _options?: { strict?: boolean }) => ({ agents: [], readable: false }));
    const noAgents = serviceAt(root, { listAgentsChecked });
    await noAgents.ensureBuiltins();
    await user(() => noAgents.pushTemplate(t.id, next, []));
    expect(await kept()).toEqual(everyone.filter((x) => x !== '/removed stays'));
    expect(listAgentsChecked).toHaveBeenCalledWith('/p', { strict: true });
    // An agent's push drops what no one can be given, whoever recorded it.
    await asDispatcher(() => service.pushTemplate(t.id, next, []));
    expect(await kept()).toEqual(['/p stays']);
  });
});

describe('managed helpers (#2899)', () => {
  it('fences helper template-choice publication after queued preparation retires the human pairing', async () => {
    await service.setHelperTemplateChoice(false);
    const recorded = vi.spyOn(audit, 'auditChanges');
    let release!: () => void, allowed = true;
    const precondition = { prepare: () => new Promise<void>(resolve => { release = resolve; }), check: () => { if (!allowed) throw new Error('original human pairing retired'); } };
    const pending = withSettingsSurface('annex_desktop', undefined, () => service.setHelperTemplateChoice(true, { expected: false, precondition }));
    const rejected = expect(pending).rejects.toThrow('original human pairing retired');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    allowed = false; release(); await rejected;
    expect(await service.helperTemplateChoice()).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'managed', 'state.json'), 'utf8')).helperTemplateChoice).not.toBe(true);
    expect(recorded).not.toHaveBeenCalled(); recorded.mockRestore();
  });
  it('records the existing helper setting audit under the original paired human surface after commit', async () => {
    await service.setHelperTemplateChoice(false);
    let origin: ReturnType<typeof audit.currentSettingsOrigin> | undefined;
    const recorded = vi.spyOn(audit, 'auditChanges').mockImplementation(async () => { origin = audit.currentSettingsOrigin(); });
    try {
      await withSettingsSurface('annex_desktop', undefined, () => service.setHelperTemplateChoice(true, { expected: false, precondition: { prepare: async () => {}, check: () => {} } }));
      expect(origin).toEqual({ surface: 'annex_desktop' });
      expect(recorded).toHaveBeenCalledWith('app', 'managed', undefined, { helperTemplateChoice: false }, { helperTemplateChoice: true }, { helperTemplateChoice: 'value' });
    } finally { recorded.mockRestore(); }
  });
  it('refuses a queued stale helper template-choice value and preserves the committed choice', async () => {
    await service.setHelperTemplateChoice(false);
    let release!: () => void, held = false;
    const first = service.setHelperTemplateChoice(true, { expected: false, precondition: { prepare: () => held ? Promise.resolve() : new Promise<void>(resolve => { held = true; release = resolve; }), check: () => {} } });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const second = service.setHelperTemplateChoice(false, { expected: false });
    const rejected = expect(second).rejects.toMatchObject({ code: 'stale' });
    release();
    await first; await rejected;
    expect(await service.helperTemplateChoice()).toBe(true);
  });
  it('resolves helper default IDs on the current host and refuses stale defaults', async () => {
    const first = await user(() => service.saveTemplate({ name: 'Host-only first', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    const second = await user(() => service.saveTemplate({ name: 'Host-only second', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    await service.setDefaultHelperTemplateId(first.id, { expected: DEFAULT_HELPER_TEMPLATE_ID });
    await expect(service.setDefaultHelperTemplateId(second.id, { expected: DEFAULT_HELPER_TEMPLATE_ID })).rejects.toMatchObject({ code: 'stale' });
    await expect(service.setDefaultHelperTemplateId('controller-only-template', { expected: first.id })).rejects.toMatchObject({ code: 'not_found' });
    expect(await service.defaultHelperTemplateId()).toBe(first.id);
  });
  // These are the "Let orchestrators choose helper templates" behaviors; off is covered below.
  beforeEach(async () => { await user(() => service.setHelperTemplateChoice(true)); });

  it('builds a helper from the default template with parts added and removed for it only', async () => {
    const { managedHelperSetup } = await import('./helpers');
    const pw = await user(() => service.createPart({ name: 'Playwright', content: { kind: 'mcp', serverKey: 'playwright', transport: 'stdio', command: 'npx' } }));
    const setup = await user(() => managedHelperSetup(service, { addParts: [pw.id], removeParts: [BUILTIN_BLOCK_IDS.basics] }));
    expect(setup.templateId).toBe('builtin-template-helper');
    expect(setup.blocks).toEqual([BUILTIN_BLOCK_IDS.identityHelper, BUILTIN_BLOCK_IDS.helper]);
    expect(setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, pw.id]);
    const template = await user(() => service.getTemplate('builtin-template-helper'));
    expect(template.setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
    // Kept for the helper's Details: "Helper template, plus Playwright, minus Clubhouse basics" (D91).
    expect(setup.helperChanges).toEqual({ added: [pw.id], removed: [BUILTIN_BLOCK_IDS.basics] });
  });

  it('records no change for a part the template already has, or one removed and added back', async () => {
    const { managedHelperSetup } = await import('./helpers');
    const same = await user(() => managedHelperSetup(service, { addParts: [BUILTIN_BLOCK_IDS.identity] }));
    expect(same.helperChanges).toEqual({ added: [], removed: [] });
    const back = await user(() => managedHelperSetup(service, { removeParts: [BUILTIN_BLOCK_IDS.basics], addParts: [BUILTIN_BLOCK_IDS.basics] }));
    expect(back.helperChanges).toEqual({ added: [], removed: [] });
  });

  it('records changes against what the helper gets after the working Identity swap (#2902)', async () => {
    const { managedHelperSetup } = await import('./helpers');
    // The swap itself is no change: the template's Identity is the working one for every helper.
    const plain = await user(() => managedHelperSetup(service, {}));
    expect(plain.blocks).toContain(BUILTIN_BLOCK_IDS.identityHelper);
    expect(plain.helperChanges).toEqual({ added: [], removed: [] });
    // Removing either Identity removes the one the helper had, and that is what Details names.
    const noIdentity = await user(() => managedHelperSetup(service, { removeParts: [BUILTIN_BLOCK_IDS.identity] }));
    expect(noIdentity.blocks).not.toContain(BUILTIN_BLOCK_IDS.identityHelper);
    expect(noIdentity.helperChanges).toEqual({ added: [], removed: [BUILTIN_BLOCK_IDS.identityHelper] });
  });

  it('names a template, and refuses an unknown template or part', async () => {
    const { managedHelperSetup } = await import('./helpers');
    const qa = await user(() => managedHelperSetup(service, { template: 'builtin-template-quality-assurance' }));
    expect(qa.blocks).toContain(BUILTIN_BLOCK_IDS.qa);
    // A helper works on the branch it was given: the working Identity, never the durable one (#2902).
    expect(qa.blocks[0]).toBe(BUILTIN_BLOCK_IDS.identityHelper);
    expect(qa.blocks).not.toContain(BUILTIN_BLOCK_IDS.identity);
    expect(qa.skills).toContain(BUILTIN_SKILL_IDS.postResultPr);
    await expect(user(() => managedHelperSetup(service, { template: 'nope' }))).rejects.toThrow(/no template "nope"/);
    await expect(user(() => managedHelperSetup(service, { addParts: ['nope'] }))).rejects.toThrow(/no agent part "nope"/);
    await expect(user(() => managedHelperSetup(service, { removeParts: ['nope'] }))).rejects.toThrow(/no agent part "nope"/);
    await expect(user(() => managedHelperSetup(service, { removeParts: [BUILTIN_BLOCK_IDS.qa] }))).rejects.toThrow(/isn't in template "builtin-template-helper"/);
  });

  it('checks removeParts and addParts against the working Identity a helper gets, and never gives it both (#2902)', async () => {
    const { managedHelperSetup } = await import('./helpers');
    const { identity, identityHelper, qa, basics } = BUILTIN_BLOCK_IDS;
    // The QA template lists the durable Identity; its helper gets the working one.
    const tpl = 'builtin-template-quality-assurance';
    expect((await user(() => service.getTemplate(tpl))).setup.blocks[0]).toBe(identity);
    // Removing either id removes the Identity the helper gets.
    for (const id of [identity, identityHelper]) {
      const setup = await user(() => managedHelperSetup(service, { template: tpl, removeParts: [id] }));
      expect(setup.blocks, id).toEqual([basics, qa]);
    }
    // Adding either id is the working one, once.
    for (const id of [identity, identityHelper]) {
      const setup = await user(() => managedHelperSetup(service, { template: tpl, addParts: [id] }));
      expect(setup.blocks, id).toEqual([identityHelper, basics, qa]);
    }
    // Removed, then added back, it's the working one too.
    const back = await user(() => managedHelperSetup(service, { template: tpl, removeParts: [identity], addParts: [identity] }));
    expect(back.blocks).toEqual([basics, qa, identityHelper]);
    // A template that lists both gives the helper the working one once.
    const both = await user(() => service.saveTemplate({ name: 'Both', description: '', setup: { blocks: [identity, basics, identityHelper], skills: [], mcps: [] }, settings: {} }));
    expect((await user(() => managedHelperSetup(service, { template: both.id }))).blocks).toEqual([identityHelper, basics]);
  });

  it('never removes the Clubhouse MCP part, and adds it to a template without it', async () => {
    const { managedHelperSetup, HELPER_KEEPS_CLUBHOUSE_PART } = await import('./helpers');
    await expect(user(() => managedHelperSetup(service, { removeParts: [CLUBHOUSE_MCP_PART_ID] }))).rejects.toThrow(HELPER_KEEPS_CLUBHOUSE_PART);
    const bare = await user(() => service.saveTemplate({ name: 'No bridge', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    expect((await user(() => managedHelperSetup(service, { template: bare.id }))).mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
  });

  it('refuses a setup saving would refuse, such as two skills with one folder', async () => {
    const { managedHelperSetup } = await import('./helpers');
    const one = await user(() => service.createPart({ name: 'Ship one', content: { kind: 'skill', skillName: 'ship', files: [{ path: 'SKILL.md', content: '# 1' }] } }));
    const two = await user(() => service.createPart({ name: 'Ship two', content: { kind: 'skill', skillName: 'ship', files: [{ path: 'SKILL.md', content: '# 2' }] } }));
    await expectCode(user(() => managedHelperSetup(service, { addParts: [one.id, two.id] })), 'invalid');
  });

  it('installs the built-ins first when a helper starts before they are installed, and retries after a failed install', async () => {
    const { managedHelperSetup } = await import('./helpers');
    const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-agents-fresh-'));
    const fresh = createManagedAgentsService({
      catalog: createAssetCatalogStore({ dir: path.join(freshRoot, 'catalog') }),
      state: createManagedStateStore(path.join(freshRoot, 'managed')),
      listProjects: async () => [],
      listAgents: async () => [],
      getAgent: async () => null,
      setManagedSetup: async () => {},
      isRunning: () => false,
    });
    const install = vi.spyOn(fresh, 'ensureBuiltins').mockRejectedValueOnce(new Error('disk full'));
    // The failed install is logged, and the start is refused for the part it needs.
    await expect(user(() => managedHelperSetup(fresh, {}))).rejects.toThrow();
    const setup = await user(() => managedHelperSetup(fresh, {}));
    expect(setup.templateId).toBe('builtin-template-helper');
    expect(setup.mcps).toContain(CLUBHOUSE_MCP_PART_ID);
    await user(() => managedHelperSetup(fresh, {}));
    // Once installed, later starts don't install again.
    expect(install).toHaveBeenCalledTimes(2);
  });
});

describe('template settings beyond parts (#2898)', () => {
  it('Save as template captures effort, auto-sleep and the helper template', async () => {
    const a = agent('a', { blocks: [BUILTIN_BLOCK_IDS.identity] });
    Object.assign(a, { orchestrator: 'claude-code', model: 'opus', effort: 'high', idleSleep: 30, helperTemplateId: 'builtin-template-quality-assurance', orchestration: { orchestrate: true, maxHelpers: 4 } });
    const saved = await user(() => service.templateFromAgent('/p', 'a', 'Lead'));
    expect(saved.settings).toEqual({
      orchestrator: 'claude-code', model: 'opus', effort: 'high', idleSleep: 30,
      helperTemplateId: 'builtin-template-quality-assurance', orchestration: { orchestrate: true, maxHelpers: 4 },
    });
  });

  it('keeps only settings a template can hold: no null and no bad values', async () => {
    const t = await user(() => service.saveTemplate({
      name: 'Loose', description: '', setup: { blocks: [], skills: [], mcps: [] },
      settings: { effort: null, idleSleep: null, helperTemplateId: null, model: 'opus' },
    }));
    expect(t.settings).toEqual({ model: 'opus' });
    const bad = await user(() => service.saveTemplate({
      name: 'Bad', description: '', setup: { blocks: [], skills: [], mcps: [] },
      settings: { effort: 'NOT A LEVEL', idleSleep: -5 as number, helperTemplateId: '' },
    }));
    expect(bad.settings).toEqual({});
    const ok = await user(() => service.saveTemplate({
      name: 'Kept', description: '', setup: { blocks: [], skills: [], mcps: [] },
      settings: { effort: 'low', idleSleep: 'never', helperTemplateId: 'builtin-template-helper' },
    }));
    expect(ok.settings).toEqual({ effort: 'low', idleSleep: 'never', helperTemplateId: 'builtin-template-helper' });
  });

  it('lists setting changes for the push dialog, with helper templates by name, and counts what still applies', async () => {
    const t = await user(() => service.saveTemplate({
      name: 'Lead', description: '', setup: { blocks: [], skills: [], mcps: [] },
      settings: { orchestration: { orchestrate: true, maxHelpers: 5 }, effort: 'high' },
    }));
    const a = agent('a', { templateId: t.id });
    Object.assign(a, { orchestration: { orchestrate: true, maxHelpers: 5 }, effort: 'high' });
    const b = agent('b', { templateId: t.id });
    Object.assign(b, { orchestration: { orchestrate: true, maxHelpers: 3 }, helperTemplateId: 'builtin-template-quality-assurance', idleSleep: 15 });
    const next = {
      setup: { blocks: [], skills: [], mcps: [] },
      settings: { orchestration: { orchestrate: true, maxHelpers: 3 }, helperTemplateId: 'builtin-template-quality-assurance', idleSleep: 15 },
    };
    const preview = await user(() => service.previewTemplatePush(t.id, next));
    expect(preview.changes).toEqual([
      { kind: 'setting', key: 'effort', from: 'high', to: 'CLI default' },
      { kind: 'setting', key: 'orchestration.maxHelpers', from: '5', to: '3' },
      { kind: 'setting', key: 'idleSleep', from: 'app default', to: '15 min' },
      { kind: 'setting', key: 'helperTemplateId', from: 'app default', to: 'Quality Assurance (pull request)' },
    ]);
    // b already has three of the four; a has none of them.
    expect(preview.targets.find((x) => x.agentId === 'a')).toMatchObject({ applicable: 4, total: 4 });
    expect(preview.targets.find((x) => x.agentId === 'b')).toMatchObject({ applicable: 0, total: 4 });

    const results = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'a' }, { projectPath: '/p', agentId: 'b' }]));
    // What a template no longer sets goes back to the default: null clears it.
    expect(results.find((r) => r.agentId === 'a')!.settings).toEqual({
      effort: null, orchestration: { maxHelpers: 3 }, idleSleep: 15, helperTemplateId: 'builtin-template-quality-assurance',
    });
    expect(results.find((r) => r.agentId === 'b')!.changed).toBe(false);
    expect((await user(() => service.getTemplate(t.id))).settings).toEqual(next.settings);
  });
});

describe('a template\'s Clubhouse permissions (#2971)', () => {
  const msg = { action: 'agent.message' as const, target: { kind: 'connected' as const } };
  const settingsWrite = { action: 'settings.app.write' as const, target: { kind: 'app' as const } };

  it('keeps well-formed permissions, and refuses a list that isn\'t one', async () => {
    const t = await user(() => service.saveTemplate({
      name: 'Quiet', description: '', setup: { blocks: [], skills: [], mcps: [] },
      settings: { grants: [{ ...msg, mode: 'off' }] },
    }));
    expect(t.settings.grants).toEqual([{ ...msg, mode: 'off' }]);
    await expect(user(() => service.previewTemplatePush(t.id, { setup: t.setup, settings: { grants: [{ action: 'root', target: { kind: 'app' }, mode: 'allow' }] as never } })))
      .rejects.toThrow(/Clubhouse permissions/);
  });

  it.each(['connection.manage', 'connection.read'] as const)('keeps explicit %s Ask first in Save as template and its saved setup', async action => {
    const own = { action, target: { kind: 'self' }, mode: 'ask' } as const;
    const id = 'explicit-own-connection-ask';
    agent(id, {});
    await updateAgentGrantChanges(id, () => ({ changes: [{ ...own, by: 'user' }] }));
    try {
      const saved = await user(() => service.templateFromAgent('/p', id, 'Ask for own reads'));
      expect(saved.settings.grants).toEqual([own]);
      expect((await service.getTemplate(saved.id)).settings.grants).toEqual([own]);
      expect((await service.setupFromTemplate(saved.id)).settings.grants).toEqual([own]);
      const removed = await user(() => service.previewTemplatePush(saved.id, { setup: saved.setup, settings: {} }));
      expect(removed.changes).toContainEqual({
        kind: 'setting', key: `grants.${action}@self`, from: 'Ask first', to: 'default',
        label: `Clubhouse permission: ${action === 'connection.read' ? 'View connections' : 'Make and remove connections'} (Itself)`,
      });
    } finally { await updateAgentGrantChanges(id, () => undefined); }
  });

  it('lists each permission that changes by name, and a push sets or takes away just those', async () => {
    const t = await user(() => service.saveTemplate({
      name: 'Perms', description: '', setup: { blocks: [], skills: [], mcps: [] },
      settings: { grants: [{ ...msg, mode: 'off' }] },
    }));
    agent('a', { templateId: t.id });
    const next = { setup: { blocks: [], skills: [], mcps: [] }, settings: { grants: [{ ...settingsWrite, mode: 'ask' as const }] } };
    const preview = await user(() => service.previewTemplatePush(t.id, next));
    expect(preview.changes).toEqual([
      { kind: 'setting', key: 'grants.agent.message@connected', from: 'Off', to: 'default', label: 'Clubhouse permission: Send messages and files (Connected agents)' },
      { kind: 'setting', key: 'grants.settings.app.write@app', from: 'default', to: 'Ask first', label: 'Clubhouse permission: Change app settings (The app)' },
    ]);
    const [result] = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'a' }]));
    expect(result.settings.grants).toEqual([{ ...msg, mode: null }, { ...settingsWrite, mode: 'ask' }]);
  });

  it('counts a permission change by the agent\'s template layer, not the person\'s own change over it', async () => {
    const t = await user(() => service.saveTemplate({
      name: 'Layered', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: { grants: [{ ...msg, mode: 'off' }] },
    }));
    agent('a', { templateId: t.id });
    agent('b', { templateId: t.id });
    await updateAgentGrantChanges('a', () => ({ changes: [{ ...msg, mode: 'ask', by: 'user' }], template: [{ ...msg, mode: 'off' }] }));
    await updateAgentGrantChanges('b', () => ({ changes: [], template: [{ ...msg, mode: 'ask' }] }));
    try {
      const preview = await user(() => service.previewTemplatePush(t.id, { setup: t.setup, settings: { grants: [{ ...msg, mode: 'ask' }] } }));
      expect(preview.targets.find((x) => x.agentId === 'a')).toMatchObject({ applicable: 1 });
      expect(preview.targets.find((x) => x.agentId === 'b')).toMatchObject({ applicable: 0, note: 'Clubhouse permission: Send messages and files (Connected agents) already Ask first' });
    } finally {
      await updateAgentGrantChanges('a', () => undefined);
      await updateAgentGrantChanges('b', () => undefined);
    }
  });
});

describe('an effort goes only with the model it is for (D81)', () => {
  const empty = { blocks: [], skills: [], mcps: [] };

  it('a model-only push sends the template\'s effort with the new model, and the preview says so', async () => {
    const t = await user(() => service.saveTemplate({ name: 'Lead', description: '', setup: empty, settings: { orchestrator: 'claude-code', model: 'opus', effort: 'high' } }));
    const a = agent('a', { templateId: t.id });
    Object.assign(a, { orchestrator: 'claude-code', model: 'opus', effort: 'high' });
    const next = { setup: empty, settings: { orchestrator: 'claude-code', model: 'sonnet', effort: 'high' } };
    const preview = await user(() => service.previewTemplatePush(t.id, next));
    expect(preview.changes).toEqual([
      { kind: 'setting', key: 'model', from: 'opus', to: 'sonnet' },
      { kind: 'setting', key: 'effort', from: 'reset by the new model', to: 'high', followsModel: true },
    ]);
    expect(preview.targets[0]).toMatchObject({ applicable: 2, total: 2 });
    const [result] = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'a' }]));
    // Applied in one write after the model, so updateDurableConfig doesn't clear it.
    expect(result.settings).toEqual({ model: 'sonnet', effort: 'high' });
  });

  it('a model-only push with no template effort lists the reset, and sends no effort', async () => {
    const t = await user(() => service.saveTemplate({ name: 'Plain', description: '', setup: empty, settings: { model: 'opus' } }));
    const a = agent('a', { templateId: t.id });
    Object.assign(a, { model: 'opus', effort: 'high' });
    const b = agent('b', { templateId: t.id });
    Object.assign(b, { model: 'opus' });
    const next = { setup: empty, settings: { model: 'sonnet' } };
    const preview = await user(() => service.previewTemplatePush(t.id, next));
    expect(preview.changes[1]).toEqual({ kind: 'setting', key: 'effort', from: 'reset by the new model', to: 'CLI default', followsModel: true });
    // Only an agent with an effort loses one.
    expect(preview.targets.find((x) => x.agentId === 'a')).toMatchObject({ applicable: 2, total: 2 });
    expect(preview.targets.find((x) => x.agentId === 'b')).toMatchObject({ applicable: 1, total: 2 });
    const results = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'a' }]));
    expect(results[0].settings).toEqual({ model: 'sonnet' });
  });

  it('an effort-only push skips an agent that runs its own model, and says why', async () => {
    const t = await user(() => service.saveTemplate({ name: 'Lead', description: '', setup: empty, settings: { model: 'opus' } }));
    const same = agent('same', { templateId: t.id });
    Object.assign(same, { model: 'opus' });
    const own = agent('own', { templateId: t.id });
    Object.assign(own, { model: 'sonnet', effort: 'low' });
    const next = { setup: empty, settings: { model: 'opus', effort: 'high' } };
    const preview = await user(() => service.previewTemplatePush(t.id, next));
    expect(preview.changes).toEqual([{ kind: 'setting', key: 'effort', from: 'CLI default', to: 'high' }]);
    expect(preview.targets.find((x) => x.agentId === 'same')).toMatchObject({ applicable: 1, total: 1 });
    expect(preview.targets.find((x) => x.agentId === 'own')).toMatchObject({ applicable: 0, total: 1, note: 'effort not applied: it runs another model' });
    const results = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'same' }, { projectPath: '/p', agentId: 'own' }]));
    expect(results.find((r) => r.agentId === 'same')!.settings).toEqual({ effort: 'high' });
    expect(results.find((r) => r.agentId === 'own')!.changed).toBe(false);
  });

  it('pushing a template whose Access is no longer set gives agents the Default access, and leaves one already there (#2998)', async () => {
    const fas = await import('../free-agent-settings');
    const spy = vi.spyOn(fas, 'getDefaultAccess').mockReturnValue('auto_edit');
    try {
      const t = await user(() => service.saveTemplate({ name: 'Leveled', description: '', setup: empty, settings: { access: 'auto' } }));
      const on = agent('on', { templateId: t.id });
      Object.assign(on, { access: 'auto' });
      const there = agent('there', { templateId: t.id });
      Object.assign(there, { access: 'auto_edit' });
      const next = { setup: empty, settings: {} };
      const preview = await user(() => service.previewTemplatePush(t.id, next));
      expect(preview.changes).toEqual([{ kind: 'setting', key: 'access', from: 'Auto', to: 'Auto-accept edits (Default access)' }]);
      expect(preview.targets.find((x) => x.agentId === 'on')).toMatchObject({ applicable: 1 });
      expect(preview.targets.find((x) => x.agentId === 'there')).toMatchObject({ applicable: 0 });
      const results = await user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'on' }, { projectPath: '/p', agentId: 'there' }]));
      expect(results.find((r) => r.agentId === 'on')!.settings).toEqual({ access: 'auto_edit' });
      expect(results.find((r) => r.agentId === 'there')!.changed).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a push whose settings a setting doesn\'t take before any agent is written', async () => {
    const skill = await user(() => service.createPart({ name: 'Notes', content: { kind: 'skill', skillName: 'notes', files: [{ path: 'SKILL.md', content: '# n' }] } }));
    const t = await user(() => service.saveTemplate({ name: 'Team', description: '', setup: empty, settings: {} }));
    agent('a', { templateId: t.id });
    for (const settings of [{ effort: 'High; rm -rf' }, { idleSleep: -1 }, { orchestration: { maxHelpers: 0 } }, { helperTemplateId: 7 }, { orchestrator: '../x' }]) {
      const next = { setup: { blocks: [], skills: [skill.id], mcps: [] }, settings: settings as never };
      await expectCode(user(() => service.pushTemplate(t.id, next, [{ projectPath: '/p', agentId: 'a' }])), 'invalid');
      await expectCode(user(() => service.previewTemplatePush(t.id, next)), 'invalid');
    }
    expect(agents.get('a')!.managed!.skills).toEqual([]);
    expect((await user(() => service.getTemplate(t.id))).setup.skills).toEqual([]);
  });
});

describe('letting orchestrators choose helper templates (D31)', () => {
  it('is off by default and kept in managed state', async () => {
    expect(await service.helperTemplateChoice()).toBe(false);
    await user(() => service.setHelperTemplateChoice(true));
    expect(await service.helperTemplateChoice()).toBe(true);
    const state = JSON.parse(fs.readFileSync(path.join(root, 'managed', 'state.json'), 'utf-8'));
    expect(state.helperTemplateChoice).toBe(true);
    await user(() => service.setHelperTemplateChoice(false));
    expect(await service.helperTemplateChoice()).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'managed', 'state.json'), 'utf-8'))).not.toHaveProperty('helperTemplateChoice');
  });

  it('off, uses only the default helper template and refuses another template or part changes', async () => {
    const { managedHelperSetup, HELPER_TEMPLATE_CHOICE_OFF } = await import('./helpers');
    expect((await user(() => managedHelperSetup(service, {}))).templateId).toBe('builtin-template-helper');
    // Naming the default is no choice.
    expect((await user(() => managedHelperSetup(service, { template: 'builtin-template-helper' }))).templateId).toBe('builtin-template-helper');
    for (const args of [{ template: 'builtin-template-quality-assurance' }, { addParts: [BUILTIN_BLOCK_IDS.qa] }, { removeParts: [BUILTIN_BLOCK_IDS.basics] }]) {
      await expect(user(() => managedHelperSetup(service, args))).rejects.toThrow(HELPER_TEMPLATE_CHOICE_OFF);
    }
    expect(HELPER_TEMPLATE_CHOICE_OFF).toContain('the Helpers page in Settings');
  });

  it('uses the orchestrator\'s own helper template, falling back to the app default when it is gone (#2895)', async () => {
    const { managedHelperSetup, helperTemplateFor, HELPER_TEMPLATE_CHOICE_OFF } = await import('./helpers');
    // Choice off: the person set it, so it is no choice, and naming it or the app default passes.
    expect((await user(() => managedHelperSetup(service, {}, 'builtin-template-quality-assurance'))).templateId).toBe('builtin-template-quality-assurance');
    expect((await user(() => managedHelperSetup(service, { template: 'builtin-template-quality-assurance' }, 'builtin-template-quality-assurance'))).templateId).toBe('builtin-template-quality-assurance');
    expect((await user(() => managedHelperSetup(service, { template: 'builtin-template-helper' }, 'builtin-template-quality-assurance'))).templateId).toBe('builtin-template-helper');
    await expect(user(() => managedHelperSetup(service, { template: 'builtin-template-orchestrator' }, 'builtin-template-quality-assurance'))).rejects.toThrow(HELPER_TEMPLATE_CHOICE_OFF);
    const t = await user(() => service.saveTemplate({ name: 'Gone soon', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    expect(await helperTemplateFor(service, t.id)).toEqual({ templateId: t.id, appDefault: 'builtin-template-helper' });
    await user(() => service.deleteTemplate(t.id));
    expect(await helperTemplateFor(service, t.id)).toEqual({ templateId: 'builtin-template-helper', appDefault: 'builtin-template-helper' });
    expect((await user(() => managedHelperSetup(service, {}, t.id))).templateId).toBe('builtin-template-helper');
  });

  it('off, follows the default the person picked', async () => {
    const { managedHelperSetup } = await import('./helpers');
    await user(() => service.setDefaultHelperTemplateId('builtin-template-quality-assurance'));
    const setup = await user(() => managedHelperSetup(service, {}));
    expect(setup.templateId).toBe('builtin-template-quality-assurance');
    expect((await user(() => managedHelperSetup(service, { template: 'builtin-template-quality-assurance' }))).templateId).toBe('builtin-template-quality-assurance');
  });
});

describe('checkSetup', () => {
  it('runs saveSetup\'s checks without saving anything', async () => {
    agent('a', {});
    const checked = await user(() => service.checkSetup({ blocks: [BUILTIN_BLOCK_IDS.identity, BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] }));
    expect(checked).toEqual({ version: 1, plugins: [], blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] });
    expect(agents.get('a')!.managed!.blocks).toEqual([]);
    await expectCode(user(() => service.checkSetup({ blocks: ['no-such-part'], skills: [], mcps: [] })), 'not_found');
  });
});

describe('the Clubhouse MCP part is in every setup and template (D69)', () => {
  it('saveSetup and checkSetup add it first when it is left out', async () => {
    agent('a', {});
    const other = await user(() => service.createPart({ name: 'Docs', content: { kind: 'mcp', serverKey: 'docs', transport: 'http', url: 'https://docs.example.com/mcp' } }));
    const saved = await user(() => service.saveSetup('/p', 'a', { blocks: [], skills: [], mcps: [other.id] }));
    expect(saved.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, other.id]);
    expect(agents.get('a')!.managed!.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, other.id]);
    // Where the setup already has it, its place is kept.
    expect((await user(() => service.checkSetup({ blocks: [], skills: [], mcps: [other.id, CLUBHOUSE_MCP_PART_ID] }))).mcps).toEqual([other.id, CLUBHOUSE_MCP_PART_ID]);
  });

  it('saveTemplate adds it, and setupFromTemplate gives it', async () => {
    const t = await user(() => service.saveTemplate({ name: 'Bare', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    expect(t.setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
    expect((await user(() => service.setupFromTemplate(t.id))).setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
  });

  it('reads a custom template saved without it as having it', async () => {
    await createManagedStateStore(path.join(root, 'managed')).update((s) => {
      s.templates['template-old'] = { id: 'template-old', name: 'Old', description: '', builtin: false, setup: { blocks: [], skills: [], mcps: [] }, settings: {}, updatedAt: '2026-01-01T00:00:00.000Z' };
    });
    expect((await user(() => service.getTemplate('template-old'))).setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
    expect((await user(() => service.setupFromTemplate('template-old'))).setup.mcps).toEqual([CLUBHOUSE_MCP_PART_ID]);
  });

  it('refuses to copy it', async () => {
    await expectCode(user(() => service.forkPart({ id: CLUBHOUSE_MCP_PART_ID })), 'invalid');
  });
});

describe('attribution and helper changes (#2899, #2900)', () => {
  const asDispatcher = <T>(fn: () => T) => withSettingsSurface('dispatcher', 'dispatcher-1', fn);

  it('records the Dispatcher on a setup it saves, and clears it when the person saves', async () => {
    agent('a', { blocks: [BUILTIN_BLOCK_IDS.identity] });
    const saved = await asDispatcher(() => service.saveSetup('/p', 'a', { blocks: [], skills: [], mcps: [] }));
    expect(saved.updatedBy).toBe('Dispatcher');
    expect(agents.get('a')!.managed!.updatedBy).toBe('Dispatcher');
    expect(Date.parse(agents.get('a')!.managed!.updatedAt!)).not.toBeNaN();
    await user(() => service.saveSetup('/p', 'a', { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] }));
    expect(agents.get('a')!.managed!.updatedBy).toBeUndefined();
    expect(agents.get('a')!.managed!.updatedAt).toBeDefined();
  });

  it('ignores bookkeeping a caller passes inside the setup', async () => {
    agent('a', { blocks: [] });
    await user(() => service.saveSetup('/p', 'a', { blocks: [], skills: [], mcps: [], updatedBy: 'Someone', helperChanges: { added: ['x'], removed: [] } }));
    expect(agents.get('a')!.managed!.updatedBy).toBeUndefined();
    expect(agents.get('a')!.managed!.helperChanges).toBeUndefined();
  });

  it('records the Dispatcher on a template it saves and on a push', async () => {
    const t = await asDispatcher(() => service.saveTemplate({ name: 'Reviewer', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    expect(t.updatedBy).toBe('Dispatcher');
    const again = await user(() => service.saveTemplate({ id: t.id, name: 'Reviewer', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    expect(again.updatedBy).toBeUndefined();
    await asDispatcher(() => service.pushTemplate(t.id, { setup: { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] }, settings: {} }, []));
    expect((await service.getTemplate(t.id)).updatedBy).toBe('Dispatcher');
  });

  it('keeps start_helper changes while the parts stay, and drops them once they change', async () => {
    agent('h', { blocks: [] });
    const changes = { added: [BUILTIN_BLOCK_IDS.identity], removed: [] };
    await user(() => service.saveSetup('/p', 'h', { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] }, { helperChanges: changes }));
    expect(agents.get('h')!.managed!.helperChanges).toEqual(changes);
    // The same parts saved again (a push that changed nothing, say): still true.
    await user(() => service.saveSetup('/p', 'h', { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] }));
    expect(agents.get('h')!.managed!.helperChanges).toEqual(changes);
    await user(() => service.saveSetup('/p', 'h', { blocks: [], skills: [], mcps: [] }));
    expect(agents.get('h')!.managed!.helperChanges).toBeUndefined();
  });

  it('lists the agents made from a template', async () => {
    const t = await user(() => service.saveTemplate({ name: 'Mine', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    agent('a', { templateId: t.id });
    agent('b', {});
    running.add('a');
    expect(await service.templateConsumers(t.id)).toEqual([expect.objectContaining({ agentId: 'a', running: true, projectName: 'Project' })]);
  });
});

describe('stale renames and description edits (#2897, D92)', () => {
  it('refuses a save whose name was changed since it was opened, and keeps the rename', async () => {
    const part = await user(() => service.createPart({ name: 'Rules', description: 'Old', content: { kind: 'block', content: 'one' } }));
    // Someone else renames it: the revision doesn't move.
    const renamed = await user(() => service.updatePart({ id: part.id, expectedRevision: part.revision, expectedName: 'Rules', name: 'House rules' }));
    expect(renamed.revision).toBe(part.revision);
    // The editor opened "Rules" and sends that name back with its text.
    await expectCode(user(() => service.updatePart({ id: part.id, expectedRevision: part.revision, expectedName: 'Rules', expectedDescription: 'Old', name: 'Rules', description: 'Old', content: { kind: 'block', content: 'two' } })), 'stale');
    const now = await user(() => service.getPart(part.id));
    expect(now.name).toBe('House rules');
    expect(now.content).toEqual({ kind: 'block', content: 'one' });
    // Pinned to what is there now, it saves.
    const saved = await user(() => service.updatePart({ id: part.id, expectedRevision: now.revision, expectedName: 'House rules', expectedDescription: 'Old', name: 'Rules', content: { kind: 'block', content: 'two' } }));
    expect(saved.name).toBe('Rules');
  });

  it('refuses a save whose description was changed since it was opened', async () => {
    const part = await user(() => service.createPart({ name: 'Notes', description: 'Old', content: { kind: 'block', content: 'one' } }));
    await user(() => service.updatePart({ id: part.id, expectedRevision: part.revision, expectedDescription: 'Old', description: 'New' }));
    await expectCode(user(() => service.updatePart({ id: part.id, expectedRevision: part.revision, expectedName: 'Notes', expectedDescription: 'Old', description: 'Old', content: { kind: 'block', content: 'two' } })), 'stale');
    expect((await user(() => service.getPart(part.id))).description).toBe('New');
    // No description before counts as empty.
    const bare = await user(() => service.createPart({ name: 'Bare', content: { kind: 'block', content: 'x' } }));
    await user(() => service.updatePart({ id: bare.id, expectedRevision: bare.revision, expectedDescription: '', description: 'Now one' }));
  });
});

describe('duplicate persona copies (#3579)', () => {
  const persona = BUILTIN_TEXT['orchestrator.md'];
  const before = '# Project\n\nUse pnpm.\n\n';
  const between = 'Ask before merging.\n\n';
  const after = '\n## Mine\n\nKeep this.\n';
  const bloated = `${before}${persona}\n\n${persona}\n\n${between}${persona}${after}`;
  const blockText = async (id: string) => {
    const content = (await user(() => service.getPart(id))).content;
    return content.kind === 'block' ? content.content : null;
  };
  const notesBlock = async (content = bloated) => user(() => service.createPart({ name: 'clever-panda notes', content: { kind: 'block', content } }));

  it('offers the block with its count and size, and removing keeps one copy and the person\'s text, as a new revision', async () => {
    const block = await notesBlock();
    agent('panda', { blocks: [block.id] });
    const [offer] = await user(() => service.personaCopies('/p', 'panda'));
    expect(offer).toMatchObject({ blockId: block.id, blockName: 'clever-panda notes', revision: block.revision, personas: [{ name: 'Orchestrator', copies: 3, keep: 'one' }], removed: 2 });
    const expected = `${before}${between}${persona}${after}`;
    expect(offer.bytesSaved).toBe(Buffer.byteLength(bloated) - Buffer.byteLength(expected));

    const removal = await user(() => service.removePersonaCopies({ projectPath: '/p', agentId: 'panda', id: block.id, expectedRevision: block.revision, expectedRemoved: 2 }));
    expect(removal).toMatchObject({ blockId: block.id, fromRevision: block.revision, revision: block.revision + 1, removed: 2 });
    expect(await blockText(block.id)).toBe(expected);
    expect(await user(() => service.personaCopies('/p', 'panda'))).toEqual([]);
  });

  it('Undo brings the text back as a newer revision, and the earlier revisions stay in the catalog', async () => {
    const block = await notesBlock();
    agent('panda', { blocks: [block.id] });
    const removal = await user(() => service.removePersonaCopies({ projectPath: '/p', agentId: 'panda', id: block.id, expectedRevision: block.revision, expectedRemoved: 2 }));
    const undone = await user(() => service.restorePartRevision({ id: block.id, revision: removal.fromRevision, expectedRevision: removal.revision }));
    expect(undone.revision).toBe(removal.revision + 1);
    expect(await blockText(block.id)).toBe(bloated);
    // Read straight from the catalog on disk: nothing was deleted, so either text can be brought back later.
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    expect(await catalog.readRevision(block.id, removal.fromRevision)).toMatchObject({ content: bloated });
    expect(await catalog.readRevision(block.id, removal.revision)).toMatchObject({ content: `${before}${between}${persona}${after}` });
  });

  it('refuses a stale removal and a stale Undo', async () => {
    const block = await notesBlock();
    agent('panda', { blocks: [block.id] });
    await user(() => service.updatePart({ id: block.id, expectedRevision: block.revision, content: { kind: 'block', content: `${bloated}\nmore` } }));
    await expectCode(user(() => service.removePersonaCopies({ projectPath: '/p', agentId: 'panda', id: block.id, expectedRevision: block.revision, expectedRemoved: 2 })), 'stale');
    const removal = await user(() => service.removePersonaCopies({ projectPath: '/p', agentId: 'panda', id: block.id, expectedRevision: block.revision + 1, expectedRemoved: 2 }));
    await user(() => service.updatePart({ id: block.id, expectedRevision: removal.revision, content: { kind: 'block', content: 'edited since' } }));
    await expectCode(user(() => service.restorePartRevision({ id: block.id, revision: removal.fromRevision, expectedRevision: removal.revision })), 'stale');
  });

  it('refuses a removal whose count changed since the offer', async () => {
    const block = await notesBlock();
    agent('panda', { blocks: [block.id] });
    const [offer] = await user(() => service.personaCopies('/p', 'panda'));
    expect(offer.removed).toBe(2);
    // The built-in is added meanwhile: removal would now take all three.
    agent('panda', { blocks: [block.id, BUILTIN_BLOCK_IDS.orchestrator] });
    await expectCode(user(() => service.removePersonaCopies({ projectPath: '/p', agentId: 'panda', id: block.id, expectedRevision: offer.revision, expectedRemoved: offer.removed })), 'stale');
    expect(await blockText(block.id)).toBe(bloated);
  });

  it('keeps none only when every agent using the block has the built-in Orchestrator block and no template lists it', async () => {
    const block = await notesBlock();
    agent('panda', { blocks: [block.id, BUILTIN_BLOCK_IDS.orchestrator] });
    const [offer] = await user(() => service.personaCopies('/p', 'panda'));
    expect(offer.personas).toEqual([{ name: 'Orchestrator', copies: 3, keep: 'none' }]);
    expect(offer.removed).toBe(3);
    // Another agent uses the block without the built-in: one copy stays.
    agent('bison', { blocks: [block.id] });
    expect((await user(() => service.personaCopies('/p', 'panda')))[0].personas[0].keep).toBe('one');
  });

  it('keeps one when a template lists the block, or a project can\'t be read', async () => {
    const block = await notesBlock();
    agent('panda', { blocks: [block.id, BUILTIN_BLOCK_IDS.orchestrator] });
    await user(() => service.saveTemplate({ name: 'Notes template', description: '', setup: { blocks: [block.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: {} }));
    expect((await user(() => service.personaCopies('/p', 'panda')))[0].personas[0].keep).toBe('one');

    // Production reads say "unreadable" instead of throwing: any unreadable project or agent list keeps one.
    const withReads = (checked: Partial<Pick<import('./service').ManagedAgentsDeps, 'listProjectsChecked' | 'listAgentsChecked'>>) => createManagedAgentsService({
      catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }),
      state: createManagedStateStore(path.join(root, 'managed')),
      listProjects: async () => [{ path: '/p', name: 'Project' }],
      listAgents: async () => [...agents.values()],
      getAgent: async (_p, id) => agents.get(id) ?? null,
      setManagedSetup: async () => {},
      isRunning: () => false,
      ...checked,
    });
    const lone = await user(() => service.createPart({ name: 'lone notes', content: { kind: 'block', content: bloated } }));
    agent('lone', { blocks: [lone.id, BUILTIN_BLOCK_IDS.orchestrator] });
    const keepOf = async (svc: ManagedAgentsService) => (await user(() => svc.personaCopies('/p', 'lone')))[0].personas[0].keep;
    const readable = { listProjectsChecked: async () => ({ projects: [{ path: '/p', name: 'Project' }, { path: '/q', name: 'Other' }], readable: true }) };
    expect(await keepOf(withReads({ ...readable, listAgentsChecked: async (p) => ({ agents: p === '/q' ? [] : [...agents.values()], readable: true }) }))).toBe('none');
    expect(await keepOf(withReads({ ...readable, listAgentsChecked: async (p) => ({ agents: p === '/q' ? [] : [...agents.values()], readable: p !== '/q' }) }))).toBe('one');
    expect(await keepOf(withReads({ listProjectsChecked: async () => ({ projects: [{ path: '/p', name: 'Project' }], readable: false }), listAgentsChecked: async () => ({ agents: [...agents.values()], readable: true }) }))).toBe('one');
    expect(await keepOf(withReads({}))).toBe('one');
  });

  it('never offers a block that only repeats a heading, and never a built-in', async () => {
    const bison = await user(() => service.createPart({ name: 'humble-bison notes', content: { kind: 'block', content: '## Project: expense-tracker\n\nA.\n\n## Project: expense-tracker\n\nB.\n' } }));
    agent('bison', { blocks: [bison.id, BUILTIN_BLOCK_IDS.orchestrator] });
    expect(await user(() => service.personaCopies('/p', 'bison'))).toEqual([]);
    await expectCode(user(() => service.removePersonaCopies({ projectPath: '/p', agentId: 'bison', id: bison.id, expectedRevision: bison.revision, expectedRemoved: 1 })), 'invalid');
    await expectCode(user(() => service.removePersonaCopies({ projectPath: '/p', agentId: 'bison', id: 'not-in-setup', expectedRevision: 1, expectedRemoved: 1 })), 'not_found');
  });
});

describe('main-owned part write preconditions', () => {
  const metadataRefusal = () => ({ prepare: async () => undefined, check: () => { throw new Error('metadata authority retired'); } });
  it('keeps a committed new part and reports its existing partial receipt when metadata authority retires', async () => {
    const committed = vi.fn();
    const outcome = await user(() => service.createPart({ name: 'Guarded new part', description: 'Not saved', content: { kind: 'block', content: 'Custom body' } }, undefined,
      { catalog: { check: () => {}, committed }, metadata: metadataRefusal() })).catch(error => error);
    expect(outcome.receipt).toMatchObject({ metadata: 'not_saved', unfinishedStage: 'metadata', revision: 1 });
    expect(committed).toHaveBeenCalledTimes(1); expect(committed.mock.calls[0][0].id).toBe(outcome.receipt.partId);
    expect(await user(() => service.getPart(outcome.receipt.partId))).toMatchObject({ name: 'Guarded new part', description: '', content: { content: 'Custom body' } });
  });
  it('refuses metadata-only updates without changing the saved description or catalogue head', async () => {
    const original = await user(() => service.createPart({ name: 'Metadata guarded', description: 'Original description', content: { kind: 'block', content: 'Body' } }));
    await expect(user(() => service.updatePart({ id: original.id, expectedRevision: original.revision, description: 'Refused description' }, { metadata: metadataRefusal() }))).rejects.toThrow('metadata authority retired');
    expect(await user(() => service.getPart(original.id))).toMatchObject({ revision: original.revision, description: 'Original description' });
  });
  it('observes accepted content separately when the later metadata stage refuses, without rollback or replay', async () => {
    const original = await user(() => service.createPart({ name: 'Partial guarded', description: 'Original description', content: { kind: 'block', content: 'Old body' } }));
    const committed = vi.fn();
    await expect(user(() => service.updatePart({ id: original.id, expectedRevision: original.revision, description: 'Not saved', content: { kind: 'block', content: 'Accepted body' } },
      { catalog: { check: () => {}, committed }, metadata: metadataRefusal() }))).rejects.toThrow('metadata authority retired');
    expect(committed).toHaveBeenCalledTimes(1); expect(committed.mock.calls[0][0]).toMatchObject({ id: original.id, headRevision: original.revision + 1 });
    expect(await user(() => service.getPart(original.id))).toMatchObject({ revision: original.revision + 1, description: 'Original description', content: { content: 'Accepted body' } });
  });
  it('refuses a fork before native catalogue writes when its original authority retires', async () => {
    const before = await user(() => service.listParts('block'));
    await expect(user(() => service.forkPart({ id: BUILTIN_BLOCK_IDS.identity }, { catalog: { check: () => { throw new Error('catalog authority retired'); } } }))).rejects.toThrow('catalog authority retired');
    expect(await user(() => service.listParts('block'))).toEqual(before);
  });
  it('passes the native setup precondition through fork and back-to-shared without changing other agent settings', async () => {
    const selected = agent('guarded-agent', { blocks: [BUILTIN_BLOCK_IDS.identity] });
    selected.freeAgentMode = false; selected.access = 'ask'; selected.sandbox = 'workspace-write'; selected.approvalPolicy = 'on-request';
    const setter = vi.fn(async (_p: string, id: string, next: ManagedAgentSetup | null, precondition?: import('../agent-config').ManagedSetupCommitPrecondition) => {
      await precondition?.prepare(); precondition?.check(agents.get(id)!); agents.get(id)!.managed = next ?? undefined;
    });
    const guarded = createManagedAgentsService({ catalog: createAssetCatalogStore({ dir: path.join(root, 'catalog') }), state: createManagedStateStore(path.join(root, 'managed')),
      listProjects: async () => [{ path: '/p', name: 'Project' }], listAgents: async () => [...agents.values()], getAgent: async (_p, id) => agents.get(id) ?? null, setManagedSetup: setter, isRunning: () => false });
    const setupGuard = { prepare: vi.fn(async () => {}), check: vi.fn() };
    const copy = await user(() => guarded.forkPart({ id: BUILTIN_BLOCK_IDS.identity, agent: { projectPath: '/p', agentId: selected.id } }, { setup: setupGuard }));
    expect(setter.mock.calls[0][3]).toBe(setupGuard); expect(setupGuard.check).toHaveBeenCalledTimes(1);
    expect(selected.managed?.blocks).toEqual([copy.id]);
    await user(() => guarded.backToShared({ projectPath: '/p', agentId: selected.id, id: copy.id }, { setup: setupGuard }));
    expect(setter.mock.calls[1][3]).toBe(setupGuard); expect(setupGuard.check).toHaveBeenCalledTimes(2);
    expect(selected.managed?.blocks).toEqual([BUILTIN_BLOCK_IDS.identity]); expect(selected).toMatchObject({ freeAgentMode: false, access: 'ask', sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  });
});

describe('main-owned template write preconditions', () => {
  it('refuses a stale template edit before changing its primary metadata', async () => {
    const original = await user(() => service.saveTemplate({ name: 'Guarded template', description: 'Kept description', setup: { blocks: [], skills: [], mcps: [] }, settings: { access: 'ask', sandbox: 'workspace-write', approvalPolicy: 'on-request' } }));
    await expect(user(() => service.saveTemplate({ ...original, description: 'Refused description' }, undefined,
      { prepare: async () => {}, check: () => { throw new Error('template authority retired'); } }))).rejects.toThrow('template authority retired');
    expect(await user(() => service.getTemplate(original.id))).toEqual(original);
  });
  it('rechecks after asynchronous template prepare and leaves the original settings/source intact', async () => {
    const original = await user(() => service.saveTemplate({ name: 'Template async guard', description: 'Original', setup: { blocks: [], skills: [], mcps: [] }, settings: { access: 'ask' } }));
    let current = true;
    await expect(user(() => service.saveTemplate({ ...original, description: 'Not accepted' }, undefined,
      { prepare: async () => { await Promise.resolve(); current = false; }, check: () => { if (!current) throw new Error('retired during template prepare'); } }))).rejects.toThrow('retired during template prepare');
    expect(await user(() => service.getTemplate(original.id))).toEqual(original);
  });
});


describe('template Context retention and scoped pushes (#4273)', () => {
  const empty = { blocks: [], skills: [], mcps: [] };
  it('retains and copies a saved desired choice and diffs an explicit reset', async () => {
    const a = agent('context-owner', {}); Object.assign(a, { orchestrator: 'copilot-cli', model: 'exact', contextWindow: 'long_context' });
    const t = await user(() => service.saveTemplate({ name: 'Context template', description: '', setup: empty, settings: settingsOf(a) }));
    expect(t.settings.contextWindow).toBe('long_context');
    expect((await service.setupFromTemplate(t.id)).settings.contextWindow).toBe('long_context');
    const changes = diffTemplates(t, { setup: empty, settings: { orchestrator: 'copilot-cli', model: 'exact' } }, id => id);
    expect(changes).toContainEqual(expect.objectContaining({ key: 'contextWindow' }));
    expect(pushSettings(a, t.settings, { orchestrator: 'copilot-cli', model: 'exact' }, changes).contextWindow).toBeNull();
  });
  it('sends an edited choice only to consumers running its CLI/model', () => {
    const before = { orchestrator: 'copilot-cli' as const, model: 'exact' };
    const next = { ...before, contextWindow: 'long_context' };
    const changes = diffTemplates({ setup: empty, settings: before }, { setup: empty, settings: next }, id => id);
    const same = agent('same-context', {}); Object.assign(same, before);
    const other = agent('other-context', {}); Object.assign(other, { ...before, model: 'other', contextWindow: 'default' });
    expect(pushSettings(same, before, next, changes)).toEqual({ contextWindow: 'long_context' });
    expect(pushSettings(other, before, next, changes)).toEqual({});
  });
  it('sends an unchanged template Context along with a newly pushed model', async () => {
    const settings = { orchestrator: 'copilot-cli' as const, model: 'old', contextWindow: 'long_context' };
    const t = await user(() => service.saveTemplate({ name: 'Model context', description: '', setup: empty, settings }));
    const a = agent('new-model', {}); Object.assign(a, settings);
    const next = { setup: empty, settings: { ...settings, model: 'new' } };
    const preview = await service.previewTemplatePush(t.id, next);
    expect(preview.changes).toContainEqual(expect.objectContaining({ key: 'contextWindow', followsModel: true }));
    expect(pushSettings(a, settings, next.settings, preview.changes)).toMatchObject({ model: 'new', contextWindow: 'long_context' });
  });
  it('refuses malformed Context rather than silently accepting it', () => {
    expect(() => checkTemplateSettings({ contextWindow: 1000000 })).toThrow('Context choice');
  });
});

describe('managed plugin scope and inert admission (#6004)', () => {
  async function plugin(scope: import('../../../shared/asset-catalog-types').ManagedPluginScope) {
    const hash = 'a'.repeat(64), catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    return user(() => catalog.createAsset({ kind: 'plugin', name: 'Review plugin', payload: { schemaVersion: 1, scope, description: 'Review', inventoryFiles: [], constituents: [], bundleSha256: hash,
      provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'selected-source', manifestSha256: hash, sourceSnapshotSha256: hash } } }));
  }
  const selection = (id: string) => [{ id, enabled: false, excludedConstituents: [] }];
  it('allows project selections only in that registered project and its templates', async () => {
    const entry = await plugin({ kind: 'project', projectId: 'p1' });
    const setup = { blocks: [], skills: [], mcps: [], plugins: selection(entry.id) };
    expect((await service.checkSetup(setup, { projectId: 'p1' })).plugins).toEqual(setup.plugins);
    await expect(service.checkSetup(setup, { projectId: 'p2' })).rejects.toMatchObject({ code: 'not_permitted' });
    await expect(service.checkSetup(setup)).rejects.toMatchObject({ code: 'not_permitted' });
    await expect(user(() => service.saveTemplate({ name: 'App template', description: '', setup, settings: {} }))).rejects.toMatchObject({ code: 'not_permitted' });
    const t = await user(() => service.saveTemplate({ name: 'Project template', description: '', setup, settings: {} }, { source: { kind: 'project', projectId: 'p1', key: 'review' }, projectHash: 'source-hash' }));
    expect(t.setup.plugins).toEqual(setup.plugins);
  });
  it('allows app plugins across projects, unlocks enabled clean plugins through projection, and refuses unexcluded inert constituents', async () => {
    const entry = await plugin({ kind: 'app' });
    const setup = { blocks: [], skills: [], mcps: [], plugins: selection(entry.id) };
    expect((await service.checkSetup(setup, { projectId: 'p2' })).plugins).toEqual(setup.plugins);
    // Clean plugin with no unexcluded inert items can be enabled in Phase 1B-1.
    const enabled = await service.checkSetup({ ...setup, plugins: [{ ...setup.plugins[0], enabled: true }] }, { projectId: 'p2' });
    expect(enabled.plugins).toEqual([{ ...setup.plugins[0], enabled: true }]);
    // A plugin with an inert hook is refused when enabled unless the hook is explicitly excluded.
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const hook = await user(() => catalog.createAsset({ kind: 'hook', name: 'guard-hook', payload: { event: 'tool.before', sourceEvent: 'PreToolUse', sourceContract: 'claude-code', command: 'sh check.sh', files: [{ path: 'check.sh', content: '#!/bin/sh\nexit 0\n' }] } }));
    const hash = 'b'.repeat(64);
    const hookedPlugin = await user(() => catalog.createAsset({
      kind: 'plugin',
      name: 'Hooked plugin',
      payload: {
        schemaVersion: 1,
        scope: { kind: 'app' },
        description: 'Has inert hook',
        inventoryFiles: [],
        constituents: [{ key: 'hook:0', kind: 'hook', assetId: hook.id, revision: 1, sha256: hook.revisions[0].contentHash }],
        bundleSha256: hash,
        provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'selected-source', manifestSha256: hash, sourceSnapshotSha256: hash },
      },
    }));
    await expect(service.checkSetup({ blocks: [], skills: [], mcps: [], plugins: [{ id: hookedPlugin.id, enabled: true, excludedConstituents: [] }] })).rejects.toMatchObject({ code: 'not_permitted' });
    expect((await service.checkSetup({ blocks: [], skills: [], mcps: [], plugins: [{ id: hookedPlugin.id, enabled: true, excludedConstituents: ['hook:0'] }] })).plugins).toEqual([{ id: hookedPlugin.id, enabled: true, excludedConstituents: ['hook:0'] }]);
    const t = await user(() => service.saveTemplate({ name: 'App plugin template', description: '', setup, settings: {} }));
    await expect(user(() => service.saveTemplate({ ...t, setup: { blocks: [], skills: [], mcps: [] } }))).rejects.toThrow('preserve');
  });

  it('refuses pushTemplate when the proposed Antigravity template exceeds 24,000 UTF-8 bytes even with zero targets (#6004 P2 #9)', async () => {
    const small = await user(() => service.createPart({ name: 'Small', content: { kind: 'block', content: 'ok' } }));
    const huge = await user(() => service.createPart({ name: 'Huge', content: { kind: 'block', content: `${'é'.repeat(12_000)}x` } }));
    const tpl = await user(() => service.saveTemplate({
      name: 'Agy Push Budget',
      description: '',
      setup: { blocks: [small.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
      settings: { orchestrator: 'antigravity-cli' },
    }));
    await expect(user(() => service.pushTemplate(tpl.id, {
      setup: { blocks: [huge.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] },
      settings: { orchestrator: 'antigravity-cli' },
    }, []))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining('24,001 bytes') });
    // Saved template stayed unchanged at small.id.
    expect((await service.getTemplate(tpl.id)).setup.blocks).toEqual([small.id]);
  });
  it('migrates legacy selections to empty and refuses unknown future schemas', async () => {
    agent('legacy', { blocks: [BUILTIN_BLOCK_IDS.identity] });
    expect(await service.getSetup('/p', 'legacy')).toMatchObject({ version: 1, plugins: [], blocks: [BUILTIN_BLOCK_IDS.identity] });
    agents.get('legacy')!.managed!.version = 99 as never;
    await expect(service.getSetup('/p', 'legacy')).rejects.toMatchObject({ code: 'invalid' });
    const dir = path.join(root, 'future-state'); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 99, parts: {}, templates: {} }));
    await expect(createManagedStateStore(dir).read()).rejects.toThrow('version');
  });
});

describe('plugin-safe legacy setup/template edits (#6004)', () => {
  it('migrates template selections without altering aliases, settings or helper bookkeeping', async () => {
    const dir = path.join(root, 'legacy-state'); fs.mkdirSync(dir);
    const template = { id: 'legacy', name: 'Legacy', description: '', builtin: false,
      setup: { blocks: ['identity'], skills: [], mcps: [], helperChanges: { added: ['identity'], removed: [] } }, settings: { idleSleep: 10 } };
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 1, parts: { identity: { description: 'Original' } }, templates: { legacy: template }, defaultHelperTemplateId: 'legacy' }));
    const stored = await createManagedStateStore(dir).read();
    expect(stored.templates.legacy).toEqual({ ...template, setup: { ...template.setup, plugins: [] } });
    expect(stored.parts).toEqual({ identity: { description: 'Original' } });
    expect(stored.defaultHelperTemplateId).toBe('legacy');
  });
});

describe('future template setup schema refusal (#6004)', () => {
  const futureSetup = { version: 99, blocks: [], skills: [], mcps: [] };
  it('refuses stored future setup versions without normalizing or rewriting their selections', async () => {
    const dir = path.join(root, 'future-template-state'); fs.mkdirSync(dir);
    const raw = JSON.stringify({ version: 2, parts: {}, templates: { future: { id: 'future', name: 'Future', setup: { ...futureSetup, plugins: [{ id: 'future-plugin', enabled: false, excludedConstituents: [] }] }, settings: {} } } });
    fs.writeFileSync(path.join(dir, 'state.json'), raw);
    await expect(createManagedStateStore(dir).read()).rejects.toThrow('setup version is unsupported');
    expect(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).toBe(raw);
  });
  it('refuses explicit future setup versions at save and template expansion boundaries', async () => {
    const input = { name: 'Future', description: '', setup: futureSetup, settings: {} };
    await expect(user(() => service.saveTemplate(input))).rejects.toMatchObject({ code: 'invalid' });
    vi.spyOn(service, 'getTemplate').mockResolvedValueOnce({ id: 'future', builtin: false, ...input });
    await expect(service.setupFromTemplate('future')).rejects.toMatchObject({ code: 'invalid' });
  });
  it.each([undefined, 1, 2])('keeps admitted explicit template setup versions compatible: %s', async version => {
    const setup = { ...futureSetup, version };
    const template = await user(() => service.saveTemplate({ name: 'Supported version', description: '', setup, settings: {} }));
    expect((await service.setupFromTemplate(template.id)).setup.plugins).toEqual([]);
  });
});
