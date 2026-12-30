import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { DurableAgentConfig } from '../../shared/types';
import { agentFolderIdentity, agentFolderKind } from './agent-folder-review';
import { getWorktreeStatus, removeAgentWorktree, assertAgentFolderRemovalReady } from './agent-worktree-removal';
import { clearAgentConfigCache } from './agent-config-store';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => root }, shell: { trashItem: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>() }));
vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>() }));

let root = '';
let folder: string;
let agent: DurableAgentConfig;
const refusal = 'The agent folder could not be checked. Check folder access and try again, or choose Leave files.';

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plain-status-')));
  folder = path.join(root, '.clubhouse', 'agents', 'helper');
  fs.mkdirSync(folder, { recursive: true });
  agent = { id: 'helper', name: 'Helper', createdAt: '', color: 'blue', branch: 'helper/standby', worktreePath: folder };
  fs.writeFileSync(path.join(root, '.clubhouse', 'agents.json'), JSON.stringify([agent]));
});

afterEach(() => {
  vi.restoreAllMocks();
  clearAgentConfigCache();
  if (root) removeTestTempDirSync(root);
  root = '';
});

describe('agent folder inspection at the status and removal boundaries', () => {
  it('does not pass native storage errors or their paths to callers', async () => {
    const failure = Object.assign(new Error('EACCES ' + folder), { code: 'EACCES', path: folder });
    const stat = vi.spyOn(fs, 'lstatSync');
    stat.mockImplementationOnce(() => { throw failure; });
    await expect(agentFolderKind(root, agent)).rejects.toHaveProperty('message', refusal);
    stat.mockImplementationOnce(() => { throw failure; });
    expect(() => agentFolderIdentity(folder)).toThrow(refusal);
    stat.mockRestore();
    expect(fs.existsSync(folder)).toBe(true);
  });

  it('refuses a failed Git entry inspection without treating the folder as absent or clean', async () => {
    const failure = new Error('could not inspect ' + path.join(folder, '.git'));
    const stat = vi.spyOn(fsp, 'lstat').mockRejectedValue(failure);
    const status = await getWorktreeStatus(root, agent.id);
    expect(status).toMatchObject({ isValid: true, checkError: 'could not inspect its folder: ' + refusal });
    expect(JSON.stringify(status)).not.toContain(root);
    await expect(assertAgentFolderRemovalReady(root, agent)).rejects.toHaveProperty('message', refusal);
    await expect(removeAgentWorktree(root, agent)).rejects.toHaveProperty('message', refusal);
    stat.mockRestore();
    expect(fs.existsSync(folder)).toBe(true);
  });

  it('keeps the exact names on disk even when two status labels shorten to the same text', async () => {
    const names = ['one', 'two'].map(suffix => 'notes\u202E\u2028' + 'a'.repeat(88) + suffix);
    for (const name of names) fs.writeFileSync(path.join(folder, name), name);
    const status = await getWorktreeStatus(root, agent.id);
    expect(status.plainFolder).toBe(true);
    expect(status.uncommittedFiles).toHaveLength(2);
    const display = 'notes\uFFFD\uFFFD' + 'a'.repeat(72) + '…';
    for (const file of status.uncommittedFiles) expect(file).toEqual({ path: display, status: '??', staged: false });
    expect(status.checkError).toContain(JSON.stringify(display));
    await expect(assertAgentFolderRemovalReady(root, agent)).rejects.toThrow('would be lost');
    for (const name of names) expect(fs.readFileSync(path.join(folder, name), 'utf8')).toBe(name);
  });
});
