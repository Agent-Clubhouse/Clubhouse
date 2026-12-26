import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { captureAgentPermissions } from './agent-permissions-source';
import { assertPermissionRulesSupported, readPermissions, writePermissions } from './agent-settings-service';
import { auditChanged, projectAuditTarget } from './settings-audit';

const target = vi.hoisted(() => vi.fn());
vi.mock('./agent-permissions-target', () => ({ captureAgentPermissionsTarget: target }));
vi.mock('./agent-settings-service', () => ({
  readPermissions: vi.fn(), writePermissions: vi.fn(), assertPermissionRulesSupported: vi.fn(),
}));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), projectAuditTarget: vi.fn() }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));

const authorized = vi.fn(), current = vi.fn(), publicationCurrent = vi.fn(), close = vi.fn();
const read = vi.mocked(readPermissions), write = vi.mocked(writePermissions), audit = vi.mocked(auditChanged);
const rules = { allow: ['Read'], deny: ['Edit'] };
const content = JSON.stringify(rules);
const unknownOutcome: { applied: null; error: string } = { applied: null, error: 'agent_permissions_outcome_unknown' };
const saved = { applied: true, result: { saved: true } };
const conventions = () => ({ configDir: '.config', localSettingsFile: path.join('nested', 'settings.json') });
let root: string, folder: string, file: string, conv: ReturnType<typeof conventions>;
const capture = () => captureAgentPermissions(path.join(root, 'project'), 'worker', authorized);

function register(projectName = 'project', agentName = 'agent') {
  target.mockResolvedValue({
    root, project: { id: 'p', name: projectName }, agent: { id: 'worker', name: agentName },
    provider: { id: 'cli', conventions: conv },
    scope: 'agent-worktree', current, publicationCurrent, close,
  });
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-')));
  conv = conventions();
  folder = path.join(root, conv.configDir);
  file = path.join(folder, conv.localSettingsFile);
  register();
  vi.mocked(projectAuditTarget).mockReturnValue('project-key');
  read.mockResolvedValue({});
  write.mockImplementation(async (_root, _rules, _conv, beforeEffect) => {
    beforeEffect('directory');
    beforeEffect('file');
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

function createSettings() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"settings":1}');
}

describe('captureAgentPermissions', () => {
  it('authorizes before acquiring the target', async () => {
    authorized.mockImplementationOnce(() => { throw new Error('revoked'); });
    await expect(capture()).rejects.toThrow('revoked');
    expect(target).not.toHaveBeenCalled();
  });

  it('stops at the first missing ancestor, checks both sides of the read and delegates close', async () => {
    const stat = vi.spyOn(fs, 'statSync');
    const source = await capture();
    expect(target).toHaveBeenCalledExactlyOnceWith(path.join(root, 'project'), 'worker');
    expect(stat).toHaveBeenCalledExactlyOnceWith(folder, { bigint: true });
    expect(current).toHaveBeenCalledTimes(2);
    expect(current.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[0]);
    expect(current.mock.invocationCallOrder[1]).toBeGreaterThan(read.mock.invocationCallOrder[0]);
    expect(read).toHaveBeenCalledExactlyOnceWith(root, conv);
    expect(source).toMatchObject({
      projectId: 'p', provider: 'cli', relative: '.config/nested/settings.json', scope: 'agent-worktree',
      missing: true, editable: true, content: '{}',
    });
    expect(close).not.toHaveBeenCalled();
    await source.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ settingsFormat: 'json' }, true], [{ settingsFormat: 'toml' }, false],
    [{ settingsFormat: 'json', permissionRules: false }, false],
  ] as const)('reports support for %j and avoids unsupported primary files', async (settings, editable) => {
    Object.assign(conv, settings);
    const source = await capture();
    expect(source.editable).toBe(editable);
    expect(source.missing).toBe(editable);
    createSettings();
    if (editable) expect(source.current).toThrow('agent_permissions_changed');
    else expect(source.current).not.toThrow();
  });

  it.each(['ancestor', 'entry', 'contents'])('propagates %s access failures after releasing the target', async stage => {
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    const fail = () => { throw denied; };
    createSettings();
    if (stage === 'ancestor') vi.spyOn(fs, 'statSync').mockImplementationOnce(fail);
    if (stage === 'entry') vi.spyOn(fs, 'lstatSync').mockImplementationOnce(fail);
    if (stage === 'contents') vi.spyOn(fs, 'readFileSync').mockImplementationOnce(fail);
    let released = false;
    close.mockImplementationOnce(async () => { await setImmediate(); released = true; });
    await expect(capture()).rejects.toBe(denied);
    expect(read).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(released).toBe(true);
  });

  it('rejects changes during the async read and closes on setup failure', async () => {
    read.mockImplementationOnce(async () => { createSettings(); return {}; });
    await expect(capture()).rejects.toThrow('agent_permissions_changed');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('uses separate registration and publication checks, both behind authorization', async () => {
    const source = await capture();
    current.mockImplementation(() => { throw new Error('lease ended'); });
    expect(source.current).toThrow('lease ended');
    expect(source.publicationCurrent).not.toThrow();
    publicationCurrent.mockImplementation(() => { throw new Error('target changed'); });
    expect(source.publicationCurrent).toThrow('target changed');
    authorized.mockImplementation(() => { throw new Error('revoked'); });
    expect(source.current).toThrow('revoked');
    expect(source.publicationCurrent).toThrow('revoked');
  });

  it.each(['outer', 'inner'])('pins the %s ancestor even when the settings file is absent', async level => {
    const parent = level === 'outer' ? folder : path.dirname(file);
    fs.mkdirSync(parent, { recursive: true });
    const source = await capture();
    fs.renameSync(parent, path.join(root, 'previous'));
    fs.mkdirSync(parent);
    expect(source.current).toThrow('agent_permissions_changed');
    expect(source.publicationCurrent).toThrow('agent_permissions_changed');
    expect((await capture()).revision).not.toBe(source.revision);
  });

  it('binds the revision to project and agent records and provider conventions even without a file', async () => {
    const { revision } = await capture();
    register('renamed');
    expect((await capture()).revision).not.toBe(revision);
    register('project', 'renamed');
    expect((await capture()).revision).not.toBe(revision);
    register();
    Object.assign(conv, { settingsFormat: 'json' });
    expect((await capture()).revision).not.toBe(revision);
  });

  it('notices a different resolved parent path with identical device and inode', async () => {
    fs.mkdirSync(folder);
    const source = await capture();
    vi.spyOn(fs, 'realpathSync').mockReturnValueOnce(path.join(root, 'redirected'));
    expect(source.current).toThrow('agent_permissions_changed');
  });

  it.each([
    ['entry', 'dev'], ['entry', 'ino'], ['entry', 'mode'], ['entry', 'mtimeNs'], ['entry', 'ctimeNs'],
    ['target', 'dev'], ['target', 'ino'], ['target', 'size'], ['target', 'mtimeNs'], ['target', 'ctimeNs'],
  ] as const)('detects %s %s drift with unchanged bytes', async (layer, field) => {
    createSettings();
    const source = await capture();
    // Keep the lstat and followed stat independent, as they are for linked settings.
    const changed = fs.statSync(file, { bigint: true });
    changed[field] += 1n;
    if (layer === 'entry') vi.spyOn(fs, 'lstatSync').mockReturnValue(changed);
    else {
      const stat = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation((at, options) => at === file ? changed : stat(at, options));
    }
    expect(source.publicationCurrent).toThrow('agent_permissions_changed');
  });

  it('binds a stable SHA-256 revision to the complete file and the visible rules', async () => {
    createSettings();
    read.mockResolvedValue(rules);
    const source = await capture();
    expect(source).toMatchObject({ content, missing: false, editable: true });
    expect(source.revision).toMatch(/^[a-f0-9]{64}$/);
    expect((await capture()).revision).toBe(source.revision);
    read.mockResolvedValueOnce({});
    expect((await capture()).revision).not.toBe(source.revision);
    // Hold all metadata fixed. Only unrelated settings bytes differ.
    vi.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from('{"settings":2}'));
    expect(source.current).toThrow('agent_permissions_changed');
    expect(source.publicationCurrent).toThrow('agent_permissions_changed');
    expect((await capture()).revision).not.toBe(source.revision);
  });

  it.each([false, true])('tracks the link text separately from the target (dangling: %s)', async dangling => {
    createSettings();
    // Model the directory entry independently of stat, including on Windows
    // where creating a file symlink may require elevated privileges.
    const entry = fs.lstatSync(file, { bigint: true });
    entry.isSymbolicLink = () => true;
    if (dangling) fs.renameSync(file, path.join(root, 'moved'));
    vi.spyOn(fs, 'lstatSync').mockReturnValue(entry);
    const link = vi.spyOn(fs, 'readlinkSync').mockReturnValue('first');
    const source = await capture();
    expect(source.missing).toBe(dangling);
    link.mockReturnValue('second');
    expect(source.current).toThrow('agent_permissions_changed');
    expect((await capture()).revision).not.toBe(source.revision);
  });
});

describe('permission replacement', () => {
  it('parses and checks rules before provider support, audit or write', async () => {
    const source = await capture();
    expect(() => source.validate('{')).toThrow(SyntaxError);
    for (const invalid of ['null', '[]', '{"allow":[1]}', '{"deny":"Read"}']) {
      await expect(source.replace(invalid, vi.fn())).rejects.toThrow('agent_permissions_invalid_rules');
    }
    expect(assertPermissionRulesSupported).not.toHaveBeenCalled();
    expect(source.validate(content)).toEqual(rules);
    expect(assertPermissionRulesSupported).toHaveBeenCalledExactlyOnceWith(rules, conv);
    vi.mocked(assertPermissionRulesSupported).mockImplementationOnce(() => { throw new Error('unsupported'); });
    await expect(source.replace(content, vi.fn())).rejects.toThrow('unsupported');
    expect(audit).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('checks and fences on both sides of audit and before both effects, then verifies the new file', async () => {
    const source = await capture();
    const events: string[] = [];
    const record = (event: string) => { events.push(event); };
    authorized.mockImplementation(() => record('auth'));
    current.mockImplementation(() => record('current'));
    audit.mockImplementation(async () => { await Promise.resolve(); record('audit'); });
    write.mockImplementation(async (_root, _rules, _conv, beforeEffect) => {
      record('write');
      beforeEffect('directory');
      record('directory');
      beforeEffect('file');
      createSettings();
      record('file');
    });
    read.mockImplementationOnce(async () => { record('read'); return rules; });
    await expect(source.replace(content, () => record('fence'))).resolves.toStrictEqual(saved);
    expect(projectAuditTarget).toHaveBeenCalledExactlyOnceWith(root);
    expect(audit).toHaveBeenCalledExactlyOnceWith('agent', 'agent.permissions', 'project-key');
    expect(write).toHaveBeenCalledExactlyOnceWith(root, rules, conv, expect.any(Function));
    expect(read).toHaveBeenLastCalledWith(root, conv);
    const checked = ['auth', 'current'], fenced = [...checked, 'fence'];
    expect(events).toEqual([
      ...fenced, 'audit', ...fenced, 'write', ...fenced, 'directory', ...fenced, 'file', ...checked, 'read', ...checked,
    ]);
  });

  it('refuses a file changed during audit before reaching the writer', async () => {
    const source = await capture();
    audit.mockImplementationOnce(async () => { createSettings(); });
    const fence = vi.fn();
    await expect(source.replace(content, fence)).rejects.toThrow('agent_permissions_changed');
    expect(fence).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3, 4])('distinguishes a refusal at fence %i from an uncertain effect', async stop => {
    const source = await capture();
    const revoked = new Error('revoked');
    let calls = 0;
    const result = source.replace(content, () => { if (++calls === stop) throw revoked; });
    if (stop === 4) await expect(result).resolves.toStrictEqual(unknownOutcome);
    else await expect(result).rejects.toBe(revoked);
    expect(audit).toHaveBeenCalledTimes(stop > 1 ? 1 : 0);
    expect(write).toHaveBeenCalledTimes(stop > 2 ? 1 : 0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('propagates a writer failure before its first effect', async () => {
    const source = await capture();
    const denied = new Error('denied');
    write.mockRejectedValueOnce(denied);
    await expect(source.replace(content, vi.fn())).rejects.toBe(denied);
  });

  it.each([
    'write', 'authorization', 'target', 'read', 'authorization after read', 'target after read', 'allow', 'deny',
  ])('returns an unknown outcome on %s failure after starting', async failure => {
    const source = await capture();
    const fail = () => { throw new Error(failure); };
    write.mockImplementationOnce(async (_root, _rules, _conv, beforeEffect) => {
      beforeEffect('directory');
      if (failure === 'write') fail();
      if (failure === 'authorization') authorized.mockImplementationOnce(fail);
      if (failure === 'target') current.mockImplementationOnce(fail);
    });
    read.mockImplementationOnce(async () => {
      if (failure === 'read') fail();
      if (failure === 'authorization after read') authorized.mockImplementationOnce(fail);
      if (failure === 'target after read') current.mockImplementationOnce(fail);
      return failure === 'allow' || failure === 'deny' ? { ...rules, [failure]: ['Other'] } : rules;
    });
    await expect(source.replace(content, vi.fn())).resolves.toStrictEqual(unknownOutcome);
    expect(read).toHaveBeenCalledTimes(['write', 'authorization', 'target'].includes(failure) ? 1 : 2);
  });

  it('ignores empty arrays on either side when confirming a save', async () => {
    const source = await capture();
    read.mockResolvedValueOnce({ deny: [] });
    await expect(source.replace('{"allow":[]}', vi.fn())).resolves.toStrictEqual(saved);
  });
});
