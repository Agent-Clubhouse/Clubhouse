import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { writeAgentsToDisk } from './agent-config-flush';
import { clearAgentConfigCache, readAgents } from './agent-config-store';
import {
  AgentConfigBackupGuardError, agentsBackupPath, agentsConfigPath, agentsFileSignature, deduplicateAgents, hashAgentsFile, isAgentRecord,
  mergeExternalAgents, normalizeHelperFields, readConfigFileIfPresent, validateAgentConfigs,
} from './agents-file';

vi.mock('fs/promises', async (original) => ({ ...await original<typeof import('fs/promises')>() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-config-watch', async (original) => ({
  ...await original<typeof import('./agent-config-watch')>(), ensureConfigWatcher: vi.fn(),
}));

const agent = (id: string, fields: Partial<DurableAgentConfig> = {}): DurableAgentConfig =>
  ({ id, name: 'Agent ' + id, color: 'blue', createdAt: 'today', ...fields });

describe('agent records', () => {
  it('admits only objects with a nonempty string id, even before validating display fields', () => {
    const minimal = { id: 'x' };
    expect([null, 'x', Object.assign([], minimal), {}, { id: 1 }, { id: '' }, minimal].filter(isAgentRecord)).toEqual([minimal]);
  });

  it('reports the first index for repeated ids and preserves the first usable row without mutating input', () => {
    const first = agent('a');
    const duplicate = agent('a', { name: 'Other' });
    const missing = agent('', { name: '', color: '' });
    const rows = [first, duplicate, missing, agent('b'), duplicate];
    const original = structuredClone(rows);
    expect(validateAgentConfigs(rows)).toEqual([
      { agentId: 'a', severity: 'error', issue: 'Duplicate agent ID at indices 0 and 1' },
      { agentId: 'index_2', severity: 'error', issue: 'Missing agent ID' },
      { agentId: 'a', severity: 'error', issue: 'Duplicate agent ID at indices 0 and 4' },
    ]);
    expect(deduplicateAgents(rows)).toEqual({ agents: [first, agent('b')], removed: [duplicate, missing, duplicate] });
    expect(rows).toEqual(original);
  });

  it('distinguishes missing names from ghost names and suspicious worktree paths', () => {
    expect(validateAgentConfigs([
      agent('a', { name: 'durable_12_ab3', worktreePath: 'leaf' }),
      agent('b', { name: 'b', worktreePath: path.join('agents', 'b') }),
      agent('c', { name: '', color: '' }),
    ])).toEqual([
      { agentId: 'a', severity: 'warn', issue: expect.stringContaining('ghost') },
      { agentId: 'a', severity: 'warn', issue: expect.stringContaining('leaf') },
      { agentId: 'b', severity: 'warn', issue: expect.stringContaining('ghost') },
      { agentId: 'c', severity: 'error', issue: expect.stringContaining('name') },
      { agentId: 'c', severity: 'warn', issue: expect.stringContaining('color') },
    ]);
  });

  it('counts each damaged row once and validates handoff proof without discarding valid links', () => {
    const handoff = { how: 'merged', note: '', at: 'today', headSha: 'A'.repeat(40), landingCommit: 'abcdef0' } as const;
    const good = agent('ok', { parentAgentId: 'p', handoff, requestedAccess: 'standard', disposable: true });
    const expected = structuredClone(good);
    const invalid = [{ how: 'claimed' }, { at: '' }, { note: 1 }, { headSha: 'a'.repeat(39) }, { landingCommit: 'abc123' }];
    const bad = invalid.map((fields, i) => Object.assign(agent(String(i)), { handoff: { ...handoff, ...fields } }));
    const malformed = Object.assign(agent('bad'), {
      parentAgentId: '', parentProjectPath: 'other', disposable: false, requestedAccess: 'invalid', pendingTask: 1,
    });
    const self = Object.assign(agent('self'), { parentProjectPath: 'other', parentAgentId: 'self', routing: {} });
    const rows = [agent('p'), good, ...bad, malformed, self];
    expect(normalizeHelperFields(rows)).toBe(invalid.length + 2);
    expect(rows).toStrictEqual([agent('p'), expected, ...invalid.map((_, i) => agent(String(i))), agent('bad'), agent('self')]);
  });

  it('breaks only one link of a cycle and releases live local orphans while retaining history and remote parents', () => {
    const orphan = agent('lost', {
      parentAgentId: 'gone', disposable: true, effort: 'high', requestedAccess: 'standard', pendingTask: 'private',
      handoff: { how: 'pushed', at: 'today', note: '' },
    });
    const history = agent('past', { parentAgentId: 'gone', disposedAt: 'yesterday' });
    const remote = agent('away', { parentAgentId: 'gone', parentProjectPath: 'other' });
    const rows = [orphan, history, remote, agent('a', { parentAgentId: 'b' }), agent('b', { parentAgentId: 'a' })];
    const retained = structuredClone([history, remote]);
    expect(normalizeHelperFields(rows)).toBe(2);
    expect(rows).toStrictEqual([agent('lost'), ...retained, agent('a'), agent('b', { parentAgentId: 'a' })]);
    expect(normalizeHelperFields(rows)).toBe(0);
  });

  it('uses local ordering when disk ids are unchanged and gives disk precedence on concurrent creation', () => {
    const a = agent('a'), b = agent('b');
    expect(mergeExternalAgents([a, b], [b, a], [a, b])).toEqual([b, a]);
    expect(mergeExternalAgents([], [a, b], [agent('b', { name: 'disk' }), a])).toEqual([agent('b', { name: 'disk' }), a]);
  });

  it('applies disk changes only to untouched fields and honors deletion by either writer', () => {
    const base = [agent('a', { icon: 'old' }), agent('b'), agent('c')];
    const local = [agent('a', { name: 'mine', icon: 'old' }), agent('b'), agent('new')];
    const disk = [agent('c', { name: 'changed' }), agent('a', { color: 'red', name: 'theirs' }), agent('disk')];
    expect(mergeExternalAgents(base, local, disk)).toStrictEqual([
      agent('a', { name: 'mine', color: 'red' }), agent('disk'), agent('new'),
    ]);
    expect(local[0].icon).toBe('old');
  });
});

describe('agents.json on disk', () => {
  let project: string;
  let primary: string;
  let backup: string;
  beforeEach(() => {
    project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'agents-file-')));
    primary = path.join(project, '.clubhouse', 'agents.json');
    backup = primary + '.bak';
    fs.mkdirSync(path.dirname(primary));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    clearAgentConfigCache();
    removeTestTempDirSync(project);
  });

  it('publishes the new snapshot before rotating the exact previous bytes', async () => {
    expect(agentsConfigPath(project)).toBe(primary);
    expect(agentsBackupPath(project)).toBe(backup);
    fs.writeFileSync(primary, '[]\n');
    fs.writeFileSync(backup, '[]');
    const rows = [agent('x', { name: 'Café' })];
    const committed: string[] = [];
    await writeAgentsToDisk(project, rows, { committed: () => {
      committed.push(fs.readFileSync(primary, 'utf8'), fs.readFileSync(backup, 'utf8'));
    } });
    expect(committed).toEqual([JSON.stringify(rows, null, 2), '[]']);
    expect(await readConfigFileIfPresent(backup)).toBe('[]\n');
    const bytes = fs.readFileSync(primary);
    const digest = createHash('sha256').update(bytes).digest('hex');
    expect(hashAgentsFile(committed[0])).toBe(digest);
    expect(hashAgentsFile(bytes)).toBe(digest);
    const stat = fs.statSync(primary);
    expect(await agentsFileSignature(project)).toBe(`${stat.ino}:${stat.size}:${stat.mtimeMs}`);
  });

  it('preserves the committed primary and old backup when write authority retires between them', async () => {
    fs.writeFileSync(primary, '[]');
    fs.writeFileSync(backup, '[]\n');
    let retired = false;
    await expect(writeAgentsToDisk(project, [agent('a')], {
      precondition: { prepare: async () => {}, check: () => { if (retired) throw new Error('retired'); } },
      committed: () => { retired = true; },
    })).rejects.toBeInstanceOf(AgentConfigBackupGuardError);
    expect(JSON.parse(fs.readFileSync(primary, 'utf8'))).toEqual([agent('a')]);
    expect(fs.readFileSync(backup, 'utf8')).toBe('[]\n');
    expect(fs.readdirSync(path.dirname(primary)).sort()).toEqual(['agents.json', 'agents.json.bak']);
  });

  it('does not silently replace corrupt execution policy with the backup', async () => {
    fs.writeFileSync(primary, '[{"id":""}]');
    const previous = JSON.stringify([agent('old')]);
    fs.writeFileSync(backup, previous);
    await expect(readAgents(project)).rejects.toThrow(/Cannot verify the saved execution policy/);
    expect(fs.readFileSync(primary, 'utf8')).toBe('[{"id":""}]');
    expect(fs.readFileSync(backup, 'utf8')).toBe(previous);
  });

  it('marks uncertain reads when the existence probe and the read disagree or access is denied', async () => {
    const uncertain = vi.fn();
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    vi.spyOn(fsp, 'access').mockRejectedValueOnce(denied).mockRejectedValueOnce(denied);
    fs.writeFileSync(primary, '[]');
    expect(await readConfigFileIfPresent(primary, uncertain)).toBeNull();
    expect(uncertain).toHaveBeenCalledTimes(1);
    vi.spyOn(fsp, 'readFile').mockRejectedValueOnce(denied).mockRejectedValueOnce({ code: 'ENOENT' });
    expect(await readConfigFileIfPresent(primary, uncertain)).toBeNull();
    expect(uncertain).toHaveBeenCalledTimes(2);
    expect(await readConfigFileIfPresent(primary, uncertain)).toBeNull();
    expect(uncertain).toHaveBeenCalledTimes(3);
    vi.spyOn(fsp, 'stat').mockRejectedValueOnce(denied);
    expect(await agentsFileSignature(project)).toBeNull();
  });

  it('distinguishes true absence from a transient read failure', async () => {
    const uncertain = vi.fn();
    expect(await readConfigFileIfPresent(primary, uncertain)).toBeNull();
    expect(uncertain).not.toHaveBeenCalled();
    expect(await agentsFileSignature(project)).toBe('missing');
    fs.writeFileSync(primary, '[]');
    const error = Object.assign(new Error('locked'), { code: 'EBUSY' });
    vi.spyOn(fsp, 'readFile').mockRejectedValueOnce(error);
    await expect(readConfigFileIfPresent(primary, uncertain)).rejects.toBe(error);
  });
});
