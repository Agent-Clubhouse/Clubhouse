import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { heldAgentIdentityKey, readHeldAgentIdentity } from './held-agent-identity';
let root: string, primary: string;
const config = { id: 'recipient', name: 'Recipient', createdAt: 'original', worktreePath: '/original/worktree' };
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), 'held-agent-identity-')); await fs.mkdir(path.join(root, '.clubhouse')); primary = path.join(root, '.clubhouse', 'agents.json'); await fs.writeFile(primary, JSON.stringify([config])); });
afterEach(async () => { await removeTestTempDir(root); });
describe('held sender and recipient primary identity', () => {
  it('keeps identity compact and permits ordinary large nonidentity edits without a remote-only size cap', async () => {
    const original = readHeldAgentIdentity(root, config.id)!;
    expect(original.identity).toMatch(/^[a-f0-9]{64}$/);
    expect(original.identity).toBe(heldAgentIdentityKey(config));
    await fs.writeFile(primary + '.next', JSON.stringify([{ ...config, mission: 'x'.repeat(9 * 1024 * 1024) }]));
    await fs.rename(primary + '.next', primary);
    expect(readHeldAgentIdentity(root, config.id)).toEqual(original);
  });
  it.each(['createdAt', 'worktreePath'] as const)('observes a changed %s without a watcher or cache', async field => {
    const original = readHeldAgentIdentity(root, config.id)!;
    await fs.writeFile(primary, JSON.stringify([{ ...config, [field]: 'replacement' }]));
    expect(readHeldAgentIdentity(root, config.id)?.identity).not.toBe(original.identity);
  });
  it('refuses removal and disposal, and binds the original project namespace', async () => {
    const original = readHeldAgentIdentity(root, config.id)!;
    await fs.writeFile(primary, '[]'); expect(readHeldAgentIdentity(root, config.id)).toBeNull();
    await fs.writeFile(primary, JSON.stringify([{ ...config, disposedAt: 'disposed' }])); expect(readHeldAgentIdentity(root, config.id)).toBeNull();
    const old = root + '-original';
    await fs.rename(root, old);
    try {
      await fs.mkdir(path.dirname(primary), { recursive: true }); await fs.writeFile(primary, JSON.stringify([config]));
      expect(readHeldAgentIdentity(root, config.id)?.namespace).not.toBe(original.namespace);
    } finally { await fs.rm(old, { recursive: true, force: true }); }
  });
  it('never repairs a bad primary or falls back to its valid backup', async () => {
    await fs.copyFile(primary, primary + '.bak'); const backup = await fs.readFile(primary + '.bak', 'utf8');
    await fs.writeFile(primary, '{broken'); expect(() => readHeldAgentIdentity(root, config.id)).toThrow();
    expect(await fs.readFile(primary, 'utf8')).toBe('{broken'); expect(await fs.readFile(primary + '.bak', 'utf8')).toBe(backup);
    await fs.rm(primary); expect(() => readHeldAgentIdentity(root, config.id)).toThrow(); await expect(fs.access(primary)).rejects.toThrow();
  });
});
