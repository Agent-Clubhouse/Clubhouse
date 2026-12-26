import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import {
  agentIdOwners, copyIconsForReassignedAgents, generateDurableId, isSameProject,
  projectIdentity, projectKey, reassignForeignAgentIds, syncAgentIdClaims,
} from './agent-ids';

const io = vi.hoisted(() => ({
  stat: vi.fn(), copyFile: vi.fn(), randomBytes: vi.fn(), iconsDir: vi.fn(async () => 'icons'),
}));
vi.mock('fs/promises', () => ({ stat: io.stat, copyFile: io.copyFile }));
vi.mock('crypto', () => ({ randomBytes: io.randomBytes }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-icon-files', () => ({ getAgentIconsDir: io.iconsDir }));

function agent(id: string, fields: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return { id, name: 'agent-' + id, color: 'blue', createdAt: '2025-01-01', ...fields };
}

afterEach(() => {
  agentIdOwners.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('project identity', () => {
  it('keeps device and full-width file ids even above Number.MAX_SAFE_INTEGER', async () => {
    io.stat.mockResolvedValueOnce({ dev: 42n, ino: 9007199254740993n });
    expect(await projectIdentity('repo')).toBe('ino:42:9007199254740993');
    expect(io.stat).toHaveBeenCalledWith('repo', { bigint: true });
  });

  it('matches aliases by directory identity and distinguishes different devices', async () => {
    io.stat.mockResolvedValue({ dev: 1n, ino: 2n });
    expect(await isSameProject('repo', 'alias')).toBe(true);
    io.stat.mockResolvedValueOnce({ dev: 3n, ino: 2n });
    expect(await isSameProject('repo', 'other')).toBe(false);
  });

  it('recognizes normalized spellings without stat', async () => {
    expect(await isSameProject('repo', 'repo/../repo')).toBe(true);
    expect(io.stat).not.toHaveBeenCalled();
  });

  it('uses a path instead of treating all zero-inode directories as one project', async () => {
    io.stat.mockResolvedValue({ dev: 2n, ino: 0n });
    expect(await projectIdentity('one')).toBe(`path:${path.resolve('one')}`);
    expect(await isSameProject('one', 'two')).toBe(false);
  });

  it.each(['win32', 'linux'])('folds path case only on Windows when stat fails on %s', async platform => {
    vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
    io.stat.mockRejectedValue(new Error('missing'));
    const key = `path:${path.resolve('MixedCase')}`;
    expect(await projectKey('MixedCase')).toBe(platform === 'win32' ? key.toLowerCase() : key);
  });
});

describe('durable IDs', () => {
  it('combines milliseconds with eight random bytes as padded lower-case hex', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1234567890123);
    io.randomBytes.mockReturnValue(Buffer.from('00010203faecbdff', 'hex'));
    expect(generateDurableId()).toBe('durable_1234567890123_00010203faecbdff');
    expect(io.randomBytes).toHaveBeenCalledWith(8);
  });

  it('drops stale claims only for the syncing project and never steals another owner', () => {
    syncAgentIdClaims('one', [agent('gone'), agent('stay')]);
    syncAgentIdClaims('two', [agent('taken'), agent('other')]);
    syncAgentIdClaims('one', [agent('stay'), agent('new'), agent('taken')]);
    expect(Object.fromEntries(agentIdOwners)).toEqual({ stay: 'one', new: 'one', taken: 'two', other: 'two' });
  });

  it('returns null for owned and unclaimed ids without claiming them on the fast path', () => {
    agentIdOwners.set('mine', 'here');
    expect(reassignForeignAgentIds('repo', 'here', [agent('mine'), agent('free')])).toBeNull();
    expect(agentIdOwners.has('free')).toBe(false);
    expect(io.randomBytes).not.toHaveBeenCalled();
  });

  it('retries ids in the input, in another project, and just issued for a sibling', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1234);
    const id = (byte: number) => `durable_1234_${Buffer.alloc(8, byte).toString('hex')}`;
    for (const byte of [1, 2, 3, 3, 4]) io.randomBytes.mockReturnValueOnce(Buffer.alloc(8, byte));
    syncAgentIdClaims('there', [agent('one'), agent('two'), agent(id(2))]);
    const unchanged = agent(id(1));
    const result = reassignForeignAgentIds('repo', 'here', [agent('one'), unchanged, agent('two')])!;
    expect(result.agents.map(a => a.id)).toEqual([id(3), id(1), id(4)]);
    expect(result.agents[1]).toBe(unchanged);
    expect(result.reassigned.map(r => r.oldId)).toEqual(['one', 'two']);
    expect(agentIdOwners.get(id(2))).toBe('there');
    expect(agentIdOwners.get(id(3))).toBe('here');
    expect(agentIdOwners.get(id(4))).toBe('here');
  });

  it('copies a foreign parent and relinks only its local helpers without changing the inputs', () => {
    agentIdOwners.set('parent', 'there');
    io.randomBytes.mockReturnValueOnce(Buffer.alloc(8, 1));
    const parent = agent('parent', { icon: 'original.jpg' });
    const helper = agent('child', { parentAgentId: 'parent' });
    const remote = agent('remote', { parentAgentId: 'parent', parentProjectPath: 'elsewhere' });
    const result = reassignForeignAgentIds('repo', 'here', [helper, remote, parent])!;
    const [local, other, copy] = result.agents;
    expect(copy.id).not.toBe('parent');
    expect(copy).toEqual({ ...parent, id: copy.id });
    expect(result.reassigned).toEqual([{ agent: copy, oldId: 'parent' }]);
    expect(local).toEqual({ ...helper, parentAgentId: copy.id });
    expect(other).toBe(remote);
    expect(helper.parentAgentId).toBe('parent');
    expect(parent.id).toBe('parent');
    expect(agentIdOwners.get('parent')).toBe('there');
    expect(agentIdOwners.get(copy.id)).toBe('here');
  });
});

it('copies icons under the new id, preserving the extension and defaulting to PNG', async () => {
  const first = agent('new', { icon: 'previous.large.webp' });
  const second = agent('next', { icon: 'previous' });
  expect(await copyIconsForReassignedAgents([{ agent: first }, { agent: second }])).toBe(true);
  expect(io.copyFile.mock.calls).toEqual([
    [path.join('icons', 'previous.large.webp'), path.join('icons', 'new.webp')],
    [path.join('icons', 'previous'), path.join('icons', 'next.png')],
  ]);
  expect([first.icon, second.icon]).toEqual(['new.webp', 'next.png']);
});

it('skips iconless agents and reports no change when copying fails', async () => {
  const missing = agent('new', { icon: 'gone.png' });
  io.copyFile.mockRejectedValue(new Error('missing'));
  expect(await copyIconsForReassignedAgents([{ agent: agent('plain') }, { agent: missing }])).toBe(false);
  expect(io.iconsDir).toHaveBeenCalledTimes(1);
  expect(missing.icon).toBe('gone.png');
});

it('continues copying the remaining icons after a failure', async () => {
  io.copyFile.mockRejectedValueOnce(new Error('missing'));
  const agents = [agent('first', { icon: 'old.png' }), agent('second', { icon: 'ok.jpg' })];
  expect(await copyIconsForReassignedAgents(agents.map(agent => ({ agent })))).toBe(true);
  expect(agents.map(a => a.icon)).toEqual(['old.png', 'second.jpg']);
});
