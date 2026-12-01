import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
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
let onSave: ((value: string) => Promise<boolean>) | undefined;
vi.mock('./builtin/files/MonacoEditor', () => ({
  MonacoEditor: ({ onSave: callback }: { onSave: typeof onSave }) => { onSave = callback; return <div data-testid="editor">draft editor</div>; },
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
  session = randomUUID(); commits = 0; failSync = false; dropCommit = false; dropStatus = false; onSave = undefined;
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
    if (req.op === 'saveCommit') commits++;
    if (req.op === 'saveStatus' && dropStatus) { dropStatus = false; throw new Error('offline'); }
    const result = await saves.operation(target, req, 'paired-host-target', async () => {});
    if (req.op === 'saveCommit' && dropCommit) { dropCommit = false; throw new Error('response lost'); }
    return result;
  }) as typeof window.clubhouse.annexClient.fileOperation;
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
function mount() {
  const api = createMockAPI({ context: { mode: 'project', projectId: `remote||host||${randomUUID()}`, projectPath: '__remote__' }, ui: { ...createMockAPI().ui, showError: vi.fn() } });
  render(<FileViewer api={api} />);
  act(() => fileState.openTab('draft.txt', { preview: false }));
  return api;
}
it('saves a >512 KiB UTF-8 draft through the normal remote editor and real staged host fixture', async () => {
  mount(); await waitFor(() => expect(onSave).toBeTypeOf('function'));
  expect(screen.getByRole('note')).toHaveTextContent('8 MiB');
  let outcome: unknown;
  await act(async () => { outcome = await onSave!(draft); });
  expect(outcome).toBe(true); expect(commits).toBe(1); expect(await fs.readFile(target, 'utf8')).toBe(draft);
  expect(fileState.getTabByPath('draft.txt')?.isDirty).toBe(false);
});
it('queries a lost commit disposition on the next Save without replaying a mutation or losing the draft', async () => {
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

it('keeps the normal editor draft dirty after directory fsync fails following rename and reconciles through status only', async () => {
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
