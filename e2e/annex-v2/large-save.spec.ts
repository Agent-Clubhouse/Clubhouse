import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { test, expect, type ReverseDesktops } from './reverse-desktops';
import { ANNEX_FILE_LIMITS as LIMIT, WINDOWS_METADATA_RESTORE_MISMATCH, windowsMetadataRestoreDiagnostic, type RemoteFileRequest } from '../../src/shared/annex-files';

test.setTimeout(180_000);
// Match #4307's ordinary user-profile inheritance for hosted Windows success.
if (process.platform === 'win32') test.use({ reverseScratchRoot: os.tmpdir() });
test.skip(process.platform === 'darwin', 'Hosted Linux and Windows native save coverage');

async function windowsSecurityFingerprint(target: string): Promise<string> {
  // Compare visible security without putting descriptor bytes, SIDs or paths in assertions.
  const command = "$ErrorActionPreference='Stop';[Console]::InputEncoding=[Text.Encoding]::UTF8;$p=[Console]::In.ReadToEnd();$acl=Get-Acl -LiteralPath $p;[Convert]::ToBase64String([Security.Cryptography.SHA256]::Create().ComputeHash($acl.GetSecurityDescriptorBinaryForm()))";
  const pending = promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command]);
  pending.child.stdin!.end(target);
  const result = await pending.catch(() => { throw new Error('Windows visible-security snapshot failed'); });
  const fingerprint = result.stdout.trim();
  expect(/^[A-Za-z0-9+/]{43}=$/.test(fingerprint), 'Windows security snapshot must be a SHA-256 fingerprint').toBe(true);
  return fingerprint;
}

async function saveLargeFile(reverse: ReverseDesktops, protectedParent = false) {
  const [caller, receiver] = reverse.directions[0];
  const saveDirectory = path.join(receiver.root, 'private-save');
  await fs.mkdir(saveDirectory, { mode: 0o700 });
  if (protectedParent) {
    // Exercise #4339 with a protected owner-only parent and inherited target.
    await promisify(execFile)('icacls.exe', [saveDirectory, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`]);
  }
  const target = path.join(saveDirectory, 'large-save.txt');
  const original = Buffer.from('original target\n');
  await fs.writeFile(target, original);
  const securityBefore = protectedParent ? await windowsSecurityFingerprint(target) : undefined;
  const request = (request: RemoteFileRequest) => caller.app.window.evaluate(
    ({ machine, projectId, request }) => window.clubhouse.annexClient.fileOperation(machine, projectId, request),
    { machine: receiver.fingerprint, projectId: receiver.projectId, request },
  );
  expect(await request({ op: 'capabilities' })).toMatchObject({ writeBytes: LIMIT.writeBytes, stagedWriteBytes: LIMIT.stagedWriteBytes });
  expect(await request({ op: 'saveCheck', path: target })).toEqual({ supported: true, maximumBytes: LIMIT.stagedWriteBytes });
  const read = await request({ op: 'read', path: target }) as { version: string; session: string; eof: boolean };
  expect(read.eof).toBe(true);
  // Runtime only: just above the actual ordinary write limit (512 KiB).
  const bytes = Buffer.alloc(LIMIT.writeBytes + 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = 32 + i % 95;
  const digest = createHash('sha256').update(bytes).digest('hex');
  const session = randomUUID();
  const base = { path: target, session };
  await expect(request({ op: 'write', path: base.path, content: bytes.toString('utf8') })).rejects.toThrow('too_large');
  expect(await fs.readFile(target)).toEqual(original);
  expect(await request({ ...base, op: 'saveBegin', total: bytes.length, digest, version: read.version, readToken: read.session }))
    .toMatchObject({ state: 'receiving', offset: 0 });
  for (let offset = 0; offset < bytes.length; offset += LIMIT.chunkBytes) {
    const chunk = bytes.subarray(offset, offset + LIMIT.chunkBytes);
    expect(await request({ ...base, op: 'saveChunk', offset, data: chunk.toString('base64') }))
      .toMatchObject({ state: 'receiving', offset: offset + chunk.length });
  }
  const commit = () => request({ ...base, op: 'saveCommit' }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    const reason = new RegExp(`${WINDOWS_METADATA_RESTORE_MISMATCH}_[A-Za-z0-9_\\[\\]=,>]+`).exec(message)?.[0];
    const diagnostic = reason && windowsMetadataRestoreDiagnostic(reason);
    if (diagnostic) {
      const detail = `field=${diagnostic.field}${diagnostic.controlDiff ? ` control=${diagnostic.controlDiff}` : ''}`;
      // Also put the bounded diff in the failure itself, so one normal CI run is diagnostic.
      console.log(`[windows-large-save] metadata restore mismatch ${detail}`);
      throw new Error(reason);
    }
    throw error;
  });
  if (protectedParent) {
    const namedControlRefusal = new RegExp(`${WINDOWS_METADATA_RESTORE_MISMATCH}_control\\[`);
    await expect(commit().catch((error: unknown) => {
      const diagnostic = error instanceof Error && windowsMetadataRestoreDiagnostic(error.message);
      expect(diagnostic && diagnostic.field).toBe('control');
      expect(diagnostic && diagnostic.controlDiff).toBeTruthy();
      throw error;
    })).rejects.toThrow(namedControlRefusal);
    expect(await windowsSecurityFingerprint(target) === securityBefore, 'Refused save must preserve visible permissions and control flags exactly').toBe(true);
    expect(await fs.readFile(target)).toEqual(original);
    expect(await fs.readdir(saveDirectory)).toEqual(['large-save.txt']);
    return;
  }
  expect(await commit()).toMatchObject({ state: 'committed', offset: bytes.length });
  const received = await fs.readFile(target);
  expect(received).toEqual(bytes);
  expect((await fs.stat(target)).size).toBe(bytes.length);
  expect(createHash('sha256').update(received).digest('hex')).toBe(digest);

  // Generate the over-8 MiB candidate locally, but send only its manifest.
  const oversized = Buffer.alloc(LIMIT.stagedWriteBytes + 1, 120);
  const refusedSession = randomUUID();
  await expect(request({ ...base, session: refusedSession, op: 'saveBegin', total: oversized.length,
    digest: createHash('sha256').update(oversized).digest('hex'), version: read.version, readToken: read.session,
  })).rejects.toThrow('invalid_save_manifest');
  expect(await fs.readFile(target)).toEqual(received);
  await expect(request({ ...base, session: refusedSession, op: 'saveStatus' })).rejects.toThrow('save_session_not_owned');
  expect(await fs.readdir(saveDirectory)).toEqual(['large-save.txt']);
  const journal = path.join(receiver.app.userDataDir, 'annex-file-save-journal');
  // Terminal disposition is intentionally durable; no staged bytes or .next temps remain.
  expect(await fs.readdir(journal)).toEqual([`${session}.json`]);
  expect(JSON.parse(await fs.readFile(path.join(journal, `${session}.json`), 'utf8')))
    .toMatchObject({ state: 'committed' });
}

test('paired desktops stage a large save and refuse an oversized manifest without residue', async ({ reverse }) => {
  await saveLargeFile(reverse);
});

test.describe('Windows protected-parent metadata regression', () => {
  test.skip(process.platform !== 'win32', 'Windows protected-parent metadata regression');
  test('names the control-bit refusal under a protected parent and preserves the original (#4339)', async ({ reverse }) => {
    await saveLargeFile(reverse, true);
  });
});


test('staged save refuses a linked path outside the project and preserves the link and destination', async ({ reverse }) => {
  const [caller, receiver] = reverse.directions[0];
  const outside = path.join(path.dirname(receiver.root), 'outside-save');
  await fs.mkdir(outside);
  const destination = path.join(outside, 'target.txt');
  const original = Buffer.from('outside bytes must survive');
  await fs.writeFile(destination, original);
  const link = path.join(receiver.root, 'linked-save');
  try {
    await fs.symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      test.skip(true, `Windows runner cannot create junction: ${(error as NodeJS.ErrnoException).code}`);
    }
    throw error;
  }
  const spelling = await fs.readlink(link);
  const before = await fs.lstat(link);
  await expect(caller.app.window.evaluate(({ machine, projectId, session, target }) =>
    window.clubhouse.annexClient.fileOperation(machine, projectId, {
      op: 'saveBegin', path: target, session,
      total: 1, digest: '0'.repeat(64), version: 'unused', readToken: 'unused',
    }), { machine: receiver.fingerprint, projectId: receiver.projectId, session: randomUUID(), target: path.join(link, 'target.txt') },
  )).rejects.toThrow('path_denied');
  expect(await fs.readFile(destination)).toEqual(original);
  expect(await fs.readlink(link)).toBe(spelling);
  const after = await fs.lstat(link);
  expect(after.isSymbolicLink()).toBe(true);
  expect(after.ino).toBe(before.ino);
  expect(await fs.readdir(outside)).toEqual(['target.txt']);
  const inside = path.join(receiver.root, 'inside-save');
  await fs.mkdir(inside);
  await fs.writeFile(path.join(inside, 'target.txt'), original);
  const insideLink = path.join(receiver.root, 'inside-linked-save');
  await fs.symlink(inside, insideLink, process.platform === 'win32' ? 'junction' : 'dir');
  expect(await caller.app.window.evaluate(({ machine, projectId, target }) =>
    window.clubhouse.annexClient.fileOperation(machine, projectId, { op: 'saveCheck', path: target }),
    { machine: receiver.fingerprint, projectId: receiver.projectId, target: path.join(insideLink, 'target.txt') },
  )).toMatchObject({ supported: false, reason: process.platform === 'win32'
    ? 'unsupported_windows_reparse_point' : 'unsupported_linux_no_follow_path' });
  expect(await fs.readFile(path.join(inside, 'target.txt'))).toEqual(original);
  expect((await fs.lstat(insideLink)).isSymbolicLink()).toBe(true);

  expect((await fs.readdir(receiver.root)).filter(name => name.startsWith('.clubhouse-save-'))).toEqual([]);
});
