/** Real Windows proof. The package job sets a required flag, so missing functions fail collection. */
import { removeTestTempDir } from '../../../test/temp-dir';
import * as fs from 'fs/promises';
import { constants, readFileSync } from 'fs';
import { app } from 'electron';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StagedFileSaves } from './annex-staged-file-saves';
import { WindowsStagedFileIO, nativeWindowsSyscalls, type NativeWindowsStat, type NativeWindowsSyscalls } from './windows-staged-file-io';
import * as windowsIO from './windows-staged-file-io';
import { PreservedInputStore, preservedInputFiles } from './preserved-input-store';
import { PinnedWindowsPath, type WindowsSaveSecurity } from './windows-staged-save-metadata';
import { fileVersion } from './annex-file-identity';
import type { RemoteFileRequest, RemoteSaveDisposition } from '../../shared/annex-files';
import { requireWindowsSaveSyscalls } from '../../../scripts/ci/require-windows-save-native';
const native = nativeWindowsSyscalls();
if (process.env.CLUBHOUSE_REQUIRE_WINDOWS_NATIVE_SAVE === '1') requireWindowsSaveSyscalls(native);
const owner = 'original-paired-window', current = async () => {}, hash = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const original = Buffer.from('Windows original\n'.repeat(40000)), draft = Buffer.from('Windows 💛\n'.repeat(60000));
let root: string, target: string, api: NativeWindowsSyscalls, io: WindowsStagedFileIO, saves: StagedFileSaves;
const call = (req: RemoteFileRequest, authority = current) => saves.operation(target, req, owner, authority) as Promise<RemoteSaveDisposition>;
async function begin() {
  const session = randomUUID(), readToken = randomUUID(), version = fileVersion(await fs.stat(target)); saves.rememberRead(owner, target, version, readToken);
  await call({ op: 'saveBegin', session, readToken, version, total: draft.length, digest: hash(draft) }); return session;
}
async function upload(session: string) { for (let offset = 0; offset < draft.length; offset += 262144) await call({ op: 'saveChunk', session, offset, data: draft.subarray(offset, offset + 262144).toString('base64') }); }
function withFile<T>(name: string, action: (handle: number) => T, access: 'inspect' | 'read' | 'write' | 'writeCheck' | 'delete' = 'inspect'): T {
  const file = new PinnedWindowsPath(api, name, access); try { return action(file.handle); } finally { file.close(); }
}
type DiagnosticStat = Pick<NativeWindowsStat, 'identity' | 'witness' | 'kind' | 'links' | 'size' | 'attributes' | 'reparseTag' | 'times'>;
/** Failure output contains only fixed field names and equality facts, never native values. */
function statChanges(before: DiagnosticStat, after: DiagnosticStat) {
  return {
    identity: before.identity !== after.identity, witness: before.witness !== after.witness,
    kind: before.kind !== after.kind, links: before.links !== after.links, size: before.size !== after.size,
    attributes: before.attributes !== after.attributes, reparse_tag: before.reparseTag !== after.reparseTag,
    creation_time: before.times.creation !== after.times.creation, access_time: before.times.access !== after.times.access,
    write_time: before.times.write !== after.times.write, change_time: before.times.change !== after.times.change,
  };
}
/** Only fixed categories cross the failure-output boundary. */
function nativeErrorCategory(error: unknown) {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  const codes = ['EACCES', 'EPERM', 'ENOENT', 'EIO', 'ENOTSUP', 'ENOSYS', 'ENOSPC', 'changed_since_read', 'publication_parent_changed', 'windows_file_path_changed', 'windows_staging_lease_missing'] as const;
  const details = ['rename_source_changed', 'rename_target_changed', 'rename_directory_boundary', 'rename_name_preservation_unconfirmed', 'security_absent_acl', 'file_basic', 'set_basic_info', 'rename'] as const;
  return { code: codes.find(code => code === candidate?.code) ?? 'other', detail: details.find(detail => detail === candidate?.message) ?? 'other' };
}
it('never includes arbitrary native error fields in durability diagnostics', () => {
  const secret = { code: 'PRIVATE-CODE', message: 'PRIVATE-PATH', path: 'PRIVATE-PATH', acl: 'PRIVATE-ACL', bytes: 'PRIVATE-BYTES' };
  expect(nativeErrorCategory(secret)).toEqual({ code: 'other', detail: 'other' });
  expect(nativeErrorCategory({ ...secret, code: 'EACCES', message: 'rename_source_changed' })).toEqual({ code: 'EACCES', detail: 'rename_source_changed' });
  expect(nativeErrorCategory(null)).toEqual({ code: 'other', detail: 'other' });
  expect(JSON.stringify(nativeErrorCategory(secret))).not.toContain('PRIVATE');
});
it('bounds native durability diagnostics to fixed field names and booleans on every platform', () => {
  const before: DiagnosticStat = { identity: 'PRIVATE-ID', witness: 'PRIVATE-WITNESS', kind: 'file', links: 1, size: 10, attributes: 0x20, reparseTag: 0,
    times: { creation: '1', access: '2', write: '3', change: '4' } };
  const after = { ...before, identity: 'OTHER-PRIVATE-ID', witness: 'OTHER-PRIVATE-WITNESS', times: { ...before.times, access: '5', change: '6' },
    path: 'PRIVATE-PATH', acl: Buffer.from('PRIVATE-ACL'), bytes: Buffer.from('PRIVATE-BYTES') };
  expect(statChanges(before, before)).toEqual({ identity: false, witness: false, kind: false, links: false, size: false, attributes: false, reparse_tag: false,
    creation_time: false, access_time: false, write_time: false, change_time: false });
  const changes = statChanges(before, after);
  expect(changes).toEqual({ identity: true, witness: true, kind: false, links: false, size: false, attributes: false, reparse_tag: false,
    creation_time: false, access_time: true, write_time: false, change_time: true });
  expect(JSON.stringify(changes)).not.toContain('PRIVATE');
});
describe.skipIf(process.platform !== 'win32' || !native)('real Windows native large-save syscalls', () => {
  beforeEach(async () => {
    api = native!; root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'large-save-native-'))); target = path.join(root, 'file.txt');
    await fs.writeFile(target, original); io = new WindowsStagedFileIO(api); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), windowsBackend: io });
  });
  afterEach(async () => { await removeTestTempDir(root); });
  it('creates and replaces an exclusive journal without masking the first native failure', async () => {
    const directory = path.join(root, 'journal'); await io.async.mkdir(directory, { mode: 0o700 });
    const primary = path.join(directory, `${randomUUID()}.json`), next = `${primary}.next`;
    const write = async (name: string, text: string) => {
      const handle = await io.async.open(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    };
    await write(primary, '{"state":"receiving"}');
    await expect(write(primary, 'collision')).rejects.toMatchObject({ code: 'EEXIST' });
    await write(next, '{"state":"failed"}');
    await io.async.rename(next, primary);
    expect(await fs.readFile(primary, 'utf8')).toBe('{"state":"failed"}');
    expect(await fs.readdir(directory)).toEqual([path.basename(primary)]);
    io.checkDirectorySync(directory);
  });
  it('renames a held source over an existing name in the same held directory', async () => {
    const source = path.join(root, 'rename-source.tmp'); await fs.writeFile(source, draft);
    const before = io.rawStat(source).identity;
    withFile(source, handle => withFile(root, directory => api.rename(handle, directory, path.basename(target), api.stat(handle).witness, io.rawStat(target).witness), 'inspect'), 'write');
    expect(io.rawStat(target).identity).toBe(before); expect(await fs.readFile(target)).toEqual(draft);
    await expect(fs.stat(source)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it.each(['sibling', 'reparse'] as const)('refuses an unrelated %s target directory without moving either file', async kind => {
    const source = path.join(root, 'rename-source.tmp'), other = path.join(root, 'other'); await fs.writeFile(source, draft); await fs.mkdir(other);
    const destination = path.join(other, 'file.txt'); await fs.writeFile(destination, original);
    const directory = kind === 'sibling' ? other : path.join(root, 'redirect');
    if (kind === 'reparse') await fs.symlink(other, directory, 'junction');
    const before = io.rawStat(source).identity, targetBefore = io.rawStat(destination).identity;
    expect(() => withFile(source, handle => withFile(directory, parent => api.rename(handle, parent, 'file.txt', api.stat(handle).witness, io.rawStat(destination).witness), 'inspect'), 'write')).toThrow(kind === 'sibling' ? 'rename_directory_boundary' : 'reparse_point');
    expect(io.rawStat(source).identity).toBe(before); expect(io.rawStat(destination).identity).toBe(targetBefore);
    expect(await fs.readFile(source)).toEqual(draft); expect(await fs.readFile(destination)).toEqual(original);
  });
  it('saves with an ordinary token, preserving visible metadata without requesting a SACL write', async () => {
    const source = withFile(target, h => api.security(h, 256 * 1024));
    // This is ordinary-token evidence only when the OS actually denies SACL access. Never enable a privilege.
    expect(source.saclVisible).toBe(false); expect(source.sacl).toBeNull();
    const masks: number[] = [], set = api.setSecurity as (handle: number, security: WindowsSaveSecurity) => number;
    api = { ...api, setSecurity: (handle, security) => { expect(security.saclVisible).toBe(false); expect(security.sacl).toBeNull(); masks.push(set(handle, security)); } };
    io = new WindowsStagedFileIO(api); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), windowsBackend: io });
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: true });
    const metadata = await io.metadata.inspect(target), before = io.rawStat(target), session = await begin(); await upload(session);
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'committed' });
    expect(await io.metadata.inspect(target)).toBe(metadata); expect(io.rawStat(target).identity).not.toBe(before.identity);
    expect(masks.length).toBeGreaterThan(0); expect(masks.every(mask => !(mask & 0x8))).toBe(true);
    expect(await fs.readFile(target)).toEqual(draft); const identity = io.rawStat(target).identity;
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'committed' }); expect(io.rawStat(target).identity).toBe(identity);
  });
  it('names the control-bit refusal under a protected owner-only parent and preserves the original (#4339)', async () => {
    const parent = path.join(root, 'protected'); await fs.mkdir(parent);
    await promisify(execFile)('icacls.exe', [parent, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`]);
    target = path.join(parent, 'file.txt'); await fs.writeFile(target, original);
    const before = withFile(target, handle => api.security(handle, 256 * 1024));
    expect(withFile(parent, handle => api.security(handle, 256 * 1024)).control & 0x1000).toBe(0x1000);
    expect(before.control & 0x1000).toBe(0); expect(before.control & 0x400).toBe(0x400);
    const metadata = await io.metadata.inspect(target), session = await begin(); await upload(session);
    await expect(call({ op: 'saveCommit', session })).rejects.toMatchObject({
      code: expect.stringMatching(/^unsupported_windows_metadata_restore_mismatch_control\[/),
    });
    const after = withFile(target, handle => api.security(handle, 256 * 1024));
    expect(after.control).toBe(before.control);
    expect(after.owner.equals(before.owner) && after.group.equals(before.group) && after.dacl?.equals(before.dacl!) === true,
      'Visible owner, group and inherited DACL bytes must remain exact').toBe(true);
    expect(await io.metadata.inspect(target) === metadata, 'Visible metadata must remain exact').toBe(true);
    expect(await fs.readFile(target)).toEqual(original);
  });
  it('refuses an absent DACL representation before changing security', () => {
    const before = withFile(target, handle => api.security(handle, 256 * 1024));
    expect(() => withFile(target, handle => api.setSecurity(handle, { ...before, control: before.control & ~0x4 }), 'write'))
      .toThrow('security_absent_acl');
    const after = withFile(target, handle => api.security(handle, 256 * 1024));
    expect(after.control).toBe(before.control);
    expect(after.owner.equals(before.owner) && after.group.equals(before.group) && after.dacl?.equals(before.dacl!) === true,
      'Refused unrepresentable security must leave owner, group and DACL unchanged').toBe(true);
  });
  it('preserves primary filename casing when the request differs only by case', async () => {
    const actual = target; target = path.join(root, 'FILE.TXT');
    const session = await begin(); await upload(session);
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'committed' });
    expect(await fs.readdir(root)).toContain('file.txt'); expect(await fs.readdir(root)).not.toContain('FILE.TXT');
    expect(await fs.readFile(actual)).toEqual(draft);
  });
  it('saves a primary long name with a real 8.3 alias and preserves that alias', async () => {
    const long = path.join(root, 'Quarterly Report.docx'); await fs.rename(target, long); target = long;
    const names = withFile(target, handle => api.extras(handle));
    expect(names.primaryName).toBe('Quarterly Report.docx'); expect(names.requestedPrimary).toBe(true);
    expect(names.shortName.length, 'kernel alias fixture must contain a real 8.3 alias').toBeGreaterThan(0);
    expect(names.shortName.toUpperCase()).not.toBe(names.primaryName.toUpperCase());
    const alias = path.join(root, names.shortName), session = await begin(); await upload(session);
    expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'committed' });
    expect(withFile(target, handle => api.extras(handle)).shortName).toBe(names.shortName);
    expect(io.rawStat(alias).identity).toBe(io.rawStat(target).identity); expect(await fs.readFile(alias)).toEqual(draft);
  });
  it('refuses an alias-only request before journal or stage allocation', async () => {
    const long = path.join(root, 'Quarterly Report.docx'); await fs.rename(target, long); target = long;
    const names = withFile(target, handle => api.extras(handle));
    expect(names.shortName.length, 'kernel alias fixture must contain a real 8.3 alias').toBeGreaterThan(0);
    expect(names.shortName.toUpperCase()).not.toBe(names.primaryName.toUpperCase());
    target = path.join(root, names.shortName);
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_windows_short_name' });
    expect(await fs.readdir(root)).toEqual(['Quarterly Report.docx']); expect(await fs.readFile(long)).toEqual(original);
  });
  it('keeps an owner-only stage throughout upload and excludes competing data opens', async () => {
    const session = await begin(), stage = path.join(root, `.clubhouse-save-${session}`, 'content');
    expect(io.rawStat(stage).privateAccess).toBe(true);
    try { for (const access of ['read', 'writeCheck', 'delete'] as const) expect(() => withFile(stage, () => {}, access)).toThrow(); await upload(session); }
    finally { await call({ op: 'saveAbort', session }); }
    expect(await fs.readFile(target)).toEqual(original); expect(await fs.readdir(root)).not.toContain(`.clubhouse-save-${session}`);
  });
  it('refuses a named NTFS alternate data stream before journal or stage allocation', async () => {
    await fs.writeFile(`${target}:Zone.Identifier`, 'visible stream');
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_windows_named_streams' });
    expect(await fs.readFile(`${target}:Zone.Identifier`, 'utf8')).toBe('visible stream'); expect(await fs.readdir(root)).toEqual(['file.txt']);
  });
  it.each(['final', 'ancestor'])('refuses a %s junction without following it or creating a journal', async kind => {
    const alias = path.join(root, 'alias'); await fs.symlink(root, alias, 'junction'); target = kind === 'final' ? alias : path.join(alias, 'file.txt');
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_windows_reparse_point' });
    expect(await fs.readFile(path.join(root, 'file.txt'))).toEqual(original); expect(await fs.readdir(root)).not.toContain('journal');
  });
  it('refuses hardlinks without silently breaking either name', async () => {
    const other = path.join(root, 'other.txt'); await fs.link(target, other);
    expect(await saves.operation(target, { op: 'saveCheck' }, owner, current)).toMatchObject({ supported: false, reason: 'unsupported_hardlinked_file' });
    expect((await fs.stat(target)).ino).toBe((await fs.stat(other)).ino); expect(await fs.readFile(other)).toEqual(original); expect(await fs.readdir(root)).not.toContain('journal');
  });
  it('refuses an uncopyable visible DACL without changing the original', async () => {
    const metadata = await io.metadata.inspect(target), refused = { ...api, setSecurity: () => { throw Object.assign(new Error('fixture denial'), { code: 'EACCES' }); } };
    io = new WindowsStagedFileIO(refused); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), windowsBackend: io });
    const session = await begin(); await upload(session);
    await expect(call({ op: 'saveCommit', session })).rejects.toThrow('unsupported_windows_metadata_restore_failed'); expect(await io.metadata.inspect(target)).toBe(metadata); expect(await fs.readFile(target)).toEqual(original);
    expect((await fs.readdir(root)).some(name => name.startsWith('.clubhouse-save-'))).toBe(false);
  });
  it('does not overwrite same-length external bytes changed during the final lookup', async () => {
    const session = await begin(); await upload(session); const external = Buffer.alloc(original.length, 120); let checks = 0;
    expect(await call({ op: 'saveCommit', session }, async () => { if (++checks === 3) await fs.writeFile(target, external); })).toMatchObject({ state: 'unknown' });
    expect(await fs.readFile(target)).toEqual(external); expect(await call({ op: 'saveCommit', session })).toMatchObject({ state: 'unknown' });
  });
  it('recovers a receiving journal after loss of its owned temporary handles without replay', async () => {
    const session = await begin(); await upload(session); io.releaseStage(path.join(root, `.clubhouse-save-${session}`, 'content'));
    io = new WindowsStagedFileIO(api); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), windowsBackend: io });
    expect(await call({ op: 'saveStatus', session })).toMatchObject({ state: 'aborted', reason: 'host_restarted' }); expect(await fs.readFile(target)).toEqual(original);
  });
  it('keeps a directory durability failure unknown and reconciles by GET without a replacement retry', async () => {
    let injectedFlush = false, publications = 0, statusPhase = false, recoveryFlushReached = false, recoveryFlushSucceeded = false;
    let metadataInspected = false, metadataMatches = true, metadataInspectionFailed = false;
    const originalStat = io.rawStat(target), inspect = io.metadata.inspect.bind(io.metadata), metadata = await inspect(target);
    const phases = { preparation_reached: false, preparation_completed: false, publication_reached: false, publication_completed: false };
    let preparationError: ReturnType<typeof nativeErrorCategory> | null = null, publicationError: ReturnType<typeof nativeErrorCategory> | null = null, recoveryFlushError: ReturnType<typeof nativeErrorCategory> | null = null;
    const prepare = io.preparePublication.bind(io), rename = io.renameChecked.bind(io);
    io.preparePublication = (...args) => {
      phases.preparation_reached = true;
      try { const result = prepare(...args); phases.preparation_completed = true; return result; }
      catch (error) { preparationError = nativeErrorCategory(error); throw error; }
    };
    io.renameChecked = (...args) => {
      const publication = args[1] === target;
      if (publication) phases.publication_reached = true;
      try { rename(...args); if (publication) { publications++; phases.publication_completed = true; } }
      catch (error) { if (publication) publicationError = nativeErrorCategory(error); throw error; }
    };
    io.metadata.inspect = async name => {
      try {
        const result = await inspect(name);
        if (statusPhase && name === target) { metadataInspected = true; metadataMatches &&= result === metadata; }
        return result;
      } catch (error) {
        if (statusPhase && name === target) metadataInspectionFailed = true;
        throw error;
      }
    };
    saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), windowsBackend: io, syncDirectory: async name => {
      if (!injectedFlush) { injectedFlush = true; throw new Error('fixture directory flush'); }
      recoveryFlushReached = true;
      try { io.checkDirectorySync(name); recoveryFlushSucceeded = true; }
      catch (error) { recoveryFlushError = nativeErrorCategory(error); throw error; }
    } });
    const session = await begin(); await upload(session);
    const beforeCommit = io.rawStat(target), parentBeforeCommit = io.rawStat(root);
    const commit = await call({ op: 'saveCommit', session }), publishedStat = io.rawStat(target);
    const commitDiagnostics = JSON.stringify({ ...phases, preparationError, publicationError, injectedFlush, published_once: publications === 1,
      commit_outcome_uncertain: commit.reason === 'commit_outcome_uncertain',
      changed_before_commit: statChanges(originalStat, beforeCommit), changed_after_commit: statChanges(beforeCommit, publishedStat),
      parent_changed_during_commit: statChanges(parentBeforeCommit, io.rawStat(root)) });
    expect(commit, commitDiagnostics).toMatchObject({ state: 'unknown' });
    expect(publications === 1, commitDiagnostics).toBe(true); expect(injectedFlush, commitDiagnostics).toBe(true);
    expect(publishedStat.identity !== originalStat.identity, commitDiagnostics).toBe(true);
    statusPhase = true;
    const status = await call({ op: 'saveStatus', session }), reconciledStat = io.rawStat(target), savedBytes = await fs.readFile(target);
    const diagnostics = JSON.stringify({ published_once: publications === 1, injectedFlush, recoveryFlushReached, recoveryFlushSucceeded, recoveryFlushError, metadataInspected, metadataMatches, metadataInspectionFailed,
      draft_matches: savedBytes.equals(draft), integrity_unconfirmed: status.reason === 'status_integrity_unconfirmed', commit_outcome_uncertain: status.reason === 'commit_outcome_uncertain',
      changed_after_commit: statChanges(originalStat, publishedStat), changed_during_status: statChanges(publishedStat, reconciledStat) });
    expect(status, diagnostics).toMatchObject({ state: 'committed' });
    expect(publications === 1).toBe(true); expect(reconciledStat.identity === publishedStat.identity).toBe(true); expect(savedBytes).toEqual(draft);
  });
});

describe.skipIf(process.platform !== 'win32' || !native)('real Windows v2 saved-input durability', () => {
  const inputOwner = { projectId: 'project', agentId: 'agent', incarnation: 'incarnation' };
  const message = { messageId: 'message', text: 'test input', queuedAt: 1, source: 'user' } as const;
  let profile: string, journal: string, quarantine: string, legacy: string;

  beforeEach(async () => {
    profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'input-journal-native-')));
    vi.spyOn(app, 'getPath').mockReturnValue(profile);
    const agent = path.join(profile, 'agent-logs', 'chat', inputOwner.agentId);
    journal = path.join(agent, 'preserved-input-v2.json');
    quarantine = path.join(agent, 'preserved-queue.v1.quarantine');
    legacy = path.join(agent, 'preserved-queue.json');
  });
  afterEach(async () => { vi.restoreAllMocks(); await removeTestTempDir(profile); });

  function privateBytes(name: string): string {
    const sys = native!;
    const pinned = new PinnedWindowsPath(sys, name, 'read');
    try {
      const stat = sys.stat(pinned.handle);
      expect(stat.kind).toBe('file');
      expect(stat.owned).toBe(true);
      expect(stat.privateAccess).toBe(true);
      expect(stat.links).toBe(1);
      return sys.read(pinned.handle, 0, stat.size).toString('utf8');
    } finally { pinned.close(); }
  }

  it('publishes and settles through the normal path with a private journal', async () => {
    const store = new PreservedInputStore();
    const move = { moveId: 'move', source: 'auto', target: 'provider' } as const;
    const staged = await store.change(inputOwner, null, { type: 'stage', move, messages: [message] });
    expect(JSON.parse(privateBytes(journal)).generation).toBe(staged.generation);
    const ready = await store.change(inputOwner, staged.generation, { type: 'promote', moveId: move.moveId });
    const intent = { attemptId: 'attempt', kind: 'fresh', savedIds: [message.messageId], bootstrapId: 'boot', missionId: 'mission' } as const;
    const pending = await store.change(inputOwner, ready.generation, { type: 'attempt', intent });
    const settled = await store.change(inputOwner, pending.generation, {
      type: 'settle', result: { ...intent, status: 'confirmed', start: 'cancelled' },
    });
    expect(settled.disposition).toBe('project');
    expect(JSON.parse(privateBytes(journal)).generation).toBe(settled.generation);
    await expect(new PreservedInputStore().recover(inputOwner)).resolves.toEqual(settled);
  });

  it('requires a real file and directory flush before acknowledging a visible settlement on retry', async () => {
    const store = new PreservedInputStore();
    const move = { moveId: 'move', source: 'auto', target: 'provider' } as const;
    const staged = await store.change(inputOwner, null, { type: 'stage', move, messages: [message] });
    const ready = await store.change(inputOwner, staged.generation, { type: 'promote', moveId: move.moveId });
    const intent = { attemptId: 'attempt', kind: 'fresh', savedIds: [message.messageId], bootstrapId: 'boot', missionId: 'mission' } as const;
    const attempt = await store.change(inputOwner, ready.generation, { type: 'attempt', intent });
    const settle = { type: 'settle', result: { ...intent, status: 'unsent', start: 'cancelled' } } as const;

    const sys = native!;
    const flushDirectory = vi.fn((handle: number) => {
      if (JSON.parse(readFileSync(journal, 'utf8')).state.phase === 'unsent') throw new Error('test directory flush failure');
      sys.flushDirectory(handle);
    });
    const flushFile = vi.fn((handle: number) => sys.flushFile(handle));
    vi.spyOn(windowsIO, 'nativeWindowsSyscalls').mockReturnValue({ ...sys, flushDirectory, flushFile });
    await expect(store.change(inputOwner, attempt.generation, settle)).rejects.toThrow();
    const bytes = await fs.readFile(journal, 'utf8');
    expect(JSON.parse(bytes).state.phase).toBe('unsent');
    await expect(store.change(inputOwner, attempt.generation, settle)).rejects.toThrow();

    flushDirectory.mockImplementation(handle => sys.flushDirectory(handle));
    flushDirectory.mockClear();
    flushFile.mockClear();
    const acknowledged = await store.change(inputOwner, attempt.generation, settle);
    expect(acknowledged.disposition).toBe('ready');
    expect(flushFile).toHaveBeenCalledTimes(1);
    expect(flushDirectory).toHaveBeenCalledTimes(4);
    expect(await fs.readFile(journal, 'utf8')).toBe(bytes);
  });

  it('confirms the quarantine with a real write-capable handle before acknowledging legacy custody', async () => {
    const store = new PreservedInputStore();
    const files = preservedInputFiles();
    await fs.mkdir(path.dirname(legacy), { recursive: true });
    const raw = JSON.stringify({ version: 1, messages: [message] });
    await fs.writeFile(legacy, raw);

    const sys = native!;
    const flushFile = vi.fn((handle: number) => sys.flushFile(handle));
    vi.spyOn(windowsIO, 'nativeWindowsSyscalls').mockReturnValue({ ...sys, flushFile });
    const imported = await store.importLegacy(inputOwner);
    expect(imported.disposition).toBe('held');
    expect(flushFile).toHaveBeenCalledTimes(4);
    expect(privateBytes(quarantine)).toBe(raw);
    expect(JSON.parse(privateBytes(journal)).generation).toBe(imported.generation);
    await expect(fs.stat(legacy)).rejects.toMatchObject({ code: 'ENOENT' });

    const pinned = new PinnedWindowsPath(sys, quarantine);
    let quarantineId: string;
    try { quarantineId = sys.stat(pinned.handle).identity; } finally { pinned.close(); }
    flushFile.mockImplementation(handle => {
      if (sys.stat(handle).identity === quarantineId) throw new Error('test quarantine flush failure');
      sys.flushFile(handle);
    });
    await expect(store.recover(inputOwner)).rejects.toThrow();
    await expect(store.retireLegacy(inputOwner, imported.generation)).rejects.toThrow();
    expect(await files.quarantine.read(inputOwner.agentId)).toBe(raw);

    flushFile.mockImplementation(handle => sys.flushFile(handle));
    await expect(store.recover(inputOwner)).resolves.toEqual(imported);
    const idle = await store.retireLegacy(inputOwner, imported.generation);
    expect(JSON.parse(privateBytes(journal)).generation).toBe(idle.generation);
    await expect(fs.stat(quarantine)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
