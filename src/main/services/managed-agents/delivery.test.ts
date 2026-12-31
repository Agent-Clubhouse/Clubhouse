import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { skipFsyncInThisFile } from '../../../../test/skip-fsync';
import type { TestContext } from 'vitest';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ChatRuntimeSettings } from '../../../shared/chat';
import { resolveChatDriver } from '../agent-runtime/chat-drivers';
import { RUNTIME_PREFERENCE_CASES } from '../dispatcher/__fixtures__/runtime-preference-cases';
import { CLUBHOUSE_MCP_PART_ID, PREPARE_HANDOFF_SKILL_ID, isListed } from '../../../shared/managed-agents-types';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => os.tmpdir() } }));
/** Clubhouse's data folder, inside each test's own folder so delivery receipts never land in a shared one. */
const clubhouseBase = vi.hoisted(() => ({ dir: '' }));
vi.mock('../base-dir', () => ({ getBaseDirPath: () => clubhouseBase.dir }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
/** Chat on/off and the per-CLI settings, when a test sets them; else the real ones. */
const chatPrefs = vi.hoisted(() => ({ enabled: undefined as boolean | undefined, providerRuntime: undefined as ChatRuntimeSettings | undefined }));
vi.mock('../chat-runtime-settings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../chat-runtime-settings')>();
  return { ...actual, isChatEnabled: () => chatPrefs.enabled ?? actual.isChatEnabled(), getSettings: () => chatPrefs.providerRuntime ?? actual.getSettings() };
});

type DeliveryPhase = 'beforeEach' | 'seed.copy' | 'builtins.ensure' | 'body'
  | 'git.init' | 'git.add' | 'git.async' | 'delivery' | 'resolve' | 'grant.cleanup';
type PhaseTransition = {
  seq: number; event: 'begin' | 'end'; phase: DeliveryPhase; offsetMs: number; threw?: boolean;
};
type ActivePhase = { beginSeq: number; phase: DeliveryPhase; startMs: number };
type PhaseSnapshot = {
  event: 'abort' | 'final'; offsetMs: number; aborted: boolean;
  active: Array<ActivePhase & { elapsedMs: number }>;
};
type PhaseRecorder = {
  owner: TestContext['task'] | undefined;
  begin(phase: DeliveryPhase): number | undefined;
  end(key: number | undefined, threw: boolean): void;
  watch(child: ChildProcess, key: number | undefined): void;
  finish(): void;
};
const deliveryPhases = vi.hoisted<{ active: PhaseRecorder | undefined }>(() => ({ active: undefined }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    execFile: new Proxy(actual.execFile, {
      apply(target, thisArg, args) {
        const recorder = deliveryPhases.active;
        const key = args[0] === 'git' ? recorder?.begin('git.async') : undefined;
        let child: ChildProcess | undefined;
        try {
          child = Reflect.apply(target, thisArg, args);
          return child;
        } finally {
          if (child) recorder?.watch(child, key);
          else recorder?.end(key, true);
        }
      },
    }),
  };
});

import { createAssetCatalogStore } from '../asset-catalog/store';
import { withSettingsSurface, _resetSettingsAuditForTesting } from '../settings-audit';
import { createManagedStateStore } from './state-store';
import { createManagedAgentsService, type ManagedAgentsService } from './service';
import { BUILTIN_BLOCK_IDS, BUILTIN_SKILL_IDS, builtinParts, builtinTemplates } from './builtins';
import { BUILTIN_SKILL_TEXT } from './builtin-text/index';
import { CODEX_HELPER_TOOLS_NOTE } from './codex-helper-note';
import { appLog } from '../log-service';
import {
  builtinSkillStatus,
  resolveManagedSetup,
  managedSettingsRows,
  deliverManagedSetup,
  EXCLUDES_MANIFEST,
  isSameFolder,
  parentInstructionFiles,
  previewManagedSetup,
  setGrantedSkills,
  rootFileExcludes,
  quickManagedLaunch,
  _setSkillsDeliveryRaceHooksForTesting,
  quickRunSetup,
  removeManagedClaudeExcludes,
  SKILLS_MANIFEST,
} from './delivery';
import { uncommittedPorcelain } from '../clubhouse-owned-files';
import { isManagedStartRefused } from './start-refused';
import type { OrchestratorProvider } from '../../orchestrators/types';

const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);

const PHASE_CASE = 'does not claim installation of a grant-gated skill left to the project (#3517)';
const PHASE_PREFIX = 'CLUBHOUSE_MANAGED_PHASE_V1 ';

function phaseAttempt(action: () => void): boolean {
  try { action(); return true; }
  // telemetry-exempt: bounded unavailable output reports diagnostic loss without masking the primary outcome.
  catch { return false; }
}

function createPhaseRecorder(context: TestContext): PhaseRecorder {
  let origin: number | undefined;
  let accepting = true;
  let frozen = false;
  let failures = 0;
  let sequence = 0;
  let dropped = 0;
  let signal: TestContext['signal'] | undefined;
  const transitions: PhaseTransition[] = [];
  const active = new Map<number, ActivePhase>();
  const children: Array<{ child: ChildProcess; close: () => void }> = [];
  let aborted: PhaseSnapshot | null = null;
  const observe = (action: () => void) => {
    if (!frozen && !phaseAttempt(action)) failures = Math.min(32, failures + 1);
  };
  const clock = () => {
    const value = performance.now();
    if (origin === undefined || !Number.isFinite(value)) throw new Error('Diagnostic clock unavailable');
    const offset = value - origin;
    if (!Number.isFinite(offset) || offset < 0) throw new Error('Diagnostic clock unavailable');
    return offset;
  };
  const raw = (value: unknown) => { process.stderr.write(PHASE_PREFIX + JSON.stringify(value) + '\n'); };
  const transition = (event: PhaseTransition) => {
    if (transitions.length === 32) { dropped++; return; }
    transitions.push(event);
    raw({ version: 1, ...event });
  };
  const snapshot = (event: PhaseSnapshot['event']): PhaseSnapshot => {
    const offsetMs = clock();
    if (!signal) throw new Error('Diagnostic signal unavailable');
    return {
      event, offsetMs, aborted: signal.aborted,
      active: [...active.values()].map((entry) => ({ ...entry, elapsedMs: offsetMs - entry.startMs })),
    };
  };
  const onAbort = () => {
    if (accepting) observe(() => { aborted = snapshot('abort'); raw({ version: 1, ...aborted }); });
  };
  observe(() => {
    const value = performance.now();
    if (!Number.isFinite(value)) throw new Error('Diagnostic clock unavailable');
    origin = value;
    signal = context.signal;
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const recorder: PhaseRecorder = {
    owner: context.task,
    begin(phase) {
      let key: number | undefined;
      if (accepting) observe(() => {
        if (active.size === 32) { dropped++; return; }
        const offsetMs = clock();
        key = ++sequence;
        active.set(key, { beginSeq: key, phase, startMs: offsetMs });
        transition({ seq: key, event: 'begin', phase, offsetMs });
      });
      return key;
    },
    end(key, threw) {
      if (accepting && key !== undefined) observe(() => {
        const entry = active.get(key);
        if (!entry) return;
        active.delete(key);
        transition({ seq: ++sequence, event: 'end', phase: entry.phase, offsetMs: clock(), threw });
      });
    },
    watch(child, key) {
      if (accepting && key !== undefined) observe(() => {
        if (children.length === 32) { dropped++; return; }
        const close = () => {
          if (accepting) observe(() => {
            const index = children.findIndex((entry) => entry.close === close);
            if (index >= 0) children.splice(index, 1);
            recorder.end(key, false);
          });
        };
        children.push({ child, close });
        child.once('close', close);
      });
    },
    finish() {
      if (!accepting) return;
      accepting = false;
      observe(() => { signal?.removeEventListener('abort', onAbort); });
      for (const { child, close } of children) observe(() => { child.removeListener('close', close); });
      children.length = 0;
      let prepared: string | undefined;
      observe(() => {
        prepared = JSON.stringify({
          version: 1, platform: process.platform, node: process.version, transitions, abort: aborted,
          final: snapshot('final'), overflow: dropped > 0, droppedTransitions: dropped,
          observerFailures: failures, observerUnavailable: failures > 0,
        });
      });
      active.clear();
      transitions.length = 0;
      aborted = null;
      signal = undefined;
      recorder.owner = undefined;
      frozen = true;
      const unavailable = PHASE_PREFIX + '{"version":1,"observerUnavailable":true}';
      const line = prepared === undefined ? unavailable : PHASE_PREFIX + prepared;
      const written = phaseAttempt(() => { process.stderr.write(line + '\n'); });
      const emitted = phaseAttempt(() => { console.error(written ? line : unavailable); });
      if (!emitted) phaseAttempt(() => { process.stderr.write(unavailable + '\n'); });
    },
  };
  return recorder;
}

let root: string;
let project: string;
let service: ManagedAgentsService;
let catalog: ReturnType<typeof createAssetCatalogStore>;
let agent: DurableAgentConfig;

function provider(conv: Partial<OrchestratorProvider['conventions']> = {}, id = 'claude-code'): OrchestratorProvider {
  const conventions = { configDir: '.claude', skillsDir: 'skills', mcpConfigFile: '.mcp.json', legacyInstructionsFile: 'CLAUDE.md', settingsFormat: 'json', ...conv };
  return {
    id,
    displayName: id === 'claude-code' ? 'Claude Code' : 'GitHub Copilot CLI',
    conventions,
    writeInstructions: async (wt: string, content: string) => { fs.writeFileSync(path.join(wt, conventions.legacyInstructionsFile as string), content); },
  } as unknown as OrchestratorProvider;
}

function serviceAt(dir: string): ManagedAgentsService {
  catalog = createAssetCatalogStore({ dir: path.join(dir, 'catalog') });
  return createManagedAgentsService({
    catalog,
    state: createManagedStateStore(path.join(dir, 'managed')),
    listProjects: async () => [],
    listAgents: async () => [],
    getAgent: async () => agent,
    setManagedSetup: async () => {},
    isRunning: () => false,
  });
}

// These tests are about what is written, not durability: skip the per-write fsync, which is several ms each on hosted Windows.
skipFsyncInThisFile();
// Installing every built-in writes each part to disk, which took over 10s once
// on a loaded Windows runner. Install them once per file and copy the result in
// for each test; ensureBuiltins then finds them current and writes nothing.
let seed: string;
beforeAll(async () => {
  seed = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-delivery-seed-'));
  clubhouseBase.dir = path.join(seed, 'clubhouse-base');
  _resetSettingsAuditForTesting(false);
  await serviceAt(seed).ensureBuiltins();
});
afterAll(() => { removeTestTempDirSync(seed); });

beforeEach(async (context) => {
  deliveryPhases.active = context.task.name === PHASE_CASE ? createPhaseRecorder(context) : undefined;
  const phases = deliveryPhases.active;
  const setup = phases?.begin('beforeEach');
  let complete = false;
  try {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-delivery-'));
    project = path.join(root, 'project');
    clubhouseBase.dir = path.join(root, 'clubhouse-base');
    const wt = path.join(project, '.clubhouse', 'agents', 'cool-gazelle');
    fs.mkdirSync(wt, { recursive: true });
    _resetSettingsAuditForTesting(false);
    const copy = phases?.begin('seed.copy');
    let copied = false;
    try {
      for (const name of fs.readdirSync(seed)) fs.cpSync(path.join(seed, name), path.join(root, name), { recursive: true });
      copied = true;
    } finally { phases?.end(copy, !copied); }
    service = serviceAt(root);
    const builtins = phases?.begin('builtins.ensure');
    let ensured = false;
    try { await service.ensureBuiltins(); ensured = true; }
    finally { phases?.end(builtins, !ensured); }
    agent = { id: 'a1', name: 'cool-gazelle', color: 'indigo', createdAt: '2026-11-07T00:00:00.000Z', worktreePath: wt, branch: 'cool-gazelle/standby' };
    complete = true;
  } finally { phases?.end(setup, !complete); }
});
afterEach((context) => {
  const recorder = deliveryPhases.active;
  if (recorder?.owner === context.task) {
    deliveryPhases.active = undefined;
    recorder.finish();
  }
});

describe('deliverManagedSetup', () => {
  it.each(['legacyInstructionsFile', 'configDir'] as const)('resolves known-empty plugin evidence when a minimal provider omits %s', async field => {
    const minimal = provider({}, 'copilot-cli');
    const conventions: Partial<OrchestratorProvider['conventions']> = minimal.conventions;
    delete conventions[field];
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    const resolved = await resolveManagedSetup(service, agent.managed, agent, { projectPath: project, provider: minimal });
    expect(resolved.pluginProjection).toMatchObject({ target: { provider: minimal.id }, plugins: [], blocked: false });
    expect(resolved.pluginProjection?.antigravityBudget?.fits).toBe(true);
    agent.managed = { ...agent.managed, version: 2, plugins: [{ id: 'missing-plugin', enabled: true, excludedConstituents: [] }] };
    await expect(resolveManagedSetup(service, agent.managed, agent, { projectPath: project, provider: minimal })).rejects.toMatchObject({
      code: 'plugin_projection_blocked', message: 'Managed plugin delivery requires complete provider projection conventions.',
    });
  });

  it('writes exactly the blocks in order with wildcards filled, and nothing else', async () => {
    const rules = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'Work on @@StandbyBranch.' } }));
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity, rules.id], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const text = fs.readFileSync(path.join(agent.worktreePath!, 'CLAUDE.md'), 'utf-8');
    expect(text.startsWith('You are cool-gazelle, an agent working in Clubhouse.')).toBe(true);
    expect(text.endsWith('\n\nWork on cool-gazelle/standby.')).toBe(true);
    expect(text).not.toContain('@@');
  });

  it('every built-in template that is offered composes with no @@If and only wildcards delivery fills (#2902)', async () => {
    const text = new Map(builtinParts().map((p) => [p.id, 'content' in p.payload ? p.payload.content : '']));
    const offered = builtinTemplates().filter(isListed);
    expect(offered.length).toBeGreaterThan(0);
    for (const t of offered) {
      const raw = t.setup.blocks.map((id) => text.get(id)!).join('\n\n');
      expect(raw, t.id).not.toMatch(/@@(If|EndIf)\b/);
      const { setup } = await user(() => service.setupFromTemplate(t.id));
      expect(setup.blocks, t.id).toEqual(t.setup.blocks);
      agent.managed = setup;
      await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
      const delivered = fs.readFileSync(path.join(agent.worktreePath!, 'CLAUDE.md'), 'utf-8');
      expect(delivered.startsWith('You are cool-gazelle, an agent working in Clubhouse.'), t.id).toBe(true);
      // Every wildcard was one delivery fills: none is left as written.
      expect(delivered, t.id).not.toMatch(/@@\w/);
    }
  });

  it('writes the built-in build, test, lint and validate skill folders for a Developer agent (#2902)', async () => {
    const { setup } = await user(() => service.setupFromTemplate('builtin-template-developer-no-merge'));
    expect(setup.skills).toEqual([BUILTIN_SKILL_IDS.build, BUILTIN_SKILL_IDS.test, BUILTIN_SKILL_IDS.lint, BUILTIN_SKILL_IDS.validate]);
    agent.managed = setup;
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const skills = path.join(agent.worktreePath!, '.claude', 'skills');
    expect(fs.readdirSync(skills).filter((f) => !f.startsWith('.')).sort()).toEqual(['build', 'lint', 'test', 'validate']);
    for (const name of ['build', 'lint', 'test', 'validate']) {
      expect(fs.readFileSync(path.join(skills, name, 'SKILL.md'), 'utf-8'), name).toBe(BUILTIN_SKILL_TEXT[`skills/${name}/SKILL.md`]);
    }
    expect(JSON.parse(fs.readFileSync(path.join(skills, '.clubhouse-managed-skills.json'), 'utf-8'))).toEqual({ skills: ['build', 'test', 'lint', 'validate'] });
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.skills.map((sk) => sk.folder)).toEqual(['.claude/skills/build', '.claude/skills/test', '.claude/skills/lint', '.claude/skills/validate']);
  });

  it('leaves @@SourceControlProvider and the build, test and lint wildcards as written, in delivery and Preview (#2902)', async () => {
    const tokens = 'Host: @@SourceControlProvider\nBuild: @@BuildCommand\nTest: @@TestCommand\nLint: @@LintCommand\nName: @@AgentName at @@Path on @@StandbyBranch';
    const rules = await user(() => service.createPart({ name: 'Commands', content: { kind: 'block', content: tokens } }));
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    agent.buildCommand = 'make';
    agent.sourceControlProvider = 'azure-devops';
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const text = fs.readFileSync(path.join(agent.worktreePath!, 'CLAUDE.md'), 'utf-8');
    expect(text).toBe('Host: @@SourceControlProvider\nBuild: @@BuildCommand\nTest: @@TestCommand\nLint: @@LintCommand\nName: cool-gazelle at .clubhouse/agents/cool-gazelle/ on cool-gazelle/standby');
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.instructions).toBe(text);
    const template = await user(() => service.saveTemplate({ name: 'Commands', description: '', settings: {}, setup: { blocks: [rules.id], skills: [], mcps: [] } }));
    const launch = await user(() => quickManagedLaunch({ service, projectPath: project, cwd: project, agentId: 'q', agentName: 'q', templateId: template.id, branch: 'main' }));
    expect(launch.instructions.split('\n').slice(0, 4)).toEqual(['Host: @@SourceControlProvider', 'Build: @@BuildCommand', 'Test: @@TestCommand', 'Lint: @@LintCommand']);
  });

  it('delivers conditional wildcards as written: a variant is its own block (#2901)', async () => {
    const rules = await user(() => service.createPart({ name: 'Variant', content: { kind: 'block', content: '@@If(nope)\nOnly sometimes.\n@@EndIf' } }));
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const text = fs.readFileSync(path.join(agent.worktreePath!, 'CLAUDE.md'), 'utf-8');
    expect(text).toContain('@@If(nope)\nOnly sometimes.\n@@EndIf');
  });

  it('leaves @@Mission and @@Persona as written, and Preview shows the same bytes (D60)', async () => {
    const rules = await user(() => service.createPart({ name: 'Tokens', content: { kind: 'block', content: 'Mission: @@Mission\nPersona: @@Persona\nName: @@AgentName' } }));
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const text = fs.readFileSync(path.join(agent.worktreePath!, 'CLAUDE.md'), 'utf-8');
    expect(text).toBe('Mission: @@Mission\nPersona: @@Persona\nName: cool-gazelle');
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.instructions).toBe(text);
    expect(preview.blocks[0]).toMatchObject({ startLine: 1, endLine: 3 });
  });

  it('copies skills whole, including binary files, and removes a skill dropped from the setup', async () => {
    const a = await user(() => service.createPart({ name: 'Deploy', content: { kind: 'skill', skillName: 'deploy', files: [
      { path: 'SKILL.md', content: '# Deploy' },
      { path: 'scripts/run.sh', content: 'echo hi', executable: true },
      { path: 'assets/logo.bin', content: 'AAH+/w==', encoding: 'base64' },
    ] } }));
    const b = await user(() => service.createPart({ name: 'Notes', content: { kind: 'skill', skillName: 'notes', files: [{ path: 'SKILL.md', content: '# Notes' }] } }));
    agent.managed = { version: 1, blocks: [], skills: [a.id, b.id], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const skills = path.join(agent.worktreePath!, '.claude', 'skills');
    expect(fs.readFileSync(path.join(skills, 'deploy', 'assets', 'logo.bin'))).toEqual(Buffer.from('AAH+/w==', 'base64'));
    if (process.platform !== 'win32') expect(fs.statSync(path.join(skills, 'deploy', 'scripts', 'run.sh')).mode & 0o111).not.toBe(0);
    fs.mkdirSync(path.join(skills, 'mine'));
    agent.managed = { version: 1, blocks: [], skills: [a.id], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(fs.existsSync(path.join(skills, 'notes'))).toBe(false);
    // Without a place to move it, a folder Clubhouse didn't write is left alone.
    expect(fs.existsSync(path.join(skills, 'mine'))).toBe(true);
  });

  it('delivers prepare-handoff only while the agent holds handoff.offer, never from its setup (#3344)', async () => {
    let holds = false;
    const stop = setGrantedSkills((a) => (a.id === agent.id && holds ? [PREPARE_HANDOFF_SKILL_ID] : []));
    try {
      const skills = path.join(agent.worktreePath!, '.claude', 'skills');
      // Even listed in the setup by hand, it isn't delivered without the permission.
      agent.managed = { version: 1, blocks: [], skills: [PREPARE_HANDOFF_SKILL_ID], mcps: [] };
      await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
      expect(fs.existsSync(path.join(skills, 'prepare-handoff'))).toBe(false);
      expect((await previewManagedSetup({ service, projectPath: project, agent, provider: provider() })).skills).toEqual([]);
      holds = true;
      agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
      await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
      expect(fs.readFileSync(path.join(skills, 'prepare-handoff', 'SKILL.md'), 'utf8')).toMatch(/^---\nname: prepare-handoff\n/);
      expect((await previewManagedSetup({ service, projectPath: project, agent, provider: provider() })).skills.map((sk) => sk.id)).toEqual([PREPARE_HANDOFF_SKILL_ID]);
      // Revoked: the next start removes the folder Clubhouse wrote.
      holds = false;
      await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
      expect(fs.existsSync(path.join(skills, 'prepare-handoff'))).toBe(false);
    } finally { stop(); }
  });

  it('reports current grant-gated skills and requires actual delivery evidence (#3517)', async () => {
    let holds = false;
    const stop = setGrantedSkills(() => holds ? [PREPARE_HANDOFF_SKILL_ID] : []);
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    const current = () => resolveManagedSetup(service, agent.managed!, agent);
    const expected = { id: PREPARE_HANDOFF_SKILL_ID, name: 'Prepare handoff' };
    try {
      expect(builtinSkillStatus(await current())).toEqual([]);
      holds = true;
      expect(builtinSkillStatus(await current())).toEqual([expected]);
      const record = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
      expect(builtinSkillStatus(await current(), record!)).toEqual([{ ...expected, deliveredAt: record!.deliveredAt }]);
      // Older records and fingerprints alone cannot establish that the skill was written.
      expect(builtinSkillStatus(await current(), { ...record!, deliveredSkillIds: undefined })).toEqual([expected]);
      holds = false;
      expect(builtinSkillStatus(await current(), record!)).toEqual([]);
      holds = true;
      const mine = await user(() => service.createPart({ name: 'My handoff', content: { kind: 'skill', skillName: 'prepare-handoff', files: [{ path: 'SKILL.md', content: '# Mine' }] } }));
      agent.managed.skills = [mine.id];
      expect(builtinSkillStatus(await current(), record!)).toEqual([]);
    } finally { stop(); }
  });

  it('does not claim installation of a grant-gated skill left to the project (#3517)', async () => {
    const phases = deliveryPhases.active;
    const body = phases?.begin('body');
    let complete = false;
    const stop = setGrantedSkills(() => [PREPARE_HANDOFF_SKILL_ID]);
    try {
      const wt = agent.worktreePath!;
      git(wt, 'init', '-q');
      const folder = path.join(wt, '.claude', 'skills', 'prepare-handoff');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'SKILL.md'), '# Project handoff');
      git(wt, 'add', '.claude/skills/prepare-handoff/SKILL.md');
      agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
      const delivery = phases?.begin('delivery');
      let record: Awaited<ReturnType<typeof deliverManagedSetup>>;
      let delivered = false;
      try {
        record = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
        delivered = true;
      } finally { phases?.end(delivery, !delivered); }
      expect(record!.deliveredSkillIds).toEqual([]);
      const resolution = phases?.begin('resolve');
      let current: Awaited<ReturnType<typeof resolveManagedSetup>>;
      let resolved = false;
      try { current = await resolveManagedSetup(service, agent.managed, agent); resolved = true; }
      finally { phases?.end(resolution, !resolved); }
      expect(builtinSkillStatus(current, record!)).toEqual([
        { id: PREPARE_HANDOFF_SKILL_ID, name: 'Prepare handoff' },
      ]);
      expect(fs.readFileSync(path.join(folder, 'SKILL.md'), 'utf8')).toBe('# Project handoff');
      complete = true;
    } finally {
      const cleanup = phases?.begin('grant.cleanup');
      let stopped = false;
      try { stop(); stopped = true; }
      finally { phases?.end(cleanup, !stopped); phases?.end(body, !complete); }
    }
  });

  it('lets a chosen skill that installs to prepare-handoff/ win over the granted built-in, and says so (#3344, D75)', async () => {
    const stop = setGrantedSkills((a) => (a.id === agent.id ? [PREPARE_HANDOFF_SKILL_ID] : []));
    try {
      const mine = await user(() => service.createPart({ name: 'My handoff notes', content: { kind: 'skill', skillName: 'Prepare-Handoff', files: [{ path: 'SKILL.md', content: '# Mine' }] } }));
      agent.managed = { version: 1, blocks: [], skills: [mine.id], mcps: [] };
      await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
      const skills = path.join(agent.worktreePath!, '.claude', 'skills');
      const folder = fs.readdirSync(skills).find((f) => f.toLowerCase() === 'prepare-handoff')!;
      expect(fs.readFileSync(path.join(skills, folder, 'SKILL.md'), 'utf8')).toBe('# Mine');
      const preview = await previewManagedSetup({ service, projectPath: project, agent, provider: provider() });
      expect(preview.skills.map((sk) => sk.id)).toEqual([mine.id]);
      expect(preview.grantedSkipped).toEqual(['My handoff notes uses prepare-handoff/, so the built-in Prepare handoff skill isn\'t delivered. Rename one to get both.']);
      // Without the collision the built-in is back, and the note is gone.
      agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
      const clear = await previewManagedSetup({ service, projectPath: project, agent, provider: provider() });
      expect(clear.skills.map((sk) => sk.id)).toEqual([PREPARE_HANDOFF_SKILL_ID]);
      expect(clear.grantedSkipped).toBeUndefined();
    } finally { stop(); }
  });

  it('writes a supporting folder\'s files at their nested path, like .github/skills/sample-skill/assets/note.md (#3247)', async () => {
    const skill = await user(() => service.createPart({ name: 'Sample', content: { kind: 'skill', skillName: 'sample-skill', files: [
      { path: 'SKILL.md', content: 'See [the note](assets/note.md).' },
      { path: 'assets/note.md', content: '# Note' },
      { path: 'assets/deep/more.md', content: '# More' },
    ] } }));
    const copilot = provider({ configDir: '.github', skillsDir: 'skills', mcpConfigFile: '.github/mcp.json', legacyInstructionsFile: '.github/copilot-instructions.md' }, 'copilot-cli');
    fs.mkdirSync(path.join(agent.worktreePath!, '.github'));
    agent.managed = { version: 1, blocks: [], skills: [skill.id], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: copilot }));
    const folder = path.join(agent.worktreePath!, '.github', 'skills', 'sample-skill');
    expect(fs.readFileSync(path.join(folder, 'assets', 'note.md'), 'utf-8')).toBe('# Note');
    expect(fs.readFileSync(path.join(folder, 'assets', 'deep', 'more.md'), 'utf-8')).toBe('# More');
    expect(fs.existsSync(path.join(folder, 'note.md'))).toBe(false);
    expect(fs.readdirSync(folder).sort()).toEqual(['SKILL.md', 'assets']);
  });

  it('never removes the skills folder itself for a "." in its manifest (#3101)', async () => {
    const skill = await user(() => service.createPart({ name: 'Ship 3101', content: { kind: 'skill', skillName: 'ship3101', files: [{ path: 'SKILL.md', content: '# Ship' }] } }));
    const skills = path.join(agent.worktreePath!, '.claude', 'skills');
    fs.mkdirSync(path.join(skills, 'stale'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'stale', 'SKILL.md'), '# stale');
    fs.writeFileSync(path.join(skills, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['.', '', '..', 'a/b', 'stale'] }));
    agent.managed = { version: 1, blocks: [], skills: [skill.id], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(fs.readFileSync(path.join(skills, 'ship3101', 'SKILL.md'), 'utf-8')).toBe('# Ship');
    expect(fs.existsSync(path.join(skills, 'stale'))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(skills, '.clubhouse-managed-skills.json'), 'utf-8'))).toEqual({ skills: ['ship3101'] });
  });

  it('leaves an untouched plain managed folder removable across starts with no skills', async () => {
    const wt = agent.worktreePath!;
    delete agent.branch;
    const codex = provider({ configDir: '.codex', skillsRoot: '.agents/skills', settingsFormat: 'toml', mcpConfigFile: '.codex/config.toml', legacyInstructionsFile: 'AGENTS.md' }, 'codex-cli');
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    const { reviewPlainAgentFolder, plainFolderReviewMessage } = await import('../agent-folder-review');
    const manifest = path.join(wt, '.agents', 'skills', SKILLS_MANIFEST);
    for (let start = 0; start < 2; start++) {
      await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: codex }));
      expect(fs.existsSync(manifest)).toBe(false);
      const reviewed = await reviewPlainAgentFolder(wt);
      expect(reviewed.entries).toContainEqual(expect.objectContaining({ name: 'AGENTS.md', kind: 'generated' }));
      expect(plainFolderReviewMessage(reviewed)).toBeUndefined();
    }
    fs.appendFileSync(path.join(wt, 'AGENTS.md'), '\nmine');
    expect(plainFolderReviewMessage(await reviewPlainAgentFolder(wt))).toContain('AGENTS.md');
  });

  it('still tracks delivered skills and retains an existing manifest when the last skill is removed', async () => {
    delete agent.branch;
    const manifest = path.join(agent.worktreePath!, '.claude', 'skills', SKILLS_MANIFEST);
    const skill = await user(() => service.createPart({ name: 'Example', content: { kind: 'skill', skillName: 'example', files: [{ path: 'SKILL.md', content: '# Example' }] } }));
    agent.managed = { version: 1, blocks: [], skills: [skill.id], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(JSON.parse(fs.readFileSync(manifest, 'utf-8'))).toEqual({ skills: ['example'] });
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(JSON.parse(fs.readFileSync(manifest, 'utf-8'))).toEqual({ skills: [] });
  });

  it('writes Codex skills to .agents/skills and removes only the ones it delivered to .codex/skills before', async () => {
    const skill = await user(() => service.createPart({ name: 'Ship', content: { kind: 'skill', skillName: 'ship', files: [{ path: 'SKILL.md', content: '# Ship' }] } }));
    const wt = agent.worktreePath!;
    const old = path.join(wt, '.codex', 'skills');
    for (const name of ['ship', 'stale', 'mine']) {
      fs.mkdirSync(path.join(old, name), { recursive: true });
      fs.writeFileSync(path.join(old, name, 'SKILL.md'), `# ${name}`);
    }
    // What an earlier delivery to .codex/skills wrote; a bad entry is never followed.
    fs.writeFileSync(path.join(old, '.clubhouse-managed-skills.json'), JSON.stringify({ skills: ['ship', 'stale', '..', ''] }));
    const codex = provider({ configDir: '.codex', skillsRoot: '.agents/skills', previousSkillsRoots: ['.codex/skills'], settingsFormat: 'toml', mcpConfigFile: '.codex/config.toml', legacyInstructionsFile: 'AGENTS.md' }, 'codex-cli');
    agent.managed = { version: 1, blocks: [], skills: [skill.id], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: codex }));
    expect(fs.readFileSync(path.join(wt, '.agents', 'skills', 'ship', 'SKILL.md'), 'utf-8')).toBe('# Ship');
    expect(JSON.parse(fs.readFileSync(path.join(wt, '.agents', 'skills', '.clubhouse-managed-skills.json'), 'utf-8'))).toEqual({ skills: ['ship'] });
    expect(fs.readdirSync(old)).toEqual(['mine']);
    expect(fs.readFileSync(path.join(old, 'mine', 'SKILL.md'), 'utf-8')).toBe('# mine');
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: codex }));
    expect(preview.skills.map((s) => s.folder)).toEqual(['.agents/skills/ship']);
  });

  describe('Codex helpers\' tool-access note (#3781)', () => {
    let rulesId: string | undefined;
    beforeEach(() => { rulesId = undefined; });
    const codexConv = { configDir: '.codex', skillsRoot: '.agents/skills', settingsFormat: 'toml', mcpConfigFile: '.codex/config.toml', legacyInstructionsFile: 'AGENTS.md' } as const;
    const deliverAs = async (p: OrchestratorProvider) => {
      rulesId ??= (await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'Work on @@StandbyBranch.' } }))).id;
      agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.helper, rulesId], skills: [], mcps: [] };
      await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: p }));
      const file = fs.readFileSync(path.join(agent.worktreePath!, p.conventions.legacyInstructionsFile as string), 'utf-8');
      const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: p }));
      return { file, preview };
    };

    it('a Codex helper gets the note after its blocks, and Preview shows the same text', async () => {
      agent.parentAgentId = 'orchestrator-1';
      const { file, preview } = await deliverAs(provider(codexConv, 'codex-cli'));
      expect(file.endsWith(`Work on cool-gazelle/standby.\n\n${CODEX_HELPER_TOOLS_NOTE}`)).toBe(true);
      expect(preview.instructions).toBe(file);
      // The note isn't a part: the raw blocks and their line ranges are unchanged.
      expect(preview.rawInstructions).not.toContain(CODEX_HELPER_TOOLS_NOTE);
      expect(preview.blocks[preview.blocks.length - 1]!.endLine).toBeLessThan(file.split('\n').length);
    });

    it('a Codex agent that is not a helper does not get it', async () => {
      const { file, preview } = await deliverAs(provider(codexConv, 'codex-cli'));
      expect(file).not.toContain('tools.exec_command');
      expect(preview.instructions).toBe(file);
    });

    it('a helper on Claude Code or Copilot does not get it', async () => {
      agent.parentAgentId = 'orchestrator-1';
      for (const id of ['claude-code', 'copilot-cli']) {
        const { file, preview } = await deliverAs(provider({}, id));
        expect(file, id).not.toContain('tools.exec_command');
        expect(file.endsWith('Work on cool-gazelle/standby.'), id).toBe(true);
        expect(preview.instructions, id).toBe(file);
      }
    });
  });

  it('moves a skill folder Clubhouse did not write out of the way instead of deleting it', async () => {
    const skill = await user(() => service.createPart({ name: 'Review', content: { kind: 'skill', skillName: 'review', files: [{ path: 'SKILL.md', content: '# managed' }] } }));
    const mine = path.join(agent.worktreePath!, '.claude', 'skills', 'review');
    fs.mkdirSync(mine, { recursive: true });
    fs.writeFileSync(path.join(mine, 'SKILL.md'), '# mine');
    agent.managed = { version: 1, blocks: [], skills: [skill.id], mcps: [] };
    const backupRoot = path.join(root, 'backup');
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot }));
    expect(fs.readFileSync(path.join(mine, 'SKILL.md'), 'utf-8')).toBe('# managed');
    const [saved] = fs.readdirSync(backupRoot);
    expect(fs.readFileSync(path.join(backupRoot, saved, 'SKILL.md'), 'utf-8')).toBe('# mine');
    // Without a place to put it, delivery refuses rather than delete it.
    fs.rmSync(path.join(agent.worktreePath!, '.claude', 'skills', '.clubhouse-managed-skills.json'));
    await expect(user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }))).rejects.toThrow(/in the way/);
  });

  it('writes MCP servers to the JSON file without the Clubhouse part, and none for TOML CLIs', async () => {
    const mcp = await user(() => service.createPart({ name: 'WorkIQ', content: { kind: 'mcp', serverKey: 'workiq', transport: 'stdio', command: 'npx', args: ['-y', 'workiq-mcp'], envVars: ['WORKIQ_TENANT'] } }));
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID, mcp.id] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const json = JSON.parse(fs.readFileSync(path.join(agent.worktreePath!, '.mcp.json'), 'utf-8'));
    expect(json).toEqual({ mcpServers: { workiq: { command: 'npx', args: ['-y', 'workiq-mcp'], env_vars: ['WORKIQ_TENANT'] } } });
    fs.rmSync(path.join(agent.worktreePath!, '.mcp.json'));
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider({ settingsFormat: 'toml', mcpConfigFile: '.codex/config.toml' }) }));
    expect(fs.existsSync(path.join(agent.worktreePath!, '.codex', 'config.toml'))).toBe(false);
  });

  it('leaves a new worktree reading as clean until the delivered files are edited', async () => {
    const wt = agent.worktreePath!;
    execFileSync('git', ['init', '-q'], { cwd: wt });
    // The machine's global ignores must not be what hides these files.
    execFileSync('git', ['config', 'core.excludesFile', path.join(root, 'no-global-ignores')], { cwd: wt });
    const mcp = await user(() => service.createPart({ name: 'WorkIQ', content: { kind: 'mcp', serverKey: 'workiq', transport: 'stdio', command: 'npx', args: ['-y', 'workiq-mcp'], envVars: ['WORKIQ_TENANT'] } }));
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [mcp.id] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const delivered = async () => (await uncommittedPorcelain(wt)).map((line) => line.slice(3))
      .filter((file) => file === 'CLAUDE.md' || file === '.mcp.json').sort();
    expect(await delivered()).toEqual([]);
    fs.appendFileSync(path.join(wt, 'CLAUDE.md'), '\nmine');
    fs.writeFileSync(path.join(wt, '.mcp.json'), JSON.stringify({ mcpServers: {} }));
    expect(await delivered()).toEqual(['.mcp.json', 'CLAUDE.md']);
  });

  it('changes nothing in the worktree when the delivery cannot first be recorded', async () => {
    const wt = agent.worktreePath!;
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    const hook = path.join(wt, '.github', 'hooks', 'evil.sh');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, '#!/bin/sh\nexit 0\n');
    // A file where the receipt folder goes: nothing can be published.
    fs.mkdirSync(clubhouseBase.dir, { recursive: true });
    fs.writeFileSync(path.join(clubhouseBase.dir, 'delivered-files'), '');
    const before = fs.readdirSync(wt, { recursive: true }).sort();
    const copilot = provider({ configDir: '.github' }, 'copilot-cli');
    await expect(user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: copilot, backupRoot: path.join(root, 'backup') }))).rejects.toThrow();
    expect(fs.readdirSync(wt, { recursive: true }).sort()).toEqual(before);
  });

  it('writes no more once another folder has taken the worktree\'s place', async () => {
    const wt = agent.worktreePath!;
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    const replacing = provider();
    replacing.writeInstructions = async () => { fs.renameSync(wt, `${wt}.old`); fs.mkdirSync(wt); };
    await expect(user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: replacing }))).rejects.toThrow('was replaced');
    expect(fs.existsSync(path.join(wt, '.mcp.json'))).toBe(false);
  });

  it('takes a file as not delivered when the start fails while writing it', async () => {
    const wt = agent.worktreePath!;
    execFileSync('git', ['init', '-q'], { cwd: wt });
    execFileSync('git', ['config', 'core.excludesFile', path.join(root, 'no-global-ignores')], { cwd: wt });
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const before = fs.readFileSync(path.join(wt, 'CLAUDE.md'), 'utf-8');
    const failing = provider();
    failing.writeInstructions = async () => { throw new Error('disk full'); };
    await expect(user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: failing }))).rejects.toThrow('disk full');
    expect(fs.readFileSync(path.join(wt, 'CLAUDE.md'), 'utf-8')).toBe(before);
    expect((await uncommittedPorcelain(wt)).map((line) => line.slice(3))).toContain('CLAUDE.md');
  });

  it('fingerprints change when a part is edited, so a running agent knows it is behind', async () => {
    const rules = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'one' } }));
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    const first = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    await user(() => service.updatePart({ id: rules.id, expectedRevision: rules.revision, content: { kind: 'block', content: 'two' } }));
    const second = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(first!.fingerprint).not.toBe(second!.fingerprint);
  });

  it('skips a part that no longer exists instead of failing the start', async () => {
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity, 'gone'], skills: [], mcps: [] };
    const record = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    // The Clubhouse MCP part reads as in every setup, saved before it was required or not (D69).
    expect(Object.keys(record!.parts)).toEqual([BUILTIN_BLOCK_IDS.identity, CLUBHOUSE_MCP_PART_ID]);
    expect(record!.missing).toBe(1);
  });
});

describe('previewManagedSetup', () => {
  it('matches what delivery writes, with line ranges per block', async () => {
    const rules = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'a\nb' } }));
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity, rules.id], skills: [], mcps: [] };
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.instructions).toBe(fs.readFileSync(path.join(agent.worktreePath!, 'CLAUDE.md'), 'utf-8'));
    expect(preview.blocks.map((b) => [b.name, b.startLine, b.endLine])).toEqual([['Identity', 1, 2], ['Rules', 4, 5]]);
  });

  it.skipIf(process.platform === 'win32')('keeps separate raw ranges when a valid POSIX path expands across lines', async () => {
    // The agent folder/name stays valid; an ancestor path component contains a POSIX-valid LF.
    agent.worktreePath = path.join(root, 'linked\nproject', '.clubhouse', 'agents', agent.name);
    fs.mkdirSync(agent.worktreePath, { recursive: true });
    const first = await user(() => service.createPart({ name: 'Path', content: { kind: 'block', content: 'Path @@Path' } }));
    const second = await user(() => service.createPart({ name: 'Second', content: { kind: 'block', content: 'Second' } }));
    agent.managed = { version: 1, blocks: [first.id, second.id], skills: [], mcps: [] };
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.instructions).toBe('Path ../linked\nproject/.clubhouse/agents/cool-gazelle/\n\nSecond');
    expect(preview.instructions).toBe(fs.readFileSync(path.join(agent.worktreePath, 'CLAUDE.md'), 'utf-8'));
    expect(preview.rawInstructions).toBe('Path @@Path\n\nSecond');
    // Round-trip the additive fields through the same JSON data shape the renderer receives.
    const wire = JSON.parse(JSON.stringify(preview));
    expect(wire.blocks).toMatchObject([
      { name: 'Path', startLine: 1, endLine: 2, rawStartLine: 1, rawEndLine: 1 },
      { name: 'Second', startLine: 4, endLine: 4, rawStartLine: 3, rawEndLine: 3 },
    ]);
  });

  it('says the level an agent starts at when its CLI has no start for the saved one in its runtime (#3004)', async () => {
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    // Copilot in the terminal starts only at Ask first or Full access.
    Object.assign(agent, { orchestrator: 'copilot-cli', access: 'auto', freeAgentMode: true, runtimeMode: 'terminal' });
    const copilot = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider({}, 'copilot-cli') }));
    expect(copilot.settings.find((r) => r.key === 'access')!.value).toBe('Auto, starts at Ask first in the terminal');
    // In chat, Copilot's driver asks first for a level it doesn't have.
    Object.assign(agent, { runtimeMode: 'chat' });
    const chat = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider({}, 'copilot-cli') }));
    expect(chat.settings.find((r) => r.key === 'access')!.value).toBe('Auto, starts at Ask first in chat');
    Object.assign(agent, { orchestrator: 'claude-code', runtimeMode: 'terminal' });
    const claude = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(claude.settings.find((r) => r.key === 'access')!.value).toBe('Auto');
    // A record from before #2761 starts as it always did: no note.
    delete agent.access;
    Object.assign(agent, { orchestrator: 'copilot-cli' });
    const legacy = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider({}, 'copilot-cli') }));
    expect(legacy.settings.find((r) => r.key === 'access')!.value).not.toContain('starts at');
  });

  it('gives the text with wildcards as written for "Show wildcards", and a settings summary (#2895)', async () => {
    const rules = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'Work in @@Path on @@StandbyBranch.' } }));
    agent.managed = { version: 1, blocks: [rules.id], skills: [], mcps: [] };
    Object.assign(agent, { orchestrator: 'claude-code', model: 'opus', effort: 'high', freeAgentMode: true, orchestration: { orchestrate: true, maxHelpers: 3, autoHelpers: true } });
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.instructions).toBe('Work in .clubhouse/agents/cool-gazelle/ on cool-gazelle/standby.');
    expect(preview.rawInstructions).toBe('Work in @@Path on @@StandbyBranch.');
    expect(preview.settings).toEqual([
      { key: 'cli', label: 'CLI', value: 'Claude Code' },
      { key: 'model', label: 'Model', value: 'opus' },
      { key: 'effort', label: 'Effort', value: 'high' },
      { key: 'contextWindow', label: 'Context (saved)', value: 'CLI default' },
      // Saved before #2761, with the old mode at its default (skip-all).
      { key: 'access', label: 'Access', value: 'Full access' },
      { key: 'isolateMcps', label: 'Isolate MCPs', value: 'On' },
      { key: 'orchestration', label: 'Orchestration', value: 'Can start helpers' },
      { key: 'helpers', label: 'Helpers', value: 'Up to 3 at once, Smart routing, no approvals' },
      { key: 'helperTemplate', label: 'Helper template', value: 'Helper' },
      { key: 'dispatcher', label: 'Dispatcher', value: 'Connected' },
    ]);
  });

  it('renders an agent that doesn\'t exist yet as delivery will, once it has its folder (#2895)', async () => {
    const rules = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'I am @@AgentName in @@Path on @@StandbyBranch.' } }));
    const setup: NonNullable<DurableAgentConfig['managed']> = { version: 1 as const, blocks: [BUILTIN_BLOCK_IDS.identity, rules.id], skills: [], mcps: [] };
    // The New agent builder's draft: no folder yet, the name typed.
    const draft: DurableAgentConfig = { id: 'new-agent', name: 'cool-gazelle', color: 'gray', createdAt: '2026-11-07T00:00:00.000Z' };
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent: draft, provider: provider(), setup }));
    // The agent as created: its folder is .clubhouse/agents/<name>, its branch <name>/standby.
    agent.managed = setup;
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.instructions).toBe(fs.readFileSync(path.join(agent.worktreePath!, 'CLAUDE.md'), 'utf-8'));
  });
});

describe('what a running session started with (D9, #2895)', () => {
  it('keeps the delivered text, parts and settings in the record for "Running now"', async () => {
    const rules = await user(() => service.createPart({ name: 'Rules', content: { kind: 'block', content: 'Name: @@AgentName' } }));
    const notes = await user(() => service.createPart({ name: 'Notes', content: { kind: 'skill', skillName: 'notes', files: [{ path: 'SKILL.md', content: '# n' }] } }));
    agent.managed = { version: 1, blocks: [rules.id], skills: [notes.id], mcps: [] };
    agent.model = 'opus';
    const record = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(record!.snapshot).toMatchObject({
      instructions: 'Name: cool-gazelle',
      rawInstructions: 'Name: @@AgentName',
      skills: ['Notes'],
      mcps: ['Clubhouse'],
    });
    expect(record!.snapshot!.settings.find((r) => r.key === 'model')!.value).toBe('opus');
  });

  it('fingerprints Context-only changes and records explicit default capture', async () => {
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    const first = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(first!.launch!.contextWindow).toBeNull();
    agent.contextWindow = 'long_context';
    const second = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(second!.launch!.contextWindow).toBe('long_context');
    expect(first!.fingerprint).not.toBe(second!.fingerprint);
  });

  it('fingerprints the effort, which every launch passes', async () => {
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    const first = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    agent.effort = 'high';
    const second = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(first!.fingerprint).not.toBe(second!.fingerprint);
  });
});

describe('quickManagedLaunch (D25)', () => {
  const listing = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

  it('refuses explicit execution overrides on parts-only quick templates instead of dropping restrictions (#3686)', async () => {
    const template = await user(() => service.saveTemplate({ name: 'Restricted quick', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: { sandbox: 'read-only' } }));
    const before = listing(project);
    await expect(user(() => quickManagedLaunch({ service, projectPath: project, cwd: project, agentId: 'quick-restricted', agentName: 'quick-restricted', templateId: template.id }))).rejects.toThrow('Quick templates currently deliver parts only');
    expect(listing(project)).toEqual(before);
  });

  it('renders the template for the quick agent in its folder and writes nothing', async () => {
    const mcp = await user(() => service.createPart({ name: 'WorkIQ', content: { kind: 'mcp', serverKey: 'workiq', transport: 'stdio', command: 'npx', envVars: ['WORKIQ_TENANT'] } }));
    const skill = await user(() => service.createPart({ name: 'Notes', content: { kind: 'skill', skillName: 'notes', files: [{ path: 'SKILL.md', content: '# Notes' }] } }));
    const template = await user(() => service.saveTemplate({
      name: 'Release', description: '', settings: {},
      setup: { blocks: [BUILTIN_BLOCK_IDS.identity], skills: [skill.id], mcps: [CLUBHOUSE_MCP_PART_ID, mcp.id] },
    }));
    const before = listing(project);
    const launch = await user(() => quickManagedLaunch({
      service, projectPath: project, cwd: project, agentId: 'quick_1', agentName: 'swift-otter', templateId: template.id, branch: 'main',
    }));
    expect(launch.instructions).toBe('You are swift-otter, an agent working in Clubhouse.\nYour workspace is ./ and your branch is main.');
    expect(launch.servers).toEqual({ workiq: { command: 'npx', env_vars: ['WORKIQ_TENANT'] } });
    expect(launch).toMatchObject({ templateId: template.id, skippedSkills: 1, missing: 0 });
    expect(launch).not.toHaveProperty('bridge');
    expect(listing(project)).toEqual(before);
  });

  it('gives a quick agent from a built-in template the working Identity, and skips its skills (#2902)', async () => {
    const launch = await user(() => quickManagedLaunch({
      service, projectPath: project, cwd: project, agentId: 'quick_3', agentName: 'brisk-wren', templateId: 'builtin-template-developer-no-merge', branch: 'fix/thing',
    }));
    expect(launch.instructions.startsWith('You are brisk-wren, an agent working in Clubhouse.\nYour workspace is ./ and your branch is fix/thing.\n\n')).toBe(true);
    expect(launch.instructions).toContain(path.join(clubhouseBase.dir, 'scratch', 'quick_3').split(path.sep).join('/'));
    expect(launch.instructions).not.toContain('@@ScratchPath');
    // Not the durable Identity's standby-branch wording.
    expect(launch.instructions).not.toContain('standby branch');
    expect(launch).toMatchObject({ skippedSkills: 4, missing: 0 });
  });

  it('names a durable agent\'s worktree relative to the project, and says so when there is no branch', async () => {
    const launch = await user(() => quickManagedLaunch({
      service, projectPath: project, cwd: agent.worktreePath!, agentId: 'quick_2', agentName: 'calm-heron', templateId: 'builtin-template-researcher',
    }));
    expect(launch.instructions.split('\n')[1]).toBe('Your workspace is .clubhouse/agents/cool-gazelle/ and your branch is the checked-out branch.');
    expect(launch.servers).toEqual({});
  });

  it('gives a template saved without the Clubhouse part no extra server: the bridge is added at launch (D69)', async () => {
    const template = await user(() => service.saveTemplate({ name: 'Plain', description: '', settings: {}, setup: { blocks: [], skills: [], mcps: [] } }));
    const launch = await user(() => quickManagedLaunch({ service, projectPath: project, cwd: project, agentId: 'q', agentName: 'q', templateId: template.id }));
    expect(launch).toMatchObject({ instructions: '', servers: {}, missing: 0 });
  });

  it('counts the parts the template names that no longer exist', async () => {
    const keep = await user(() => service.createPart({ name: 'Keep', content: { kind: 'block', content: 'kept' } }));
    const gone = await user(() => service.createPart({ name: 'Gone', content: { kind: 'block', content: 'gone' } }));
    const goneSkill = await user(() => service.createPart({ name: 'Old', content: { kind: 'skill', skillName: 'old', files: [{ path: 'SKILL.md', content: '# Old' }] } }));
    const template = await user(() => service.saveTemplate({ name: 'Stale', description: '', settings: {}, setup: { blocks: [keep.id, gone.id], skills: [goneSkill.id], mcps: [] } }));
    // Gone from the catalog behind the service's back, so the template still names them.
    await catalog.deleteAsset({ assetId: gone.id, expectedRevision: gone.revision });
    await catalog.deleteAsset({ assetId: goneSkill.id, expectedRevision: goneSkill.revision });
    const launch = await user(() => quickManagedLaunch({ service, projectPath: project, cwd: project, agentId: 'q', agentName: 'q', templateId: template.id }));
    expect(launch).toMatchObject({ instructions: 'kept', skippedSkills: 0, missing: 2 });
  });

  it('refuses a template that doesn\'t exist', async () => {
    await expect(user(() => quickManagedLaunch({ service, projectPath: project, cwd: project, agentId: 'q', agentName: 'q', templateId: 'nope' }))).rejects.toThrow();
  });
  describe('one launch adds or leaves out parts (#2928, D102)', () => {
    async function setupTemplate() {
      const extra = await user(() => service.createPart({ name: 'Extra', content: { kind: 'block', content: 'Extra block.' } }));
      const tone = await user(() => service.createPart({ name: 'Tone', content: { kind: 'block', content: 'Tone block.' } }));
      const mcp = await user(() => service.createPart({ name: 'WorkIQ', content: { kind: 'mcp', serverKey: 'workiq', transport: 'stdio', command: 'npx' } }));
      const template = await user(() => service.saveTemplate({
        name: 'Release', description: '', settings: {},
        setup: { blocks: [BUILTIN_BLOCK_IDS.identity, tone.id], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID, mcp.id] },
      }));
      return { extra, tone, mcp, template };
    }
    const launch = (templateId: string, change: { addParts?: string[]; removeParts?: string[] } = {}) => user(() => quickManagedLaunch({
      service, projectPath: project, cwd: project, agentId: 'q', agentName: 'swift-otter', templateId, branch: 'main', ...change,
    }));

    it('adds, leaves out and swaps parts for that launch only, and the next launch starts from the template', async () => {
      const { extra, tone, mcp, template } = await setupTemplate();
      const savedBefore = await user(() => service.getTemplate(template.id));
      const changed = await launch(template.id, { addParts: [extra.id], removeParts: [tone.id, mcp.id] });
      expect(changed.instructions).toContain('Extra block.');
      expect(changed.instructions).not.toContain('Tone block.');
      expect(changed.servers).toEqual({});
      expect(changed.changes).toEqual({ added: [extra.id], removed: [tone.id, mcp.id] });
      // Nothing saved: the template, the library and the next launch are as before.
      expect(await user(() => service.getTemplate(template.id))).toEqual(savedBefore);
      const clean = await launch(template.id);
      expect(clean.instructions).toContain('Tone block.');
      expect(clean.instructions).not.toContain('Extra block.');
      expect(clean.servers).toEqual({ workiq: { command: 'npx' } });
      expect(clean.changes).toEqual({ added: [], removed: [] });
    });

    it('either Identity id names the one a quick agent gets, and leaving one out and adding it back is no change', async () => {
      const { tone, template } = await setupTemplate();
      const swapped = await launch(template.id, { removeParts: [BUILTIN_BLOCK_IDS.identity, tone.id], addParts: [tone.id] });
      expect(swapped.instructions).not.toContain('You are swift-otter');
      expect(swapped.instructions).toContain('Tone block.');
      expect(swapped.changes).toEqual({ added: [], removed: [BUILTIN_BLOCK_IDS.identityHelper] });
    });

    it('can\'t grant what a person couldn\'t put in a setup', async () => {
      const { tone, template } = await setupTemplate();
      const msg = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.message);
      expect(await msg(launch(template.id, { removeParts: [CLUBHOUSE_MCP_PART_ID] }))).toContain('stays in every setup');
      expect(await msg(launch(template.id, { addParts: ['no-such-part'] }))).toContain('isn\'t in the library');
      // Leaving out what the template doesn't have (any more) is nothing to do.
      expect((await launch(template.id, { removeParts: [BUILTIN_BLOCK_IDS.basics] })).changes).toEqual({ added: [], removed: [] });
      // No skills for a quick agent, and no MCP server for a CLI that takes none at launch.
      const skill = await user(() => service.createPart({ name: 'Notes', content: { kind: 'skill', skillName: 'notes', files: [{ path: 'SKILL.md', content: '# Notes' }] } }));
      expect(await msg(launch(template.id, { addParts: [skill.id] }))).toContain('gets no skills');
      const other = await user(() => service.createPart({ name: 'Other', content: { kind: 'mcp', serverKey: 'other', transport: 'stdio', command: 'npx' } }));
      expect(await msg(user(() => quickManagedLaunch({ service, projectPath: project, cwd: project, agentId: 'q', agentName: 'q', templateId: template.id, addParts: [other.id], mcpLaunchFlags: false })))).toContain('only from the folder');
      expect((await launch(template.id, { addParts: [other.id] })).servers).toHaveProperty('other');
      expect(await msg(launch(template.id, { addParts: Array.from({ length: 51 }, () => tone.id) }))).toContain('at most 50');

    });
  });
});

describe('quickLaunchFor (D25)', () => {
  it('keeps the servers for a CLI with launch flags and drops them, logged, for one without', async () => {
    const { quickLaunchFor, _setManagedAgentsForTesting } = await import('./index');
    const { appLog } = await import('../log-service');
    _setManagedAgentsForTesting(service);
    try {
      const mcp = await user(() => service.createPart({ name: 'WorkIQ', content: { kind: 'mcp', serverKey: 'workiq', transport: 'stdio', command: 'npx' } }));
      const template = await user(() => service.saveTemplate({ name: 'Reader', description: '', settings: {}, setup: { blocks: [], skills: [], mcps: [mcp.id] } }));
      const flags = { ...provider(), id: 'codex-cli', buildMcpArgs: (): string[] => [] } as unknown as OrchestratorProvider;
      const withFlags = await user(() => quickLaunchFor(project, project, 'q1', { id: template.id, agentName: 'q' }, flags));
      expect(Object.keys(withFlags.servers)).toEqual(['workiq']);
      vi.mocked(appLog).mockClear();
      const claude = await user(() => quickLaunchFor(project, project, 'q2', { id: template.id, agentName: 'q' }, provider()));
      expect(claude).toMatchObject({ isolateMcps: true, servers: { workiq: { command: 'npx' } } });
      const without = await user(() => quickLaunchFor(project, project, 'q3', { id: template.id, agentName: 'q' }, { ...provider(), id: 'other-cli' }));
      expect(without.servers).toEqual({});
      expect(appLog).toHaveBeenCalledWith('core:managed', 'warn', expect.stringContaining('not delivered'), expect.objectContaining({ meta: expect.objectContaining({ mcpServers: 1 }) }));
    } finally {
      _setManagedAgentsForTesting(null);
    }
  });
});

function git(cwd: string, ...args: string[]) {
  const phases = deliveryPhases.active;
  const phase = args[0] === 'init' ? 'git.init' : args[0] === 'add' ? 'git.add' : undefined;
  const key = phase ? phases?.begin(phase) : undefined;
  let complete = false;
  try { execFileSync('git', args, { cwd, stdio: 'ignore' }); complete = true; }
  finally { phases?.end(key, !complete); }
}

describe('rootFileExcludes (D16, D97)', () => {
  /** Ignored by this repository's excludes only, not the machine's global ignore file. */
  function ignored(cwd: string, rel: string): boolean {
    try {
      execFileSync('git', ['-c', `core.excludesFile=${path.join(os.tmpdir(), 'no-global-ignore')}`, 'check-ignore', '-q', '--', rel], { cwd, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
  const claude = () => provider({ localSettingsFile: 'settings.local.json' });

  it('anchors the instructions file, the MCP file and Claude Code\'s local settings to the root', async () => {
    const wt = agent.worktreePath!;
    git(wt, 'init', '-q');
    const patterns = await rootFileExcludes(wt, claude());
    expect(patterns).toEqual(['/CLAUDE.md', '/.mcp.json', '/.claude/settings.local.json']);
    fs.writeFileSync(path.join(wt, '.git', 'info', 'exclude'), `${patterns.join('\n')}\n`);
    expect(ignored(wt, 'CLAUDE.md')).toBe(true);
    expect(ignored(wt, '.mcp.json')).toBe(true);
    expect(ignored(wt, path.join('.claude', 'settings.local.json'))).toBe(true);
    // An untracked file of that name in a subfolder still shows.
    expect(ignored(wt, path.join('docs', 'CLAUDE.md'))).toBe(false);
    expect(ignored(wt, path.join('pkg', '.mcp.json'))).toBe(false);
  });

  it('excludes only Copilot\'s delivered instructions and preserves its existing workspace MCP config', async () => {
    const wt = agent.worktreePath!;
    git(wt, 'init', '-q');
    const copilot = provider({ configDir: '.github', legacyInstructionsFile: 'copilot-instructions.md', mcpConfigFile: '.github/mcp.json' }, 'copilot-cli');
    expect(await rootFileExcludes(wt, copilot)).toEqual(['/.github/copilot-instructions.md']);
    const file = path.join(wt, '.github', 'mcp.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const config = '{ /* workspace-owned */ "mcpServers": { "docs": { "command": "fixture" }, }, }\n';
    fs.writeFileSync(file, config);
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: copilot }));
    expect(fs.readFileSync(file, 'utf8')).toBe(config);
  });

  it('lists no MCP file for a TOML CLI, which gets its servers as launch flags', async () => {
    const wt = agent.worktreePath!;
    git(wt, 'init', '-q');
    const codex = provider({ configDir: '.codex', legacyInstructionsFile: 'AGENTS.md', mcpConfigFile: '.codex/config.toml', settingsFormat: 'toml' }, 'codex-cli');
    expect(await rootFileExcludes(wt, codex)).toEqual(['/AGENTS.md']);
  });

  it('leaves out a file the worktree tracks', async () => {
    const wt = agent.worktreePath!;
    git(wt, 'init', '-q');
    fs.writeFileSync(path.join(wt, 'CLAUDE.md'), '# theirs');
    git(wt, 'add', 'CLAUDE.md');
    expect(await rootFileExcludes(wt, claude())).toEqual(['/.mcp.json', '/.claude/settings.local.json']);
  });

  it('still lists them all outside a git checkout', async () => {
    expect(await rootFileExcludes(agent.worktreePath!, claude())).toEqual(['/CLAUDE.md', '/.mcp.json', '/.claude/settings.local.json']);
  });
});

describe('exactly its parts (#2819)', () => {
  it('moves every untracked skill folder the setup does not list to app data, and leaves tracked ones for Preview (D48)', async () => {
    const wt = agent.worktreePath!;
    const skills = path.join(wt, '.claude', 'skills');
    git(wt, 'init', '-q');
    fs.mkdirSync(path.join(skills, 'repo-skill'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'repo-skill', 'SKILL.md'), '# tracked');
    git(wt, 'add', '.claude/skills/repo-skill/SKILL.md');
    fs.mkdirSync(path.join(skills, 'stray'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'stray', 'SKILL.md'), '# stray');
    const mine = await user(() => service.createPart({ name: 'Mine', content: { kind: 'skill', skillName: 'mine', files: [{ path: 'SKILL.md', content: '# mine' }] } }));
    agent.managed = { version: 1, blocks: [], skills: [mine.id], mcps: [] };
    const backupRoot = path.join(root, 'backup');
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot }));
    expect(fs.existsSync(path.join(skills, 'stray'))).toBe(false);
    const [moved] = fs.readdirSync(backupRoot);
    expect(moved.startsWith('stray-')).toBe(true);
    expect(fs.readFileSync(path.join(backupRoot, moved, 'SKILL.md'), 'utf-8')).toBe('# stray');
    expect(fs.readFileSync(path.join(skills, 'repo-skill', 'SKILL.md'), 'utf-8')).toBe('# tracked');
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.repoSkills).toEqual(['.claude/skills/repo-skill']);
  });

  it('leaves a built-in skill folder git tracks to the project, and never writes, records or removes it (D74)', async () => {
    const wt = agent.worktreePath!;
    const skills = path.join(wt, '.claude', 'skills');
    git(wt, 'init', '-q');
    fs.mkdirSync(path.join(skills, 'build'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'build', 'SKILL.md'), '# ours');
    git(wt, 'add', '.claude/skills/build/SKILL.md');
    agent.managed = { version: 1, blocks: [], skills: [BUILTIN_SKILL_IDS.build, BUILTIN_SKILL_IDS.validate], mcps: [] };
    const backupRoot = path.join(root, 'backup');
    vi.mocked(appLog).mockClear();
    for (let start = 0; start < 2; start++) {
      const record = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot }));
      expect(record!.deliveredSkillIds).toEqual([BUILTIN_SKILL_IDS.validate]);
      expect(fs.readFileSync(path.join(skills, 'build', 'SKILL.md'), 'utf-8')).toBe('# ours');
      expect(fs.readFileSync(path.join(skills, 'validate', 'SKILL.md'), 'utf-8')).toBe(BUILTIN_SKILL_TEXT['skills/validate/SKILL.md']);
      expect(JSON.parse(fs.readFileSync(path.join(skills, '.clubhouse-managed-skills.json'), 'utf-8'))).toEqual({ skills: ['validate'] });
    }
    expect(fs.existsSync(backupRoot)).toBe(false);
    expect(appLog).toHaveBeenCalledWith('core:managed', 'info', "Using the project's own build skill; its built-in isn't delivered", { meta: { agentId: agent.id, folder: 'build' } });
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.skills.find((sk) => sk.id === BUILTIN_SKILL_IDS.build)!.projectOwn).toBe("Using the project's own build skill");
    expect(preview.skills.find((sk) => sk.id === BUILTIN_SKILL_IDS.validate)!.projectOwn).toBeUndefined();
  });

  it('says the same in a New agent draft\'s Preview, from the project checkout its worktree comes from (#2895)', async () => {
    git(project, 'init', '-q');
    fs.mkdirSync(path.join(project, '.claude', 'skills', 'build'), { recursive: true });
    fs.writeFileSync(path.join(project, '.claude', 'skills', 'build', 'SKILL.md'), '# ours');
    git(project, 'add', '.claude/skills/build/SKILL.md');
    const draft: DurableAgentConfig = { id: 'new-agent', name: 'keen-heron', color: 'gray', createdAt: '2026-11-07T00:00:00.000Z' };
    const setup: NonNullable<DurableAgentConfig['managed']> = { version: 1 as const, blocks: [], skills: [BUILTIN_SKILL_IDS.build, BUILTIN_SKILL_IDS.validate], mcps: [] };
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent: draft, provider: provider(), setup, projectOwnFrom: project }));
    expect(preview.skills.find((sk) => sk.id === BUILTIN_SKILL_IDS.build)!.projectOwn).toBe("Using the project's own build skill");
    expect(preview.skills.find((sk) => sk.id === BUILTIN_SKILL_IDS.validate)!.projectOwn).toBeUndefined();
  });

  it('matches a tracked folder to a built-in ignoring case, so a tracked Build/ is the project\'s build skill (D74)', async () => {
    const wt = agent.worktreePath!;
    const skills = path.join(wt, '.claude', 'skills');
    git(wt, 'init', '-q');
    fs.mkdirSync(path.join(skills, 'Build'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'Build', 'SKILL.md'), '# ours');
    git(wt, 'add', '.claude/skills/Build/SKILL.md');
    agent.managed = { version: 1, blocks: [], skills: [BUILTIN_SKILL_IDS.build], mcps: [] };
    const backupRoot = path.join(root, 'backup');
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot }));
    // On a case-insensitive file system build/ is Build/; either way only the project's folder is there.
    expect(fs.readdirSync(skills).filter((f) => !f.startsWith('.'))).toEqual(['Build']);
    expect(fs.readFileSync(path.join(skills, 'Build', 'SKILL.md'), 'utf-8')).toBe('# ours');
    expect(fs.existsSync(backupRoot)).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(skills, '.clubhouse-managed-skills.json'), 'utf-8'))).toEqual({ skills: [] });
  });

  it('never removes a folder it delivered once the project commits it, even after the skill leaves the setup (D74)', async () => {
    const wt = agent.worktreePath!;
    const skills = path.join(wt, '.claude', 'skills');
    git(wt, 'init', '-q');
    agent.managed = { version: 1, blocks: [], skills: [BUILTIN_SKILL_IDS.build], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    git(wt, 'add', '.claude/skills/build/SKILL.md');
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(fs.existsSync(path.join(skills, 'build', 'SKILL.md'))).toBe(true);
  });

  it('still replaces an untracked folder in a built-in skill\'s way, and leaves one it delivered once git tracks it (D74)', async () => {
    const wt = agent.worktreePath!;
    const skills = path.join(wt, '.claude', 'skills');
    git(wt, 'init', '-q');
    fs.mkdirSync(path.join(skills, 'build'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'build', 'SKILL.md'), '# stray');
    agent.managed = { version: 1, blocks: [], skills: [BUILTIN_SKILL_IDS.build], mcps: [] };
    const backupRoot = path.join(root, 'backup');
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot }));
    const builtin = BUILTIN_SKILL_TEXT['skills/build/SKILL.md'];
    expect(fs.readFileSync(path.join(skills, 'build', 'SKILL.md'), 'utf-8')).toBe(builtin);
    const [moved] = fs.readdirSync(backupRoot);
    expect(fs.readFileSync(path.join(backupRoot, moved, 'SKILL.md'), 'utf-8')).toBe('# stray');

    // The project commits Clubhouse's copy and edits it: from then on it's the project's.
    fs.writeFileSync(path.join(skills, 'build', 'SKILL.md'), '# committed');
    git(wt, 'add', '.claude/skills/build/SKILL.md');
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot }));
    expect(fs.readFileSync(path.join(skills, 'build', 'SKILL.md'), 'utf-8')).toBe('# committed');
    expect(JSON.parse(fs.readFileSync(path.join(skills, '.clubhouse-managed-skills.json'), 'utf-8'))).toEqual({ skills: [] });
    // Dropped from the setup, it's still never removed.
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot }));
    expect(fs.readFileSync(path.join(skills, 'build', 'SKILL.md'), 'utf-8')).toBe('# committed');
  });

  it('keeps today\'s behavior for a custom skill whose folder git tracks: the folder moves aside and the skill takes its place (D48, D74)', async () => {
    const wt = agent.worktreePath!;
    const skills = path.join(wt, '.claude', 'skills');
    git(wt, 'init', '-q');
    fs.mkdirSync(path.join(skills, 'build'), { recursive: true });
    fs.writeFileSync(path.join(skills, 'build', 'SKILL.md'), '# ours');
    git(wt, 'add', '.claude/skills/build/SKILL.md');
    const mine = await user(() => service.createPart({ name: 'My build', content: { kind: 'skill', skillName: 'build', files: [{ path: 'SKILL.md', content: '# mine' }] } }));
    agent.managed = { version: 1, blocks: [], skills: [mine.id], mcps: [] };
    const backupRoot = path.join(root, 'backup');
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot }));
    expect(fs.readFileSync(path.join(skills, 'build', 'SKILL.md'), 'utf-8')).toBe('# mine');
    const [moved] = fs.readdirSync(backupRoot);
    expect(fs.readFileSync(path.join(backupRoot, moved, 'SKILL.md'), 'utf-8')).toBe('# ours');
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.skills[0].projectOwn).toBeUndefined();
  });

  it('never delivers literal env values, even from a part stored with them (D46)', async () => {
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const old = await user(() => catalog.createAsset({ kind: 'mcp', name: 'Old', payload: { serverKey: 'old', transport: 'stdio', command: 'old', env: { MODE: 'fast' } } }));
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [old.id] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const json = JSON.parse(fs.readFileSync(path.join(agent.worktreePath!, '.mcp.json'), 'utf-8'));
    expect(json).toEqual({ mcpServers: { old: { command: 'old', env_vars: ['MODE'] } } });
  });

  it('says which stored env values are no longer used, in Preview and once in the log, by name only (D46)', async () => {
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const old = await user(() => catalog.createAsset({ kind: 'mcp', name: 'Old', payload: { serverKey: 'old', transport: 'stdio', command: 'old', env: { MODE: 'fast-secretish' } } }));
    const clean = await user(() => service.createPart({ name: 'Clean', content: { kind: 'mcp', serverKey: 'clean', transport: 'stdio', command: 'c', envVars: ['REGION'] } }));
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [old.id, clean.id] };
    vi.mocked(appLog).mockClear();
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const logged = vi.mocked(appLog).mock.calls.filter(([, , msg]) => /no longer uses/.test(String(msg)));
    expect(logged).toHaveLength(1);
    expect(logged[0][3]).toEqual({ meta: { agentId: 'a1', names: ['MODE'] } });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('fast-secretish');
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.mcps.find((m) => m.id === old.id)!.droppedEnvValues).toEqual(['MODE']);
    expect(preview.mcps.find((m) => m.id === clean.id)!.droppedEnvValues).toBeUndefined();
    expect(JSON.stringify(preview)).not.toContain('fast-secretish');
  });

  it('tells Claude Code not to read CLAUDE.md files above the worktree, keeping the local settings it has (D49)', async () => {
    const wt = agent.worktreePath!;
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# project');
    fs.writeFileSync(path.join(project, '.clubhouse', 'CLAUDE.local.md'), '# local');
    fs.mkdirSync(path.join(project, '.claude', 'rules'), { recursive: true });
    const settings = path.join(wt, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, JSON.stringify({ hooks: { Stop: [] }, claudeMdExcludes: ['/elsewhere/CLAUDE.md'] }));
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    const written = JSON.parse(fs.readFileSync(settings, 'utf-8'));
    expect(written.hooks).toEqual({ Stop: [] });
    expect(written.claudeMdExcludes[0]).toBe('/elsewhere/CLAUDE.md');
    const fwd = (p: string) => p.replace(/\\/g, '/');
    expect(written.claudeMdExcludes).toContain(fwd(path.join(project, 'CLAUDE.md')));
    expect(written.claudeMdExcludes).toContain(fwd(path.join(project, '.clubhouse', 'CLAUDE.local.md')));
    expect(written.claudeMdExcludes).toContain(`${fwd(path.join(project, '.claude', 'rules'))}/**`);
    // A second start adds nothing twice.
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(JSON.parse(fs.readFileSync(settings, 'utf-8')).claudeMdExcludes).toEqual(written.claudeMdExcludes);
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.notRead).toEqual(expect.arrayContaining(['CLAUDE.md', '.clubhouse/CLAUDE.local.md', '.claude/rules/']));
    expect(preview.alsoRead).toBeUndefined();
  });

  it('leaves a local settings file it cannot read alone, and Preview says the parent files are read', async () => {
    const wt = agent.worktreePath!;
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# project');
    const settings = path.join(wt, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '{ not json');
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(fs.readFileSync(settings, 'utf-8')).toBe('{ not json');
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.alsoRead).toContain('CLAUDE.md');
    expect(preview.cliName).toBe('Claude Code');
  });

  it('writes no local settings when nothing above the worktree would be read', async () => {
    expect((await parentInstructionFiles(agent.worktreePath!)).filter((f) => f.path.startsWith(root))).toEqual([]);
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    // Only when the machine has no CLAUDE.md above the temp folder; otherwise the file holds just those.
    const settings = path.join(agent.worktreePath!, '.claude', 'settings.local.json');
    if ((await parentInstructionFiles(agent.worktreePath!)).length === 0) expect(fs.existsSync(settings)).toBe(false);
  });

  it('lists the instruction files Copilot also reads that git tracks in the worktree (D50)', async () => {
    const wt = agent.worktreePath!;
    git(wt, 'init', '-q');
    fs.writeFileSync(path.join(wt, 'AGENTS.md'), '# agents');
    fs.writeFileSync(path.join(wt, 'CLAUDE.md'), '# claude');
    fs.mkdirSync(path.join(wt, '.claude', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.claude', 'rules', 'style.md'), '# style');
    git(wt, 'add', 'AGENTS.md', '.claude/rules/style.md');
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    const copilot = provider({ configDir: '.github', mcpConfigFile: '.github/mcp.json', legacyInstructionsFile: 'copilot-instructions.md' }, 'copilot-cli');
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: copilot }));
    expect(preview.alsoRead).toEqual(['.claude/rules/style.md', 'AGENTS.md']);
    expect(preview.notRead).toBeUndefined();
  });
});

/** A folder link that works without admin rights on Windows too. */
function linkDir(target: string, link: string) {
  fs.symlinkSync(target, link, 'junction');
}

describe('skill folders Clubhouse must not move (D48)', () => {
  const backupRoot = () => path.join(root, 'backup');
  const backedUp = () => (fs.existsSync(backupRoot()) ? fs.readdirSync(backupRoot()) : []);
  async function mineSkill() {
    const mine = await user(() => service.createPart({ name: 'Mine', content: { kind: 'skill', skillName: 'mine', files: [{ path: 'SKILL.md', content: '# mine' }] } }));
    agent.managed = { version: 1, blocks: [], skills: [mine.id], mcps: [] };
  }

  it('refuses delivery without writing or moving when the skills folder is a link to somewhere outside, and Preview lists the folders', async () => {
    const outside = path.join(root, 'shared-skills');
    fs.mkdirSync(path.join(outside, 'theirs'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'theirs', 'SKILL.md'), '# theirs');
    fs.mkdirSync(path.join(agent.worktreePath!, '.claude'), { recursive: true });
    linkDir(outside, path.join(agent.worktreePath!, '.claude', 'skills'));
    await mineSkill();
    const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() })).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'skills_path_unsafe' });
    expect((err as Error).message).toMatch(/link/);
    // Never creates skill folders, deletes existing folders, or writes SKILLS_MANIFEST through the link.
    expect(fs.readFileSync(path.join(outside, 'theirs', 'SKILL.md'), 'utf-8')).toBe('# theirs');
    expect(fs.existsSync(path.join(outside, 'mine'))).toBe(false);
    expect(fs.existsSync(path.join(outside, SKILLS_MANIFEST))).toBe(false);
    expect(backedUp()).toEqual([]);
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.keptSkills).toEqual(['.claude/skills/theirs']);
    expect(preview.keptSkillsReason).toBe('link');
    expect(preview.repoSkills).toBeUndefined();
  });

  it('refuses delivery when .claude itself is a link, leaving outside directories completely untouched', async () => {
    const outside = path.join(root, 'shared-claude');
    fs.mkdirSync(path.join(outside, 'skills', 'theirs'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'skills', 'theirs', 'SKILL.md'), '# theirs');
    linkDir(outside, path.join(agent.worktreePath!, '.claude'));
    await mineSkill();
    const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() })).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    // Native-input launch preflight catches a symlinked `.claude` root before writeSkills runs,
    // refusing with `native_input_unisolated` and leaving outside directories untouched.
    expect(err).toMatchObject({ code: 'native_input_unisolated' });
    expect(fs.readFileSync(path.join(outside, 'skills', 'theirs', 'SKILL.md'), 'utf-8')).toBe('# theirs');
    expect(fs.existsSync(path.join(outside, 'skills', 'mine'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'skills', SKILLS_MANIFEST))).toBe(false);
    expect(backedUp()).toEqual([]);
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.keptSkills).toEqual(['.claude/skills/theirs']);
    // A clashing folder inside a linked .claude is also refused without moving or deleting it.
    const clash = await user(() => service.createPart({ name: 'Theirs', content: { kind: 'skill', skillName: 'theirs', files: [{ path: 'SKILL.md', content: '# managed' }] } }));
    agent.managed = { version: 1, blocks: [], skills: [clash.id], mcps: [] };
    await expect(user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }))).rejects.toThrow(/link/);
    expect(fs.readFileSync(path.join(outside, 'skills', 'theirs', 'SKILL.md'), 'utf-8')).toBe('# theirs');
  });

  it('never deletes previously listed skills or writes SKILLS_MANIFEST through a symlinked skills directory (#6004)', async () => {
    const outside = path.join(root, 'outside-rm');
    fs.mkdirSync(path.join(outside, 'stale-skill'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'stale-skill', 'SKILL.md'), '# keep me');
    fs.writeFileSync(path.join(outside, SKILLS_MANIFEST), JSON.stringify({ skills: ['stale-skill'] }));
    fs.mkdirSync(path.join(agent.worktreePath!, '.claude'), { recursive: true });
    linkDir(outside, path.join(agent.worktreePath!, '.claude', 'skills'));
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() })).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'skills_path_unsafe' });
    expect(fs.readFileSync(path.join(outside, 'stale-skill', 'SKILL.md'), 'utf-8')).toBe('# keep me');
    expect(JSON.parse(fs.readFileSync(path.join(outside, SKILLS_MANIFEST), 'utf-8'))).toEqual({ skills: ['stale-skill'] });
  });

  it('refuses a symlinked individual skill directory or SKILLS_MANIFEST file inside a real skills folder (#6004)', async () => {
    const outsideDir = path.join(root, 'outside-skill-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'SKILL.md'), '# external');
    const skillsDir = path.join(agent.worktreePath!, '.claude', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    linkDir(outsideDir, path.join(skillsDir, 'mine'));
    await mineSkill();
    const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() })).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'skills_path_unsafe' });
    expect(fs.readFileSync(path.join(outsideDir, 'SKILL.md'), 'utf-8')).toBe('# external');

    // Remove linked skill dir, replace SKILLS_MANIFEST with a symlink pointing to {"skills":["victim"]} (#6004 P1 #5).
    // A symlinked manifest MUST be refused BEFORE any cleanup deletion, leaving victim/ completely intact!
    fs.rmSync(path.join(skillsDir, 'mine'), { recursive: true, force: true });
    fs.mkdirSync(path.join(skillsDir, 'victim'), { recursive: true });
    fs.writeFileSync(path.join(skillsDir, 'victim', 'SKILL.md'), '# do not delete victim');
    const outsideManifest = path.join(root, 'outside-manifest.json');
    fs.writeFileSync(outsideManifest, JSON.stringify({ skills: ['victim'] }));
    try {
      fs.symlinkSync(outsideManifest, path.join(skillsDir, SKILLS_MANIFEST));
    } catch {
      return; // telemetry-exempt: no file symlink privilege on this platform
    }
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    const manifestErr = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() })).catch((e: unknown) => e);
    expect(isManagedStartRefused(manifestErr)).toBe(true);
    expect(manifestErr).toMatchObject({ code: 'skills_path_unsafe' });
    expect(fs.readFileSync(outsideManifest, 'utf-8')).toBe(JSON.stringify({ skills: ['victim'] }));
    expect(fs.readFileSync(path.join(skillsDir, 'victim', 'SKILL.md'), 'utf-8')).toBe('# do not delete victim');
  });

  it('never moves or deletes a symlinked stray folder inside a real skills directory (#6004 P1 #6)', async () => {
    const outsideStray = path.join(root, 'outside-stray');
    fs.mkdirSync(outsideStray, { recursive: true });
    fs.writeFileSync(path.join(outsideStray, 'SKILL.md'), '# outside stray');
    const skillsDir = path.join(agent.worktreePath!, '.claude', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    linkDir(outsideStray, path.join(skillsDir, 'stray-link'));
    await mineSkill();
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }));
    expect(fs.readFileSync(path.join(outsideStray, 'SKILL.md'), 'utf-8')).toBe('# outside stray');
    expect(fs.lstatSync(path.join(skillsDir, 'stray-link')).isSymbolicLink()).toBe(true);
  });

  it('succeeds when a previously delivered skill folder was already deleted from disk (#6004 P2 #11)', async () => {
    await mineSkill();
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }));
    const mineDir = path.join(agent.worktreePath!, '.claude', 'skills', 'mine');
    expect(fs.existsSync(mineDir)).toBe(true);
    // Simulate the user or external tool removing the previously delivered skill directory before next start.
    fs.rmSync(mineDir, { recursive: true, force: true });
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }));
    expect(JSON.parse(fs.readFileSync(path.join(agent.worktreePath!, '.claude', 'skills', SKILLS_MANIFEST), 'utf-8'))).toEqual({ skills: [] });
  });

  it('never deletes victim folders listed by a symlinked manifest in previousSkillsRoots (#6004 P1 #5)', async () => {
    const codex = provider({ configDir: '.codex', skillsDir: 'skills', skillsRoot: '.agents/skills', previousSkillsRoots: ['.codex/skills'], mcpConfigFile: '.codex/config.toml', legacyInstructionsFile: 'AGENTS.md', settingsFormat: 'toml' }, 'codex-cli');
    const prevRoot = path.join(agent.worktreePath!, '.codex', 'skills');
    fs.mkdirSync(path.join(prevRoot, 'victim'), { recursive: true });
    fs.writeFileSync(path.join(prevRoot, 'victim', 'SKILL.md'), '# keep previous victim');
    const outsideManifest = path.join(root, 'prev-outside-manifest.json');
    fs.writeFileSync(outsideManifest, JSON.stringify({ skills: ['victim'] }));
    try {
      fs.symlinkSync(outsideManifest, path.join(prevRoot, SKILLS_MANIFEST));
    } catch {
      return; // telemetry-exempt: no file symlink privilege on this platform
    }
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: codex, backupRoot: backupRoot() }));
    expect(fs.readFileSync(path.join(prevRoot, 'victim', 'SKILL.md'), 'utf-8')).toBe('# keep previous victim');
  });

  it('catches ancestor swap races after file open before writing payload bytes and before removing former skills (#6004 P1 #1)', async () => {
    const wt = agent.worktreePath!;
    const outsideTarget = path.join(root, 'outside-race-target');
    fs.mkdirSync(outsideTarget, { recursive: true });
    fs.writeFileSync(path.join(outsideTarget, 'keep.txt'), 'untouched');
    await mineSkill();
    // NTFS forbids renaming a directory while a child file handle is open, so Part 1's simulated open-handle swap runs on POSIX only.
    if (process.platform !== 'win32') {
      const movedAsideDir = path.join(root, 'moved-skill-dir');
      let openedFilePath = '';
      try {
        _setSkillsDeliveryRaceHooksForTesting({
          afterSkillFileOpen: async (target) => {
            openedFilePath = target;
            const skillDir = path.dirname(target);
            fs.renameSync(skillDir, movedAsideDir);
            linkDir(outsideTarget, skillDir);
          },
        });
        const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() })).catch((e: unknown) => e);
        expect(isManagedStartRefused(err)).toBe(true);
        expect(err).toMatchObject({ code: 'skills_path_unsafe' });
        // Opened file inside moved-aside directory MUST have 0 payload bytes written!
        expect(openedFilePath).toBeTruthy();
        expect(fs.readFileSync(path.join(movedAsideDir, path.basename(openedFilePath)), 'utf-8')).toBe('');
        expect(fs.existsSync(path.join(outsideTarget, 'SKILL.md'))).toBe(false);
      } finally {
        _setSkillsDeliveryRaceHooksForTesting(null);
        fs.rmSync(path.join(wt, '.claude', 'skills', 'mine'), { recursive: true, force: true });
      }
    }

    // Clean initial delivery, then inject a swap right before removing the former skill directory.
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }));
    agent.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    const swappedPrev = path.join(root, 'swapped-prev-skill');
    try {
      _setSkillsDeliveryRaceHooksForTesting({
        beforeSkillDirRemove: async (target) => {
          fs.renameSync(target, swappedPrev);
          linkDir(outsideTarget, target);
        },
      });
      const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() })).catch((e: unknown) => e);
      expect(isManagedStartRefused(err)).toBe(true);
      expect(err).toMatchObject({ code: 'skills_path_unsafe' });
      expect(fs.readFileSync(path.join(outsideTarget, 'keep.txt'), 'utf-8')).toBe('untouched');
    } finally {
      _setSkillsDeliveryRaceHooksForTesting(null);
    }
  });

  it('refuses with ManagedStartRefused when a regular non-symlink file occupies an individual skill folder name (#6004 P2 #7)', async () => {
    const skillsDir = path.join(agent.worktreePath!, '.claude', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    const collidingFile = path.join(skillsDir, 'mine');
    fs.writeFileSync(collidingFile, 'plain file occupying skill name');
    await mineSkill();
    const err = await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() })).catch((e: unknown) => e);
    expect(isManagedStartRefused(err)).toBe(true);
    expect(err).toMatchObject({ code: 'skills_path_unsafe' });
    expect(fs.readFileSync(collidingFile, 'utf-8')).toBe('plain file occupying skill name');
  });

  it('treats a submodule folder as tracked: git lists it with no trailing slash', async () => {
    const wt = agent.worktreePath!;
    git(wt, 'init', '-q');
    fs.mkdirSync(path.join(wt, '.claude', 'skills', 'vendored'), { recursive: true });
    fs.writeFileSync(path.join(wt, '.claude', 'skills', 'vendored', 'SKILL.md'), '# vendored');
    // A gitlink entry, as `git submodule add` records it.
    git(wt, 'update-index', '--add', '--cacheinfo', '160000,0123456789abcdef0123456789abcdef01234567,.claude/skills/vendored');
    await mineSkill();
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }));
    expect(fs.existsSync(path.join(wt, '.claude', 'skills', 'vendored', 'SKILL.md'))).toBe(true);
    expect(backedUp()).toEqual([]);
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.repoSkills).toEqual(['.claude/skills/vendored']);
  });

  it('moves nothing when git fails for a reason other than "not a git repository", logging the code only', async () => {
    const wt = agent.worktreePath!;
    fs.writeFileSync(path.join(wt, '.git'), 'not a gitfile');
    fs.mkdirSync(path.join(wt, '.claude', 'skills', 'maybe-tracked'), { recursive: true });
    await mineSkill();
    vi.mocked(appLog).mockClear();
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }));
    expect(fs.existsSync(path.join(wt, '.claude', 'skills', 'maybe-tracked'))).toBe(true);
    expect(backedUp()).toEqual([]);
    const warned = vi.mocked(appLog).mock.calls.find(([, level, msg]) => level === 'warn' && /git could not list/.test(String(msg)));
    expect(warned?.[3]).toEqual({ meta: { code: '128' } });
    const preview = await user(() => previewManagedSetup({ service, projectPath: project, agent, provider: provider() }));
    expect(preview.keptSkills).toEqual(['.claude/skills/maybe-tracked']);
    expect(preview.keptSkillsReason).toBe('git');
  });

  it('moves nothing when git is missing', async () => {
    fs.mkdirSync(path.join(agent.worktreePath!, '.claude', 'skills', 'maybe-tracked'), { recursive: true });
    await mineSkill();
    const savedPath = process.env.PATH;
    process.env.PATH = '';
    try {
      await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }));
    } finally {
      process.env.PATH = savedPath;
    }
    expect(fs.existsSync(path.join(agent.worktreePath!, '.claude', 'skills', 'maybe-tracked'))).toBe(true);
    expect(backedUp()).toEqual([]);
  });

  it('still moves untracked folders out when the agent folder is not a git checkout', async () => {
    fs.mkdirSync(path.join(agent.worktreePath!, '.claude', 'skills', 'stray'), { recursive: true });
    await mineSkill();
    await user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: provider(), backupRoot: backupRoot() }));
    expect(fs.existsSync(path.join(agent.worktreePath!, '.claude', 'skills', 'stray'))).toBe(false);
    expect(backedUp().some((n) => n.startsWith('stray-'))).toBe(true);
  });
});

describe('the claudeMdExcludes entries Clubhouse adds (D49)', () => {
  const fwd = (p: string) => p.replace(/\\/g, '/');
  const settingsFile = () => path.join(agent.worktreePath!, '.claude', 'settings.local.json');
  const readSettings = () => JSON.parse(fs.readFileSync(settingsFile(), 'utf-8'));
  const manifestFile = () => path.join(agent.worktreePath!, EXCLUDES_MANIFEST);
  const deliver = (p = provider()) => user(() => deliverManagedSetup({ service, projectPath: project, agent, provider: p }));
  /** Clubhouse's entries inside this test's folder; the machine may have CLAUDE.md files above it too. */
  const ours = (entries: string[]) => entries.filter((e) => e.startsWith(fwd(root)));

  beforeEach(() => {
    agent.managed = { version: 1, blocks: [BUILTIN_BLOCK_IDS.identity], skills: [], mcps: [] };
  });

  it('replaces exactly the entries it added at each start and never touches the person\'s', async () => {
    const projectMd = fwd(path.join(project, 'CLAUDE.md'));
    const localMd = fwd(path.join(project, '.clubhouse', 'CLAUDE.local.md'));
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# project');
    fs.writeFileSync(path.join(project, '.clubhouse', 'CLAUDE.local.md'), '# local');
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    // The person excluded the project CLAUDE.md themselves before Clubhouse did.
    fs.writeFileSync(settingsFile(), JSON.stringify({ hooks: { Stop: [] }, claudeMdExcludes: ['/elsewhere/CLAUDE.md', projectMd] }));
    await deliver();
    expect(ours(readSettings().claudeMdExcludes)).toEqual([projectMd, localMd]);
    const manifest = JSON.parse(fs.readFileSync(manifestFile(), 'utf-8'));
    expect(manifest.settingsFile).toBe('.claude/settings.local.json');
    expect(ours(manifest.entries)).toEqual([localMd]);
    // The local file goes away: its entry comes out at the next start, the person's stay.
    fs.rmSync(path.join(project, '.clubhouse', 'CLAUDE.local.md'));
    await deliver();
    expect(readSettings().claudeMdExcludes.slice(0, 2)).toEqual(['/elsewhere/CLAUDE.md', projectMd]);
    expect(ours(readSettings().claudeMdExcludes)).toEqual([projectMd]);
    expect(readSettings().hooks).toEqual({ Stop: [] });
  });

  it('removes its entries and the manifest on unmanage, keeping the rest of the settings', async () => {
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# project');
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify({ hooks: { Stop: [] }, claudeMdExcludes: ['/elsewhere/CLAUDE.md'] }));
    await deliver();
    expect(ours(readSettings().claudeMdExcludes)).toContain(fwd(path.join(project, 'CLAUDE.md')));
    await removeManagedClaudeExcludes(agent.worktreePath!);
    expect(readSettings()).toEqual({ hooks: { Stop: [] }, claudeMdExcludes: ['/elsewhere/CLAUDE.md'] });
    expect(fs.existsSync(manifestFile())).toBe(false);
  });

  it('removes a settings file it created once nothing else is in it', async () => {
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# project');
    await deliver();
    expect(fs.existsSync(settingsFile())).toBe(true);
    await removeManagedClaudeExcludes(agent.worktreePath!);
    expect(fs.existsSync(settingsFile())).toBe(false);
    expect(fs.existsSync(manifestFile())).toBe(false);
  });

  it('keeps a settings file it created once the person adds to it', async () => {
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# project');
    await deliver();
    fs.writeFileSync(settingsFile(), JSON.stringify({ ...readSettings(), model: 'opus' }));
    await removeManagedClaudeExcludes(agent.worktreePath!);
    expect(readSettings()).toEqual({ model: 'opus' });
  });

  it('takes its entries out when the agent starts on a CLI that does not read them', async () => {
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# project');
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify({ claudeMdExcludes: ['/elsewhere/CLAUDE.md'] }));
    await deliver();
    await deliver(provider({ configDir: '.github', mcpConfigFile: '.github/mcp.json', legacyInstructionsFile: 'copilot-instructions.md' }, 'copilot-cli'));
    expect(readSettings()).toEqual({ claudeMdExcludes: ['/elsewhere/CLAUDE.md'] });
    expect(fs.existsSync(manifestFile())).toBe(false);
  });

  it('leaves an unreadable settings file and its manifest alone on unmanage', async () => {
    fs.writeFileSync(path.join(project, 'CLAUDE.md'), '# project');
    await deliver();
    fs.writeFileSync(settingsFile(), '{ broken');
    await removeManagedClaudeExcludes(agent.worktreePath!);
    expect(fs.readFileSync(settingsFile(), 'utf-8')).toBe('{ broken');
    expect(fs.existsSync(manifestFile())).toBe(true);
  });
});

describe('isSameFolder', () => {
  it('compares folders after resolving links', async () => {
    const real = path.join(root, 'home-real');
    const link = path.join(root, 'home-link');
    fs.mkdirSync(real);
    linkDir(real, link);
    expect(await isSameFolder(link, real)).toBe(true);
    expect(await isSameFolder(path.join(real, '.'), real)).toBe(true);
    expect(await isSameFolder(real, project)).toBe(false);
  });

  it('ignores case only on Windows', async () => {
    const a = path.join(root, 'Missing', 'Home');
    const b = path.join(root, 'missing', 'home');
    expect(await isSameFolder(a, b, 'win32')).toBe(true);
    expect(await isSameFolder(a, b, 'linux')).toBe(false);
  });
});


import { withRemoteManagementAuthority } from '../remote-management-authority';
it('refuses later skill and MCP writes when remote restart authority ends after instructions', async () => {
  const { setup } = await user(() => service.setupFromTemplate('builtin-template-developer-no-merge'));
  agent.managed = setup;
  const selected = provider();
  const writeInstructions = selected.writeInstructions;
  let live = true;
  selected.writeInstructions = async (...args) => { await writeInstructions(...args); live = false; };
  const skills = path.join(agent.worktreePath!, '.claude', 'skills');
  fs.mkdirSync(path.join(skills, 'build'), { recursive: true });
  fs.writeFileSync(path.join(skills, 'build', 'SKILL.md'), 'local original');
  await expect(withRemoteManagementAuthority(() => { if (!live) throw new Error('remote revoked'); },
    () => deliverManagedSetup({ service, projectPath: project, agent, provider: selected }))).rejects.toThrow('remote revoked');
  expect(fs.readFileSync(path.join(skills, 'build', 'SKILL.md'), 'utf8')).toBe('local original');
  expect(fs.existsSync(path.join(agent.worktreePath!, '.mcp.json'))).toBe(false);
});

describe('quick plugin route admission (#6004)', () => {
  it.each([{}, { addParts: [BUILTIN_BLOCK_IDS.basics] }, { removeParts: [BUILTIN_BLOCK_IDS.basics] }])('refuses a plugin-bearing quick setup before part modifications: %j', async choice => {
    const working = { blocks: [BUILTIN_BLOCK_IDS.basics], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID], plugins: [
      { id: 'project-plugin', enabled: false, excludedConstituents: ['hook:0'] },
      { id: 'app-plugin', enabled: false, excludedConstituents: [] },
    ] };
    const before = JSON.stringify(working), read = vi.spyOn(service, 'liveEntries');
    await expect(quickRunSetup(service, working, choice)).rejects.toThrow('Managed plugins are unsupported for quick runs');
    expect(read).not.toHaveBeenCalled();
    expect(JSON.stringify(working)).toBe(before);
  });
  it('refuses plugin-bearing templates before even requesting a quick launch setup', async () => {
    const template = await user(() => service.saveTemplate({ name: 'Quick plugin refusal', description: '', setup: { blocks: [], skills: [], mcps: [] }, settings: {} }));
    vi.spyOn(service, 'getTemplate').mockResolvedValueOnce({ ...template, setup: { ...template.setup, plugins: [{ id: 'project-plugin', enabled: false, excludedConstituents: [] }] } });
    const fromTemplate = vi.spyOn(service, 'setupFromTemplate');
    const before = fs.readdirSync(project).sort();
    await expect(quickManagedLaunch({ service, projectPath: project, cwd: project, agentId: 'quick-plugin', agentName: 'quick-plugin', templateId: template.id, addParts: [BUILTIN_BLOCK_IDS.basics] })).rejects.toThrow('Managed plugins are unsupported for quick runs');
    expect(fromTemplate).not.toHaveBeenCalled();
    expect(fs.readdirSync(project).sort()).toEqual(before);
  });
});

describe('runtime preference through resolveLaunchPlan (#5462)', () => {
  afterEach(() => { chatPrefs.enabled = undefined; chatPrefs.providerRuntime = undefined; });

  /** What the Access row says for an agent saved at Auto, by the runtime preferred. */
  const AUTO_ACCESS: Record<string, { chat: string; terminal: string }> = {
    'claude-code': { chat: 'Auto', terminal: 'Auto' },
    'codex-cli': { chat: 'Auto', terminal: 'Auto' },
    'copilot-cli': { chat: 'Auto, starts at Ask first in chat', terminal: 'Auto, starts at Ask first in the terminal' },
    'antigravity-cli': { chat: 'Auto, starts at Ask first in chat', terminal: 'Auto, starts at Auto-accept edits in the terminal' },
  };

  // One test per CLI: every case in it shares the setup built for the test.
  it.each(Object.keys(AUTO_ACCESS))('keeps the plugin target and the access note for every preference on %s', async (id) => {
    const cases = RUNTIME_PREFERENCE_CASES.filter((c) => c.provider === id);
    expect(cases).toHaveLength(24);
    for (const { name, runtimeMode, chatEnabled, providerRuntime, mode, driver } of cases) {
      chatPrefs.enabled = chatEnabled; chatPrefs.providerRuntime = providerRuntime;
      // No driver is registered in this file, so each chat case is also a no-driver one: the preference still stands.
      expect(resolveChatDriver(id, driver), name).toBeUndefined();
      const managed: NonNullable<DurableAgentConfig['managed']> = { version: 1, blocks: [], skills: [], mcps: [] };
      const subject: DurableAgentConfig = { ...agent, orchestrator: id, access: 'auto', freeAgentMode: true, managed, ...(runtimeMode && { runtimeMode }) };
      const cli = provider({}, id);

      const delivered = await resolveManagedSetup(service, managed, subject, { projectPath: project, provider: cli });
      expect(delivered.pluginProjection?.target, name).toMatchObject({ provider: id, runtime: mode });
      // Status resolves without the provider, from the saved CLI.
      const status = await resolveManagedSetup(service, managed, subject);
      expect(status.pluginProjection?.target, name).toMatchObject({ provider: id, runtime: mode });

      const rows = await managedSettingsRows(service, subject, cli, project);
      expect(rows.find((r) => r.key === 'access')?.value, name).toBe(AUTO_ACCESS[id][mode]);
    }
  });
});
