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

import { legacyLaunchFor, type AccessLevel } from '../../shared/agent-access';
import type { ExecutionPolicy } from '../../shared/execution-policy';
import { lowerFiveLevel } from '../../shared/orchestration-policy';
import type { DurableAgentConfig } from '../../shared/types';
import { capHelperLaunch } from './agent-launch-checks';
import { agentRegistry } from './agent-registry';
import { saveHelperGrant } from './helper-granted-level';
import { resetAllSettingsStoresForTests } from './settings-store';

type Saved = Partial<Record<'access' | 'parentAgentId' | 'sandbox' | 'approvalPolicy', string>> & { freeAgentMode?: boolean };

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
  return capHelperLaunch(project, id, helper, 'codex-cli', { ...legacyLaunchFor(own), access: own })
    .then((capped) => ({ ...capped, level: lowerFiveLevel(own, capped.ceilingAccess) }));
}

/** A start: the check, then what the launch path records once the helper is up. */
async function start(id: string): Promise<AccessLevel> {
  const capped = await check(id);
  if (capped.grant) await saveHelperGrant(id, { ...capped.grant, access: capped.level });
  return capped.level;
}

const level = async (id: string): Promise<AccessLevel> => (await check(id)).level;

/** A app restart: nothing running, nothing in memory. */
function restart(): void {
  asleep(...Object.keys(agents));
  resetAllSettingsStoresForTests();
}

/** a → b → c, all at `all`, each started while the one above it ran, then the app restarted. */
async function chain(all: AccessLevel): Promise<void> {
  agents = { a: saved(all), b: saved(all, { parentAgentId: 'a' }), c: saved(all, { parentAgentId: 'b' }) };
  writeAgents();
  awake('a', all);
  expect(await start('b')).toBe(all);
  awake('b', all);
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
    expect((await check('c')).heldPolicy).toEqual({ sandbox: 'read-only' });
  });

  it('Given the middle has no record under the top, then the third gets Ask first', async () => {
    await chain('full_access');
    agents.other = saved('full_access');
    change('b', { parentAgentId: 'other' });
    expect(await level('c')).toBe('ask');
  });

  it('Given the top is gone, then the third gets Ask first', async () => {
    await chain('full_access');
    delete agents.a;
    writeAgents();
    expect(await level('c')).toBe('ask');
  });

  it('Given records that form a loop, then it gets Ask first', async () => {
    await chain('full_access');
    change('a', { parentAgentId: 'c' });
    expect(await level('c')).toBe('ask');
  });
});
