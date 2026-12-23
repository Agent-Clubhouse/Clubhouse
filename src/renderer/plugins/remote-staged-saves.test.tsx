import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID, webcrypto } from 'crypto';
import { RemoteSaveReconciliation } from './RemoteSaveReconciliation';
import { remoteFiles, remoteSaveNotice } from './remote-files';
import { StagedFileSaves } from '../../main/services/annex-staged-file-saves';
import { fileVersion } from '../../main/services/annex-file-identity';
const posixIt = it.skipIf(process.platform === 'win32');
let setDraft: ((value: string) => void) | undefined;
let forcedReceipt: 'unknown' | 'expired' | undefined;
let oldSession: string | undefined;
let saveSessions: string[];
let root: string; let target: string; let saves: StagedFileSaves; let session: string;
let failSync: boolean;
let dropCommit: boolean; let dropStatus: boolean; let commits: number;
const original = 'source\n'.repeat(100000);
const draft = 'é💛\n'.repeat(100000);
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-editor-save-'))); target = path.join(root, 'draft.txt');
  await fs.writeFile(target, original); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect: async () => {}, syncDirectory: async directory => { if (failSync) throw new Error('injected destination directory fsync failure'); const h = await fs.open(directory, 'r'); try { await h.sync(); } finally { await h.close(); } } });
  session = randomUUID(); commits = 0; forcedReceipt = undefined; oldSession = undefined; saveSessions = []; failSync = false; dropCommit = false; dropStatus = false;
  Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
  window.clubhouse.annexClient.fileOperation = vi.fn(async (_host, _project, req) => {
    if (req.op === 'stat') { const stat = await fs.stat(target); return { size: stat.size, isFile: true, isDirectory: false, modifiedAt: stat.mtimeMs, version: fileVersion(stat) }; }
    if (req.op === 'read') {
      const data = await fs.readFile(target); const version = fileVersion(await fs.stat(target));
      const offset = req.offset ?? 0; const part = data.subarray(offset, offset + 262144); const eof = offset + part.length === data.length;
      if (eof) saves.rememberRead('paired-host-target', target, version, session);
      return { data: part.toString('base64'), offset, length: part.length, total: data.length, eof, version, session };
    }
    if (req.op === 'saveCommit') { commits++; saveSessions.push(req.session!); }
    if (req.op === 'saveStatus' && req.session === oldSession && forcedReceipt) {
      if (forcedReceipt === 'expired') throw new Error('save_session_not_owned');
      return { session: req.session, state: 'unknown', offset: 0, reason: 'permanent_unknown' };
    }
    if (req.op === 'saveStatus' && dropStatus) { dropStatus = false; throw new Error('offline'); }
    const result = await saves.operation(target, req, 'paired-host-target', async () => {});
    if (req.op === 'saveCommit' && forcedReceipt && !oldSession) { oldSession = req.session; return { session: req.session, state: 'unknown', offset: 0, reason: 'unresolved_receipt' }; }
    if (req.op === 'saveCommit' && dropCommit) { dropCommit = false; throw new Error('response lost'); }
    return result;
  }) as typeof window.clubhouse.annexClient.fileOperation;
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
/** Hosts the file like the remote editors do: an open draft next to the unresolved-save review. */
function RemoteEditor({ files, text }: { files: ReturnType<typeof remoteFiles>; text: string }) {
  const [draftText, changeDraft] = React.useState(text);
  setDraft = changeDraft;
  return <>
    <textarea aria-label="Current draft" value={draftText} onChange={event => changeDraft(event.target.value)} />
    <RemoteSaveReconciliation files={files} filePath="draft.txt" />
  </>;
}
async function mount() {
  const projectId = randomUUID();
  const files = remoteFiles('host', projectId);
  render(<RemoteEditor files={files} text={await files.readFile('draft.txt')} />);
  return {
    notice: remoteSaveNotice(`remote||host||${projectId}`, '__remote__', 'draft.txt'),
    /** Resolves with the refusal, or null once the host took the text. */
    save: async (text: string): Promise<string | null> => {
      let refusal: string | null = null;
      await act(async () => {
        try { await files.writeFile('draft.txt', text); } catch (error) { refusal = (error as Error).message; }
      });
      return refusal;
    },
  };
}
posixIt('saves a >512 KiB UTF-8 draft through the remote files API and real staged host fixture', async () => {
  const { notice, save } = await mount();
  expect(notice).toContain('8 MiB');
  expect(await save(draft)).toBeNull();
  expect(commits).toBe(1); expect(await fs.readFile(target, 'utf8')).toBe(draft);
});
posixIt('opens and saves existing remote text beyond the local 1 MB limit', async () => {
  const largeOriginal = 'original text\n'.repeat(160000);
  const largeDraft = 'updated text\n'.repeat(160000);
  await fs.writeFile(target, largeOriginal);
  const { save } = await mount();
  expect(screen.getByLabelText('Current draft')).toHaveValue(largeOriginal);
  expect(await save(largeDraft)).toBeNull();
  expect(commits).toBe(1);
  expect(await fs.readFile(target, 'utf8')).toBe(largeDraft);
});

posixIt('queries a lost commit disposition on the next Save without replaying a mutation or losing the draft', async () => {
  const { save } = await mount();
  act(() => setDraft!(draft));
  dropCommit = true; dropStatus = true;
  expect(await save(draft)).toContain('Save outcome uncertain');
  expect(commits).toBe(1); expect(screen.getByLabelText('Current draft')).toHaveValue(draft);
  expect(await save(draft)).toBeNull();
  expect(commits).toBe(1); expect(await fs.readFile(target, 'utf8')).toBe(draft);
});

posixIt('keeps the draft after directory fsync fails following rename and reconciles through status only', async () => {
  const { save } = await mount();
  act(() => setDraft!(draft));
  failSync = true;
  expect(await save(draft)).toContain('commit_outcome_uncertain');
  expect(commits).toBe(1); expect(await fs.readFile(target, 'utf8')).toBe(draft);
  expect(screen.getByLabelText('Current draft')).toHaveValue(draft);
  failSync = false;
  expect(await save(draft)).toBeNull();
  expect(commits).toBe(1);
});

posixIt.each(['unknown', 'expired'] as const)('allows a distinct human-reviewed save after a %s receipt without resending the old commit', async state => {
  const { save } = await mount();
  forcedReceipt = state;
  expect(await save(draft)).not.toBeNull();
  expect(commits).toBe(1);
  const newerDraft = `${draft}newer unsent draft`;
  act(() => setDraft!(newerDraft));
  expect(await save(newerDraft)).not.toBeNull();
  expect(commits).toBe(1);
  expect(screen.getByLabelText('Current draft')).toHaveValue(newerDraft);
  fireEvent.click(screen.getByRole('button', { name: 'Review current host file' }));
  expect(await screen.findByRole('dialog', { name: 'Review host before a new save' })).toBeInTheDocument();
  expect(screen.getByLabelText('Current host file')).toHaveValue(draft);
  expect(screen.getByLabelText('Current draft')).toHaveValue(newerDraft);
  expect(commits).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Use this host version for a new save' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByLabelText('Current draft')).toHaveValue(newerDraft);
  expect(commits).toBe(1); // Accepting the review is not a save or a replay.
  expect(await save(newerDraft)).toBeNull();
  expect(commits).toBe(2);
  expect(saveSessions[0]).not.toBe(saveSessions[1]);
  expect(saveSessions.filter(id => id === oldSession)).toHaveLength(1);
  expect(await fs.readFile(target, 'utf8')).toBe(newerDraft);
});

it('keeps an unsupported-ownership large draft without upload or publication', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'getuid');
  try {
    Object.defineProperty(process, 'getuid', { configurable: true, value: undefined });
    const { notice, save } = await mount();
    expect(notice).toContain('unsupported_file_ownership_or_special_mode');
    act(() => setDraft!(draft));
    expect(await save(draft)).not.toBeNull();
    expect(commits).toBe(0);
    expect(await fs.readFile(target, 'utf8')).toBe(original);
    expect(screen.getByLabelText('Current draft')).toHaveValue(draft);
    expect(vi.mocked(window.clubhouse.annexClient.fileOperation).mock.calls.filter(([, , request]) => ['saveBegin', 'saveChunk', 'saveCommit'].includes(request.op))).toEqual([]);
    expect(await fs.readdir(root)).toEqual(['draft.txt']);
  } finally {
    if (descriptor) Object.defineProperty(process, 'getuid', descriptor);
    else Reflect.deleteProperty(process, 'getuid');
  }
});

it.each([
  ['linux', 'unsupported_linux_native_save_backend', 'This Linux host has no compatible native large-save backend'],
  ['win32', 'unsupported_windows_native_save_guarantees', 'This Windows host cannot yet verify file identity, preserve security metadata'],
] as const)('keeps a refused %s large-save draft and sends no mutation', async (platform, reason, message) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), linuxBackend: null });
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    expect(await saves.operation(target, { op: 'saveCheck' }, 'paired-host-target', async () => {})).toMatchObject({ supported: false, reason });
    const { notice, save } = await mount();
    expect(notice).toContain(message);
    act(() => setDraft!(draft));
    const refusal = await save(draft);
    expect(screen.getByRole('textbox', { name: 'Current draft' })).toHaveValue(draft);
    expect(refusal).toContain(message);
    expect(refusal).toContain('Host file unchanged; draft retained');
    const requests = vi.mocked(window.clubhouse.annexClient.fileOperation).mock.calls.map(([, , request]) => request.op);
    expect(requests.filter(op => ['write', 'saveBegin', 'saveChunk', 'saveCommit', 'saveAbort'].includes(op))).toEqual([]);
    expect(commits).toBe(0);
  } finally { Object.defineProperty(process, 'platform', descriptor); }
  expect(await fs.readFile(target, 'utf8')).toBe(original);
  expect(await fs.readdir(root)).toEqual(['draft.txt']);
});
