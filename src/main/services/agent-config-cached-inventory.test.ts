/** Actual cache entry/reader, with inert in-memory disk and no native agent effects. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import * as fsp from 'fs/promises';
import { watch } from 'fs';
import {
  CACHED_DURABLE_CONFIGS_MAX_AGENTS, CACHED_DURABLE_CONFIGS_MAX_BYTES,
  clearAgentConfigCache, flushAllAgentConfigs, peekCachedDurableConfigs,
  peekDurableConfigsChecked, updateDurableConfig,
} from './agent-config';

const files = new Map<string, string>();
const project = path.resolve('inert-cache-inventory-project');
const config = path.join(project, '.clubhouse', 'agents.json');
const row = (index = 0) => ({ id: `agent-${index}`, name: `Agent ${index}`, color: 'blue', createdAt: 'original', permissions: { allow: ['original'] } });
vi.mock('fs', async () => ({
  promises: await import('fs/promises'), watch: vi.fn(() => ({ on: vi.fn().mockReturnThis(), close: vi.fn() })) }));
vi.mock('fs/promises', async () => {
  const { withAtomicFsPromises } = await import('../../../test/atomic-fs-mock');
  return withAtomicFsPromises({
    readFile: vi.fn(async file => { const value = files.get(String(file)); if (value === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return value; }),
    writeFile: vi.fn(async (file, data) => { files.set(String(file), String(data)); }),
    rename: vi.fn(async (from, to) => { files.set(String(to), files.get(String(from))!); files.delete(String(from)); }),
    stat: vi.fn(async file => ({ dev: 1, ino: String(file), isDirectory: () => true })),
    mkdir: vi.fn(async () => {}), appendFile: vi.fn(async () => {}), copyFile: vi.fn(async () => {}), rm: vi.fn(async () => {}), readdir: vi.fn(async () => []),
  });
});
vi.mock('child_process', () => ({ execFile: vi.fn((_file, _args, _options, callback) => { callback(null, ''); return {}; }) }));
vi.mock('./free-agent-settings');
vi.mock('./fs-utils', () => ({ pathExists: vi.fn(async file => files.has(String(file))) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: vi.fn(async () => false) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn() }));
vi.mock('./agent-settings-service', () => ({ applyAgentDefaults: vi.fn(async () => {}), readProjectAgentDefaults: vi.fn(async () => ({})) }));

async function load(rows = [row()]) {
  files.set(config, JSON.stringify(rows));
  // Existing no-op writer read warms the actual cache; this is fixture setup, not part of the peek.
  await updateDurableConfig(project, 'not-present', {});
  vi.clearAllMocks();
}
function loaded() {
  const snapshot = peekCachedDurableConfigs(project);
  expect(snapshot.state).toBe('loaded');
  if (snapshot.state !== 'loaded') throw new Error('Expected loaded fixture');
  return snapshot;
}
function expectNoIo() {
  for (const fn of [fsp.readFile, fsp.writeFile, fsp.rename, fsp.stat, fsp.mkdir, fsp.appendFile, fsp.copyFile, fsp.rm, fsp.readdir, watch]) expect(fn).not.toHaveBeenCalled();
}
beforeEach(() => { clearAgentConfigCache(); files.clear(); vi.clearAllMocks(); });
afterEach(async () => { await flushAllAgentConfigs(); clearAgentConfigCache(); vi.restoreAllMocks(); });

it('distinguishes unloaded from loaded-empty without loading, recovering, watching or writing', async () => {
  files.set(config, JSON.stringify([row()]));
  const unloaded = peekCachedDurableConfigs(project);
  expect(unloaded.state).toBe('unloaded');
  if (unloaded.state !== 'unloaded') throw new Error('Expected unloaded fixture');
  expect(unloaded.current()).toBe(true); expectNoIo();
  await load([]);
  const empty = loaded();
  expect(empty.agents).toEqual([]); expect(empty.current()).toBe(true);
  expect(unloaded.current()).toBe(false); expectNoIo();
});

it('returns deeply detached rows and performs no I/O in snapshot or currentness checks', async () => {
  await load();
  const snapshot = loaded();
  (snapshot.agents[0] as unknown as ReturnType<typeof row>).permissions.allow.push('caller-only');
  (snapshot.agents[0] as unknown as ReturnType<typeof row>).name = 'Caller changed';
  expect(loaded().agents).toEqual([row()]);
  expect(snapshot.current()).toBe(true); expectNoIo();
});

it('retires the original entry witness across clear/reload with identical contents', async () => {
  await load(); const original = loaded();
  clearAgentConfigCache(project); await load();
  expect(original.current()).toBe(false); expect(loaded().current()).toBe(true); expectNoIo();
});

it('retires an unloaded witness even after a load/clear returns to unloaded', async () => {
  const original = peekCachedDurableConfigs(project);
  if (original.state !== 'unloaded') throw new Error('Expected unloaded fixture');
  await load([]); clearAgentConfigCache(project); vi.clearAllMocks();
  expect(original.current()).toBe(false); expect(peekCachedDurableConfigs(project).state).toBe('unloaded'); expectNoIo();
});

it('retires on a normal writer revision, even when the row value is restored', async () => {
  await load(); const original = loaded();
  await updateDurableConfig(project, 'agent-0', { lastSessionId: 'changed' });
  await updateDurableConfig(project, 'agent-0', { lastSessionId: null });
  vi.clearAllMocks();
  expect(original.current()).toBe(false); expectNoIo();
});

it('detects in-place content drift and never resurrects a witness after it reports retirement', async () => {
  await load(); const original = loaded();
  const actual = await peekDurableConfigsChecked(project);
  const mutable = actual.agents[0] as unknown as ReturnType<typeof row>;
  mutable.permissions.allow.push('changed-without-revision'); vi.clearAllMocks();
  expect(original.current()).toBe(false);
  mutable.permissions.allow.pop();
  expect(original.current()).toBe(false); expect(loaded().agents).toEqual([row()]); expectNoIo();
});

it('admits exactly the named 5,000-row ceiling with a complete detached snapshot', async () => {
  expect(CACHED_DURABLE_CONFIGS_MAX_AGENTS).toBe(5_000);
  await load(Array.from({ length: CACHED_DURABLE_CONFIGS_MAX_AGENTS }, (_, index) => row(index)));
  const snapshot = loaded();
  expect(snapshot.agents).toHaveLength(5_000); expect(snapshot.agents.at(-1)?.id).toBe('agent-4999');
  expect(snapshot.current()).toBe(true); expectNoIo();
});

it('refuses 5,001 rows before deep copy and returns no partial rows', async () => {
  await load(Array.from({ length: CACHED_DURABLE_CONFIGS_MAX_AGENTS + 1 }, (_, index) => row(index)));
  const clone = vi.spyOn(globalThis, 'structuredClone');
  expect(peekCachedDurableConfigs(project)).toEqual({ state: 'too_large' });
  expect(clone).not.toHaveBeenCalled(); expectNoIo();
});

it('refuses oversized metadata before copying any rows', async () => {
  await load([{ ...row(), name: 'x'.repeat(CACHED_DURABLE_CONFIGS_MAX_BYTES) }]);
  const clone = vi.spyOn(globalThis, 'structuredClone');
  expect(peekCachedDurableConfigs(project)).toEqual({ state: 'too_large' });
  expect(clone).not.toHaveBeenCalled(); expectNoIo();
});

it.each(['relative-project', 'relative/../project', `${project}\0suffix`])('rejects an invalid cache scope without I/O: %s', scope => {
  expect(() => peekCachedDurableConfigs(scope)).toThrow('Invalid registered cache scope'); expectNoIo();
});
