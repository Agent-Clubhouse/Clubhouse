/**
 * A helper's ceiling while its orchestrator is stopped (#6894), through the real
 * launch check, settings resolver, agent records and record file: nothing
 * between the saved agents and the answer is a stand-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const m = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => m.root, getAppPath: () => m.root, getName: () => 'Clubhouse', getVersion: () => '0.0.0', isPackaged: false, on: vi.fn(), once: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { on: vi.fn(), once: vi.fn(), handle: vi.fn(), removeHandler: vi.fn(), removeAllListeners: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: {},
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { accessFromLegacy, legacyLaunchFor, type AccessLevel } from '../../shared/agent-access';
import { codexLevelSettings } from '../../shared/codex-policy-settings';
import { helperExecutionPolicy, type ExecutionPolicy } from '../../shared/execution-policy';
import { lowerFiveLevel } from '../../shared/orchestration-policy';
import type { DurableAgentConfig } from '../../shared/types';
import { capHelperLaunch } from './agent-launch-checks';
import { agentRegistry } from './agent-registry';
import { saveHelperGrant } from './helper-granted-level';
import { resetAllSettingsStoresForTests } from './settings-store';

type Saved = Partial<Record<'access' | 'parentAgentId' | 'disposedAt', string>> & ExecutionPolicy & { freeAgentMode?: boolean };

let project: string;
let agents: Record<string, Saved>;

function writeAgents(): void {
  const records = Object.entries(agents).map(([id, saved]) => ({
    id, name: id, color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', orchestrator: 'codex-cli', ...saved,
  }));
  fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify(records, null, 2));
}

/** What saving `level` in Settings writes. */
const saved = (level: AccessLevel, extra: Saved = {}): Saved => ({ access: level, freeAgentMode: legacyLaunchFor(level).freeAgentMode, ...extra });

function change(id: string, next: Saved): void {
  agents[id] = { ...agents[id], ...next };
  writeAgents();
}

function awake(id: string, level: AccessLevel, policy: ExecutionPolicy = {}): void {
  agentRegistry.register(id, { projectPath: project, orchestrator: 'codex-cli', runtime: 'pty' } as never);
  agentRegistry.setLaunchCap(id, { ...legacyLaunchFor(level), access: level, ...policy });
}

const asleep = (...ids: string[]) => ids.forEach((id) => agentRegistry.untrack(id));

function check(id: string) {
  const helper = { id, ...agents[id] } as unknown as DurableAgentConfig & { parentAgentId: string };
  const own = agents[id].access as AccessLevel;
  const asked = legacyLaunchFor(own);
  return capHelperLaunch(project, id, helper, 'codex-cli', { ...asked }, own).then((capped) => {
    const lowered = capped.freeAgentMode !== asked.freeAgentMode || capped.permissionMode !== asked.permissionMode;
    const at = lowered ? lowerFiveLevel(own, accessFromLegacy(capped.freeAgentMode, capped.permissionMode)) : own;
    return { ...capped, level: lowerFiveLevel(at, capped.ceilingAccess) };
  });
}

/** A start: the check, then what the launch path records once the helper is up. */
async function start(id: string): Promise<AccessLevel> {
  const capped = await check(id);
  if (capped.grant) await saveHelperGrant(id, { ...capped.grant, access: capped.level });
  return capped.level;
}

const level = async (id: string): Promise<AccessLevel> => (await check(id)).level;

/** What a start would ask Codex for: the level, then the helper's own overrides under what it inherits. */
async function codex(id: string) {
  const capped = await check(id);
  const { sandbox, approvalPolicy } = agents[id];
  const own = { ...(sandbox && { sandbox }), ...(approvalPolicy && { approvalPolicy }) };
  return codexLevelSettings(capped.level, helperExecutionPolicy(own, capped.heldPolicy, capped.ceilingAccess));
}

const LOOSE = { sandbox: 'danger-full-access', approvalPolicy: 'never' } as const;
const CLEARED = { sandbox: undefined, approvalPolicy: undefined };
const PLAN = { sandbox: 'read-only', approvalPolicy: 'on-request' };
const ASK = { sandbox: 'workspace-write', approvalPolicy: 'untrusted' };

/** A app restart: nothing running, nothing in memory. */
function restart(): void {
  asleep(...Object.keys(agents));
  resetAllSettingsStoresForTests();
}

/** a → b → c, all at `all`, each started while the one above it ran, then the app restarted. */
async function chain(all: AccessLevel, middle: ExecutionPolicy = {}): Promise<void> {
  agents = { a: saved(all), b: saved(all, { parentAgentId: 'a', ...middle }), c: saved(all, { parentAgentId: 'b' }) };
  writeAgents();
  awake('a', all);
  expect(await start('b')).toBe(all);
  awake('b', all, middle);
  expect(await start('c')).toBe(all);
  restart();
}

describe('a helper\'s ceiling while its orchestrator is stopped (#6894)', () => {
  beforeEach(() => {
    m.root = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-ceiling-'));
    project = path.join(m.root, 'project');
    resetAllSettingsStoresForTests();
  });
  afterEach(() => {
    asleep(...Object.keys(agents));
    fs.rmSync(m.root, { recursive: true, force: true });
  });

  it('Given a helper started under a running orchestrator, when it wakes with the orchestrator asleep, then it keeps its level', async () => {
    agents = { a: saved('auto'), b: saved('auto', { parentAgentId: 'a' }) };
    writeAgents();
    awake('a', 'auto');
    expect(await start('b')).toBe('auto');
    restart();
    expect(await level('b')).toBe('auto');
  });

  it('Given an orchestrator raised from the chat menu, when it sleeps, then its helper keeps no more than its saved level', async () => {
    agents = { a: saved('ask'), b: saved('full_access', { parentAgentId: 'a' }) };
    writeAgents();
    awake('a', 'ask');
    agentRegistry.setUserLaunchAccess('a', { ...legacyLaunchFor('full_access'), access: 'full_access' });
    expect(await start('b')).toBe('full_access');
    restart();
    expect(await level('b')).toBe('ask');
    // Only the saved level was recorded, so raising it later in Settings hands the helper nothing more.
    change('a', saved('full_access'));
    expect(await level('b')).toBe('ask');
  });

  it('Given three levels all asleep, when the top is lowered to Plan, then the third wakes at Plan', async () => {
    await chain('full_access');
    expect(await level('c')).toBe('full_access');
    change('a', saved('plan'));
    expect(await level('c')).toBe('plan');
    expect(await level('b')).toBe('plan');
    change('a', saved('full_access'));
    expect(await level('c')).toBe('full_access');
  });

  it('Given the top running lower and the middle asleep, then the third is held to the top', async () => {
    await chain('full_access');
    change('a', saved('ask'));
    awake('a', 'ask');
    expect(await level('c')).toBe('ask');
  });

  it('Given the top lowered its sandbox, then the third inherits it through the sleeping middle', async () => {
    await chain('auto');
    change('a', { sandbox: 'read-only' });
    expect(await codex('c')).toEqual({ sandbox: 'read-only', approvalPolicy: 'never' });
  });

  /** a with `policy` saved, b started under it while it ran, then the app restarted. */
  async function pair(lead: AccessLevel, policy: ExecutionPolicy, helper: AccessLevel = lead): Promise<void> {
    agents = { a: saved(lead, policy), b: saved(helper, { parentAgentId: 'a' }) };
    writeAgents();
    awake('a', lead, policy);
    await start('b');
    restart();
  }

  it('Given the orchestrator was lowered to Plan and its overrides cleared, then its sleeping helper gets Plan\'s sandbox and approval', async () => {
    await pair('full_access', LOOSE);
    expect(await codex('b')).toEqual(LOOSE);
    change('a', saved('plan', CLEARED));
    expect(await codex('b')).toEqual(PLAN);
    awake('a', 'plan');
    expect(await codex('b')).toEqual(PLAN);
  });

  it('Given that helper has the loose overrides on its own record, then the start is refused, as with the orchestrator awake', async () => {
    await pair('full_access', LOOSE);
    change('b', LOOSE);
    change('a', saved('plan', CLEARED));
    await expect(codex('b')).rejects.toThrow('exceeds its orchestrator');
    awake('a', 'plan');
    await expect(codex('b')).rejects.toThrow('exceeds its orchestrator');
  });

  it('Given an orchestrator that still saves a looser override than its level, then its sleeping helper keeps it', async () => {
    await pair('ask', { approvalPolicy: 'never' });
    expect(await codex('b')).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'never' });
  });

  it('Given an override loosened only after the helper started, then it is not handed to the sleeping helper', async () => {
    await pair('ask', {});
    change('a', { approvalPolicy: 'never' });
    expect(await codex('b')).toEqual(ASK);
  });

  it('Given the middle of a chain has loose overrides and the top is lowered to Plan, then the third gets Plan\'s', async () => {
    await chain('full_access', LOOSE);
    expect(await codex('c')).toEqual(LOOSE);
    change('a', saved('plan'));
    await expect(codex('b')).rejects.toThrow('exceeds its orchestrator');
    expect(await codex('c')).toEqual(PLAN);
    awake('a', 'plan');
    expect(await codex('c')).toEqual(PLAN);
  });

  it.each([
    ['the top is missing', () => { delete agents.a; writeAgents(); }],
    ['the top was deleted', () => change('a', { disposedAt: '2026-06-01T00:00:00.000Z' })],
    ['the records form a loop', () => change('a', { parentAgentId: 'c' })],
    ['the middle has no record under a new top', () => { agents.other = saved('full_access'); change('b', { parentAgentId: 'other' }); }],
  ])('Given %s above a middle with loose overrides, then the third gets Ask first in level, sandbox and approval', async (_what, breakChain) => {
    await chain('full_access', LOOSE);
    breakChain();
    expect(await level('c')).toBe('ask');
    expect(await codex('c')).toEqual(ASK);
  });

  /** a (with `LOOSE` saved) → b, both at Full access, → c at `third`, each started under the one above. */
  async function looseChain(third: AccessLevel): Promise<void> {
    agents = { a: saved('full_access', LOOSE), b: saved('full_access', { parentAgentId: 'a' }), c: saved(third, { parentAgentId: 'b' }) };
    writeAgents();
    awake('a', 'full_access', LOOSE);
    await start('b');
    awake('b', 'full_access', LOOSE);
    await start('c');
    restart();
  }

  it.each(['plan', 'ask', 'auto_edit', 'auto'] as const)('Given the top cleared its overrides, then a %s third helper wakes with that level\'s sandbox and approval', async (third) => {
    await looseChain(third);
    // While the top still saves them they are handed down, asleep as awake.
    expect(await codex('c')).toEqual(LOOSE);
    change('a', CLEARED);
    expect(await codex('c')).toEqual(codexLevelSettings(third));
  });

  it('Given the top cleared its overrides and was lowered to Auto, then a third helper lowered to Plan gets Plan\'s', async () => {
    await looseChain('full_access');
    change('c', saved('plan'));
    change('a', saved('auto', CLEARED));
    expect(await codex('c')).toEqual(PLAN);
  });

  it('Given the top is lowered to where the middle would itself start at Ask first, then the third does too', async () => {
    agents = { a: saved('auto'), b: saved('auto', { parentAgentId: 'a' }), c: saved('auto_edit', { parentAgentId: 'b' }) };
    writeAgents();
    awake('a', 'auto');
    await start('b');
    awake('b', 'auto');
    expect(await start('c')).toBe('auto_edit');
    restart();
    change('a', saved('auto_edit'));
    // An Auto helper under an Auto-accept edits orchestrator starts at Ask first.
    expect(await level('b')).toBe('ask');
    expect(await codex('c')).toEqual(ASK);
  });

  it('Given no record and an orchestrator saved at Plan, then its helper wakes at Plan', async () => {
    agents = { a: saved('plan'), b: saved('full_access', { parentAgentId: 'a' }) };
    writeAgents();
    expect(await level('b')).toBe('plan');
    expect(await codex('b')).toEqual(PLAN);
  });

  it('Given no record and an orchestrator saved with a read-only sandbox, then its helper gets that sandbox', async () => {
    agents = { a: saved('full_access', { sandbox: 'read-only' }), b: saved('full_access', { parentAgentId: 'a' }) };
    writeAgents();
    expect(await codex('b')).toEqual({ sandbox: 'read-only', approvalPolicy: 'untrusted' });
  });

  it('Given the third has no record under the middle, then a top saved at Plan still holds it', async () => {
    await chain('full_access');
    change('a', saved('plan'));
    agents.c2 = saved('full_access', { parentAgentId: 'b' });
    writeAgents();
    expect(await level('c2')).toBe('plan');
  });

  it('Given the orchestrator was deleted, then its helper wakes at Ask first', async () => {
    await pair('full_access', LOOSE);
    change('a', { disposedAt: '2026-06-01T00:00:00.000Z' });
    expect(await codex('b')).toEqual(ASK);
  });

});
