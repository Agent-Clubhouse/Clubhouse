import { removeTestTempDir } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
const f = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => f.root } }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(async () => {}) }));
vi.mock('../telemetry/persist', () => ({
  persist: { timed: (_kind: string, fn: () => unknown) => fn(), recovery: vi.fn() },
}));
import {
  htmlScopeHash,
  htmlRememberedChoice,
  listHtmlPreviewPermissions,
  onHtmlPermissionRevoked,
  rememberHtmlPreview,
  revokeHtmlPreviewPermission,
} from './html-preview-permissions';
import { resetAllSettingsStoresForTests } from './settings-store';
import { auditChanged } from './settings-audit';
const scope = {
  fileKey: htmlScopeHash(['host', 'project', '/private/report.html']),
  fileLabel: 'report.html',
  projectKey: htmlScopeHash(['host', 'project']),
  projectLabel: 'Project',
};
beforeEach(async () => {
  f.root = await fs.mkdtemp(path.join(os.tmpdir(), 'html-permissions-test-'));
  resetAllSettingsStoresForTests();
});
afterEach(async () => {
  await removeTestTempDir(f.root);
});
it.each(['missing', 'corrupt', 'backup-only'])(
  'passively fails closed on %s without recovery or marker writes',
  async (kind) => {
    if (kind === 'corrupt') await fs.writeFile(path.join(f.root, 'html-preview-settings.json'), '{');
    if (kind === 'backup-only')
      await fs.writeFile(
        path.join(f.root, 'html-preview-settings.json.bak'),
        JSON.stringify({ version: 1, choices: [{ scope: 'file', key: scope.fileKey }] }),
      );
    const before = await fs.readdir(f.root);
    expect(htmlRememberedChoice(scope)).toBeUndefined();
    expect(listHtmlPreviewPermissions().choices).toEqual([]);
    expect(await fs.readdir(f.root)).toEqual(before);
    expect(auditChanged).not.toHaveBeenCalled();
  },
);
it('stores only a human-chosen identity hash and revokes with a live-view invalidation', async () => {
  const id = await rememberHtmlPreview(scope, 'file');
  expect(htmlRememberedChoice(scope)).toBe(id);
  expect(
    htmlRememberedChoice({ ...scope, fileKey: htmlScopeHash(['other-host', 'project', '/private/report.html']) }),
  ).toBeUndefined();
  expect(listHtmlPreviewPermissions().choices).toEqual([
    { id, scope: 'file', label: 'report.html', createdAt: expect.any(Number) },
  ]);
  const raw = await fs.readFile(path.join(f.root, 'html-preview-settings.json'), 'utf8');
  expect(raw).not.toContain('/private');
  expect(raw).toContain(scope.fileKey);
  const revoked = vi.fn(),
    off = onHtmlPermissionRevoked(revoked);
  await revokeHtmlPreviewPermission(id);
  off();
  expect(revoked).toHaveBeenCalledWith(id);
  expect(htmlRememberedChoice(scope)).toBeUndefined();
  expect(auditChanged).toHaveBeenCalledWith('app', 'html_preview');
  expect(JSON.stringify(vi.mocked(auditChanged).mock.calls)).not.toContain('/private');
});
it('serializes concurrent file/project choices without losing either and never grants unknown project identities', async () => {
  await Promise.all([rememberHtmlPreview(scope, 'file'), rememberHtmlPreview(scope, 'project')]);
  expect(listHtmlPreviewPermissions().choices).toHaveLength(2);
  await expect(rememberHtmlPreview({ fileLabel: 'unknown' }, 'project')).rejects.toThrow('identity');
});

it.each(['null', 'true', '42', '"text"', '[]'])(
  'treats non-object settings %s as unreadable without writes',
  async (raw) => {
    const file = path.join(f.root, 'html-preview-settings.json');
    await fs.writeFile(file, raw);
    expect(htmlRememberedChoice(scope)).toBeUndefined();
    expect(listHtmlPreviewPermissions()).toEqual({ choices: [], unavailable: true });
    await expect(rememberHtmlPreview(scope, 'file')).rejects.toThrow('unreadable');
    expect(await fs.readFile(file, 'utf8')).toBe(raw);
    expect(await fs.readdir(f.root)).toEqual(['html-preview-settings.json']);
  },
);

it('isolates throwing revocation listeners so remaining listeners and audit still run', async () => {
  vi.mocked(auditChanged).mockClear();
  const id = await rememberHtmlPreview(scope, 'file');
  vi.mocked(auditChanged).mockClear();
  const surviving = vi.fn();
  const offBroken = onHtmlPermissionRevoked(() => { throw new Error('broken revoke listener'); });
  const offSurviving = onHtmlPermissionRevoked(surviving);
  try {
    await expect(revokeHtmlPreviewPermission(id)).resolves.toBeUndefined();
    expect(surviving).toHaveBeenCalledExactlyOnceWith(id);
    expect(auditChanged).toHaveBeenCalledWith('app', 'html_preview');
  } finally {
    offBroken();
    offSurviving();
  }
});
