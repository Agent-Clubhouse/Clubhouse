import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(async () => {}), projectAuditTarget: (value: string) => value }));
import { previewProjectReset, resetProjectDirectory } from './project-reset';
const roots: string[] = [];
async function fixture() { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-reset-')); roots.push(root); await fs.mkdir(path.join(root, '.clubhouse')); return { id: 'project', name: 'Example', path: root }; }
afterEach(async () => { for (const root of roots.splice(0)) await removeTestTempDir(root); });
describe('shared local/remote project reset', () => {
  it('previews without changing bytes and deletes only .clubhouse', async () => {
    const project = await fixture(); await fs.writeFile(path.join(project.path, '.clubhouse', 'agents.json'), 'agent records'); await fs.writeFile(path.join(project.path, 'source.txt'), 'keep');
    const before = await previewProjectReset(project);
    expect(before.files).toEqual(['agents.json']); expect(before.totalFiles).toBe(1);
    expect(await fs.readFile(path.join(project.path, '.clubhouse', 'agents.json'), 'utf8')).toBe('agent records');
    expect((await previewProjectReset(project)).digest).toBe(before.digest);
    await fs.writeFile(path.join(project.path, '.clubhouse', 'new-file'), 'new work');
    expect((await previewProjectReset(project)).digest).not.toBe(before.digest);
    await resetProjectDirectory(project.path);
    expect(await fs.readFile(path.join(project.path, 'source.txt'), 'utf8')).toBe('keep');
    expect((await previewProjectReset(project)).exists).toBe(false);
  });
  it('lists symlinks without following or deleting their targets', async () => {
    const project = await fixture(); const target = await fs.mkdtemp(path.join(os.tmpdir(), 'reset-outside-')); roots.push(target);
    await fs.writeFile(path.join(target, 'precious'), 'keep outside');
    await fs.symlink(target, path.join(project.path, '.clubhouse', 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    expect((await previewProjectReset(project)).files).toEqual(['link']);
    await resetProjectDirectory(project.path); expect(await fs.readFile(path.join(target, 'precious'), 'utf8')).toBe('keep outside');
  });
  it('rechecks precondition before calling onDeleteStarted and deletes only when precondition passes', async () => {
    const project = await fixture();
    await fs.writeFile(path.join(project.path, '.clubhouse', 'agents.json'), 'keep');
    const started = vi.fn();
    let checks = 0;
    await expect(resetProjectDirectory(project.path, () => {
      checks += 1;
      if (checks === 2) throw new Error('revoked');
    }, started)).rejects.toThrow('revoked');
    expect(started).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(project.path, '.clubhouse', 'agents.json'), 'utf8')).toBe('keep');

    await resetProjectDirectory(project.path, () => {}, started);
    expect(started).toHaveBeenCalledTimes(1);
    expect((await previewProjectReset(project)).exists).toBe(false);
  });
});
