import { removeTestTempDir } from '../../../test/temp-dir';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID, webcrypto } from 'crypto';
import { FileViewer, clearFileCache } from './builtin/files/FileViewer';
import { fileState } from './builtin/files/state';
import { createMockAPI } from './testing';
import { StagedFileSaves } from '../../main/services/annex-staged-file-saves';
import { fileVersion } from '../../main/services/annex-file-identity';
import { useAgentStore } from '../stores/agentStore';
import { useChromeStore } from '../chrome/chromeStore';
const posixIt = it.skipIf(process.platform === 'win32');
let setDraft: ((value: string) => void) | undefined;
let forcedReceipt: 'unknown' | 'expired' | undefined;
let oldSession: string | undefined;
let saveSessions: string[];
let onSave: ((value: string) => Promise<boolean>) | undefined;
vi.mock('./builtin/files/MonacoEditor', () => ({
  MonacoEditor: ({ onSave: callback, value }: { onSave: typeof onSave; value: string }) => { const [draftText, changeDraft] = React.useState(value); onSave = callback; setDraft = changeDraft; return <div data-testid="editor"><textarea aria-label="Current draft" value={draftText} onChange={event => changeDraft(event.target.value)} /></div>; },
  disposeModel: vi.fn(), disposeAllModels: vi.fn(), disposeCleanModels: vi.fn(), updateSavedContent: vi.fn(), getModelContent: vi.fn(), isModelDirty: vi.fn(() => false), getOrCreateModel: vi.fn(),
}));
let root: string; let target: string; let saves: StagedFileSaves; let session: string;
let failSync: boolean;
let dropCommit: boolean; let dropStatus: boolean; let commits: number;
const original = 'source\n'.repeat(100000);
const draft = 'é💛\n'.repeat(100000);
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'remote-editor-save-'))); target = path.join(root, 'draft.txt');
  await fs.writeFile(target, original); saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), inspect: async () => {}, syncDirectory: async directory => { if (failSync) throw new Error('injected destination directory fsync failure'); const h = await fs.open(directory, 'r'); try { await h.sync(); } finally { await h.close(); } } });
  session = randomUUID(); commits = 0; forcedReceipt = undefined; oldSession = undefined; saveSessions = []; failSync = false; dropCommit = false; dropStatus = false; onSave = undefined;
  Object.defineProperty(crypto, 'subtle', { configurable: true, value: webcrypto.subtle });
  fileState.reset(); clearFileCache(); useAgentStore.setState({ activeAgentId: null }); useChromeStore.setState({ projectScopeId: null });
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
afterEach(async () => { await removeTestTempDir(root); });
function mount() {
  const api = createMockAPI({ context: { mode: 'project', projectId: `remote||host||${randomUUID()}`, projectPath: '__remote__' }, ui: { ...createMockAPI().ui, showError: vi.fn() } });
  render(<FileViewer api={api} />);
  act(() => fileState.openTab('draft.txt', { preview: false }));
  return api;
}
posixIt('saves a >512 KiB UTF-8 draft through the normal remote editor and real staged host fixture', async () => {
  mount(); await waitFor(() => expect(onSave).toBeTypeOf('function'));
  expect(screen.getByRole('note')).toHaveTextContent('8 MiB');
  let outcome: unknown;
  await act(async () => { outcome = await onSave!(draft); });
  expect(outcome).toBe(true); expect(commits).toBe(1); expect(await fs.readFile(target, 'utf8')).toBe(draft);
  expect(fileState.getTabByPath('draft.txt')?.isDirty).toBe(false);
});
posixIt('opens and saves existing remote text beyond the local 1 MB limit', async () => {
  const largeOriginal = 'original text\n'.repeat(160000);
  const largeDraft = 'updated text\n'.repeat(160000);
  await fs.writeFile(target, largeOriginal);
  mount(); await waitFor(() => expect(onSave).toBeTypeOf('function'));
  expect(screen.getByLabelText('Current draft')).toHaveValue(largeOriginal);
  let outcome: unknown;
  await act(async () => { outcome = await onSave!(largeDraft); });
  expect(outcome).toBe(true); expect(commits).toBe(1);
  expect(await fs.readFile(target, 'utf8')).toBe(largeDraft);
});

posixIt('queries a lost commit disposition on the next Save without replaying a mutation or losing the draft', async () => {
  const api = mount(); await waitFor(() => expect(onSave).toBeTypeOf('function'));
  const tab = fileState.getTabByPath('draft.txt')!; act(() => fileState.setTabDirty(tab.id, true));
  dropCommit = true; dropStatus = true;
  let outcome: unknown;
  await act(async () => { outcome = await onSave!(draft); });
  expect(outcome).toBe(false); expect(commits).toBe(1); expect(fileState.getTab(tab.id)?.isDirty).toBe(true);
  expect(api.ui.showError).toHaveBeenCalledWith(expect.stringContaining('Save outcome uncertain'));
  expect(screen.getByTestId('editor')).toBeInTheDocument();
  await act(async () => { outcome = await onSave!(draft); });
  expect(outcome).toBe(true); expect(commits).toBe(1); expect(await fs.readFile(target, 'utf8')).toBe(draft);
});

posixIt('keeps the normal editor draft dirty after directory fsync fails following rename and reconciles through status only', async () => {
  const api = mount(); await waitFor(() => expect(onSave).toBeTypeOf('function'));
  const tab = fileState.getTabByPath('draft.txt')!; act(() => fileState.setTabDirty(tab.id, true));
  failSync = true;
  let outcome: unknown;
  await act(async () => { outcome = await onSave!(draft); });
  expect(outcome).toBe(false); expect(commits).toBe(1); expect(await fs.readFile(target, 'utf8')).toBe(draft);
  expect(fileState.getTab(tab.id)?.isDirty).toBe(true);
  expect(api.ui.showError).toHaveBeenCalledWith(expect.stringContaining('commit_outcome_uncertain'));
  expect(screen.getByTestId('editor')).toBeInTheDocument();
  failSync = false;
  await act(async () => { outcome = await onSave!(draft); });
  expect(outcome).toBe(true); expect(commits).toBe(1); expect(fileState.getTab(tab.id)?.isDirty).toBe(false);
});

posixIt.each(['unknown', 'expired'] as const)('allows a distinct human-reviewed save after a %s receipt without resending the old commit', async state => {
  mount(); await waitFor(() => expect(onSave).toBeTypeOf('function'));
  forcedReceipt = state;
  let outcome: unknown;
  await act(async () => { outcome = await onSave!(draft); });
  expect(outcome).toBe(false); expect(commits).toBe(1);
  const newerDraft = `${draft}newer unsent draft`;
  act(() => setDraft!(newerDraft));
  await act(async () => { outcome = await onSave!(newerDraft); });
  expect(outcome).toBe(false); expect(commits).toBe(1);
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
  await act(async () => { outcome = await onSave!(newerDraft); });
  expect(outcome).toBe(true); expect(commits).toBe(2);
  expect(saveSessions[0]).not.toBe(saveSessions[1]);
  expect(saveSessions.filter(id => id === oldSession)).toHaveLength(1);
  expect(await fs.readFile(target, 'utf8')).toBe(newerDraft);
});

it('keeps an unsupported-ownership large draft dirty without upload or publication', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'getuid');
  try {
    Object.defineProperty(process, 'getuid', { configurable: true, value: undefined });
    mount(); await waitFor(() => expect(onSave).toBeTypeOf('function'));
    await waitFor(() => expect(screen.getByRole('note')).toHaveTextContent('unsupported_file_ownership_or_special_mode'));
    const tab = fileState.getTabByPath('draft.txt')!;
    act(() => { setDraft!(draft); fileState.setTabDirty(tab.id, true); });
    let outcome: unknown;
    await act(async () => { outcome = await onSave!(draft); });
    expect(outcome).toBe(false); expect(commits).toBe(0);
    expect(await fs.readFile(target, 'utf8')).toBe(original);
    expect(screen.getByLabelText('Current draft')).toHaveValue(draft);
    expect(fileState.getTab(tab.id)?.isDirty).toBe(true);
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
] as const)('keeps a refused %s large-save draft dirty and sends no mutation', async (platform, reason, message) => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  saves = new StagedFileSaves({ journalRoot: () => path.join(root, 'journal'), linuxBackend: null });
  try {
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    expect(await saves.operation(target, { op: 'saveCheck' }, 'paired-host-target', async () => {})).toMatchObject({ supported: false, reason });
    const api = mount();
    await waitFor(() => expect(onSave).toBeTypeOf('function'));
    await waitFor(() => expect(screen.getByRole('note')).toHaveTextContent(message));
    const tab = fileState.getTabByPath('draft.txt')!;
    act(() => { setDraft!(draft); fileState.setTabDirty(tab.id, true); });
    let outcome: boolean | undefined;
    await act(async () => { outcome = await onSave!(draft); });
    expect(outcome).toBe(false);
    expect(screen.getByRole('textbox', { name: 'Current draft' })).toHaveValue(draft);
    expect(fileState.getTab(tab.id)?.isDirty).toBe(true);
    expect(api.ui.showError).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(api.ui.showError).toHaveBeenCalledWith(expect.stringContaining('Host file unchanged; draft retained'));
    const requests = vi.mocked(window.clubhouse.annexClient.fileOperation).mock.calls.map(([, , request]) => request.op);
    expect(requests.filter(op => ['write', 'saveBegin', 'saveChunk', 'saveCommit', 'saveAbort'].includes(op))).toEqual([]);
    expect(commits).toBe(0);
  } finally { Object.defineProperty(process, 'platform', descriptor); }
  expect(await fs.readFile(target, 'utf8')).toBe(original);
  expect(await fs.readdir(root)).toEqual(['draft.txt']);
});
