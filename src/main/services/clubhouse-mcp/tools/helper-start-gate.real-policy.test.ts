/**
 * The start gate against the REAL orchestration-policy store and its
 * withAgentLock: agents.json on a temp folder, the real setOrchestrationPolicy
 * writer and getOrchestrationPolicy reader. No app, CLI, git or helper.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

const fixture = vi.hoisted(() => ({ home: '', deny: vi.fn(() => { throw new Error('External operation outside the policy fixture'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: fixture.deny, execSync: fixture.deny, execFile: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('fs', async (original) => { const actual = await original<typeof import('fs')>(); return { ...actual, watch: vi.fn() }; });
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../agent-system', () => ({ isAgentRunning: () => false, killAgent: fixture.deny, resolveOrchestrator: fixture.deny }));
vi.mock('../../settings-audit', async (original) => ({
  ...await original<typeof import('../../settings-audit')>(),
  appendSettingsAudit: vi.fn(async () => undefined), auditChanged: vi.fn(), auditChanges: vi.fn(),
}));

import { getOrchestrationPolicy, setOrchestrationPolicy } from '../../orchestration-policy';
import { clearAgentConfigCache } from '../../agent-config';
import { agentRegistry } from '../../agent-registry';
import { setOrchestrationEnabled, _resetOrchestrationGateForTesting } from '../orchestration-gate';
import { createUnderCurrentPolicy } from './helper-start-gate';

const ID = 'orch_real';
let root: string;

async function writeAgents(control: string, orchestrate = true): Promise<void> {
  await fsp.writeFile(path.join(root, '.clubhouse', 'agents.json'), JSON.stringify([{
    id: ID, name: 'Orch', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', orchestrator: 'claude-code',
    orchestration: { orchestrate, control },
  }]));
}

beforeEach(async () => {
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'start-gate-real-')));
  root = path.join(fixture.home, 'project');
  await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true });
  await fsp.mkdir(path.join(fixture.home, '.clubhouse-dev'), { recursive: true });
  vi.mocked(fs.watch).mockImplementation((() => Object.assign(new EventEmitter(), { close: vi.fn() })) as unknown as typeof fs.watch);
  _resetOrchestrationGateForTesting();
  // A running orchestrator: the real writer keeps the gate open only for a live agent.
  agentRegistry.register(ID, { projectPath: root, orchestrator: 'claude-code', runtime: 'chat' });
  setOrchestrationEnabled(ID, true);
  await writeAgents('hands-off');
});
afterEach(async () => {
  agentRegistry.untrack(ID);
  clearAgentConfigCache();
  await fsp.rm(fixture.home, { recursive: true, force: true });
});

it('reads the real stored setting', async () => {
  expect((await getOrchestrationPolicy(root, ID))?.control).toBe('hands-off');
});

it('a real Ask first write after the decision read: the gate sees it and creates nothing', async () => {
  // The start decided on hands-off...
  expect((await getOrchestrationPolicy(root, ID))?.control).toBe('hands-off');
  // ...then the person's change is written through the real writer and its lock.
  const write = setOrchestrationPolicy(root, ID, { control: 'ask-before-start' });
  const create = vi.fn(async () => 'helper');
  const gated = await createUnderCurrentPolicy(root, ID, undefined, undefined, create);
  expect(await write).toMatchObject({ ok: true });
  expect(gated).toMatchObject({ kind: 'ask' });
  expect(create).not.toHaveBeenCalled();
});

it('a real orchestration-off write after the decision read: the gate refuses and creates nothing', async () => {
  const write = setOrchestrationPolicy(root, ID, { orchestrate: false });
  const create = vi.fn(async () => 'helper');
  const gated = await createUnderCurrentPolicy(root, ID, root, undefined, create);
  expect(await write).toMatchObject({ ok: true });
  expect(gated).toEqual({ kind: 'off' });
  expect(create).not.toHaveBeenCalled();
});

/** A creation held in its preflight, then checking the fence as beginDurableCreation does before its first record. */
function heldCreation() {
  let reached: () => void = () => undefined;
  const atPreflight = new Promise<void>((resolve) => { reached = resolve; });
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const recorded: string[] = [];
  // A caller can pass no fence; the creation then records as before.
  const create = async (fence?: { check(): void }) => { reached(); await gate; fence?.check(); recorded.push('helper'); return 'helper'; };
  return { atPreflight, release: () => release(), recorded, create };
}

it('a real write during a held creation preflight completes, and the creation then refuses with no record', async () => {
  const held = heldCreation();
  const gated = createUnderCurrentPolicy(root, ID, undefined, undefined, held.create);
  await held.atPreflight;
  // The policy lock is free while the creation is stalled: the real writer completes.
  expect(await setOrchestrationPolicy(root, ID, { control: 'ask-before-start' })).toMatchObject({ ok: true });
  expect((await getOrchestrationPolicy(root, ID))?.control).toBe('ask-before-start');
  held.release();
  expect(await gated).toEqual({ kind: 'ask', control: 'ask-before-start' });
  expect(held.recorded).toEqual([]);
});

it('a real orchestration-off write during a held preflight completes; an approved creation then refuses', async () => {
  const held = heldCreation();
  const gated = createUnderCurrentPolicy(root, ID, root, undefined, held.create);
  await held.atPreflight;
  expect(await setOrchestrationPolicy(root, ID, { orchestrate: false })).toMatchObject({ ok: true });
  held.release();
  expect(await gated).toEqual({ kind: 'off' });
  expect(held.recorded).toEqual([]);
});

it('the real registry stopping the orchestrator during a held preflight: no record', async () => {
  const held = heldCreation();
  const gated = createUnderCurrentPolicy(root, ID, undefined, undefined, held.create);
  await held.atPreflight;
  agentRegistry.untrack(ID);
  held.release();
  expect(await gated).toEqual({ kind: 'off' });
  expect(held.recorded).toEqual([]);
});

it('the fence sees a real Ask first write through the stored policy, with no policy lock', async () => {
  // Load the cache, as the start's decision read does.
  expect((await getOrchestrationPolicy(root, ID))?.control).toBe('hands-off');
  const { startAdmissionFence } = await import('./helper-start-gate');
  const write = setOrchestrationPolicy(root, ID, { control: 'ask-everything' });
  // Poll the fence (synchronous, lock-free) until the real write is visible to it.
  await vi.waitFor(() => expect(() => startAdmissionFence(root, ID, undefined).check()).toThrow('admission: ask'), { timeout: 2000, interval: 0 });
  expect(await write).toMatchObject({ ok: true });
});

it('an approved start still runs under a real Ask first setting, and is refused once orchestration is off', async () => {
  await writeAgents('ask-before-start');
  clearAgentConfigCache();
  expect(await createUnderCurrentPolicy(root, ID, root, undefined, async () => 'helper')).toEqual({ kind: 'created', value: 'helper' });
  setOrchestrationEnabled(ID, false);
  const create = vi.fn(async () => 'helper');
  expect(await createUnderCurrentPolicy(root, ID, root, undefined, create)).toEqual({ kind: 'off' });
  expect(create).not.toHaveBeenCalled();
});

it('control: steady hands-off creates exactly once', async () => {
  const create = vi.fn(async () => 'helper');
  expect(await createUnderCurrentPolicy(root, ID, undefined, undefined, create)).toEqual({ kind: 'created', value: 'helper' });
  expect(create).toHaveBeenCalledTimes(1);
  expect(fixture.deny).not.toHaveBeenCalled();
});
