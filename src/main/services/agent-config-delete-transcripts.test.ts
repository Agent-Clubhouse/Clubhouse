/** Both delete paths remove the deleted agent's transcripts (#4485), on real files in a temp folder. */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CHAT_CONTRACT_VERSION, type ChatEvent } from '../../shared/chat';

const m = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => m.root, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn(), withSettingsSurface: (_surface: string, _principal: string, run: () => unknown) => run() }));
vi.mock('./managed-agents/delivery-records', () => ({ forgetDelivery: vi.fn() }));
vi.mock('./grant-requests', () => ({ dropGrantRequestsFor: vi.fn() }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn(async () => []) }));
vi.mock('./git-service', () => ({ isInsideGitRepo: async () => false }));

import { clearAgentConfigCache, deleteDurable, deleteForce, deleteUnregister, flushAllAgentConfigs, peekDurableConfigs, setDeletionCleanup } from './agent-config';
import { appendChatEvent, flushAllTranscripts, resetTranscriptCache, transcriptPath } from './agent-runtime/chat-transcript';

const GONE = 'durable_1_gone';
const KEPT = 'durable_2_kept';
let project = '';

const folder = (id: string) => path.dirname(transcriptPath(id, 's1'));
const event = (agentId: string, seq: number): ChatEvent => ({ v: CHAT_CONTRACT_VERSION, agentId, sessionId: 's1', seq, ts: seq, type: 'session_state', data: { state: 'idle' } });
const row = (id: string) => ({ id, name: id, color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z' });

function seed(id: string): void {
  fs.mkdirSync(path.join(folder(id), 'media'), { recursive: true });
  fs.writeFileSync(transcriptPath(id, 's1'), JSON.stringify(event(id, 1)) + '\n');
  fs.writeFileSync(transcriptPath(id), JSON.stringify(event(id, 1)) + '\n');
  fs.writeFileSync(path.join(folder(id), 'media', 'left.tmp'), 'x');
}

beforeEach(() => {
  m.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'delete-transcripts-')));
  project = path.join(m.root, 'project');
  fs.mkdirSync(path.join(project, '.clubhouse'), { recursive: true });
  fs.writeFileSync(path.join(project, '.clubhouse', 'agents.json'), JSON.stringify([row(GONE), row(KEPT)]));
  seed(GONE);
  seed(KEPT);
});

afterEach(async () => {
  await flushAllTranscripts();
  await flushAllAgentConfigs();
  resetTranscriptCache();
  clearAgentConfigCache();
  removeTestTempDirSync(m.root);
});

describe('deleting an agent removes its transcripts (#4485)', () => {
  const paths: Array<[string, () => Promise<unknown>]> = [
    ['delete', () => deleteDurable(project, GONE)],
    ['force delete', async () => expect((await deleteForce(project, GONE)).ok).toBe(true)],
    ['remove from list', async () => expect((await deleteUnregister(project, GONE)).ok).toBe(true)],
  ];

  it.each(paths)('%s removes the folder and the legacy log, and no other agent\'s', async (_name, run) => {
    await run();
    expect(fs.existsSync(folder(GONE))).toBe(false);
    expect(fs.existsSync(transcriptPath(GONE))).toBe(false);
    expect(fs.existsSync(transcriptPath(KEPT, 's1'))).toBe(true);
    expect(fs.existsSync(transcriptPath(KEPT))).toBe(true);
    expect(fs.existsSync(path.join(folder(KEPT), 'media', 'left.tmp'))).toBe(true);
  });

  it.each(paths)('%s with an index save pending does not bring the folder back', async (_name, run) => {
    await appendChatEvent(event(GONE, 2));
    await run();
    await flushAllTranscripts();
    expect(fs.existsSync(folder(GONE))).toBe(false);
  });

  it.each(paths)('%s removes nothing through a linked agent folder, and still deletes the agent', async (_name, run) => {
    const outside = path.join(m.root, 'outside');
    fs.renameSync(folder(GONE), outside);
    // A junction needs no privilege on Windows.
    fs.symlinkSync(outside, folder(GONE), 'junction');
    await run();
    await flushAllAgentConfigs();
    expect(fs.existsSync(path.join(outside, 'media', 'left.tmp'))).toBe(true);
    expect(fs.existsSync(path.join(outside, 's1.jsonl'))).toBe(true);
    expect(fs.lstatSync(folder(GONE)).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(transcriptPath(GONE))).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(project, '.clubhouse', 'agents.json'), 'utf-8')) as Array<{ id: string }>;
    expect(saved.map((agent) => agent.id)).toEqual([KEPT]);
  });

  it.each(paths)('%s ends its connections once it is gone, and succeeds when that fails (#4598)', async (_name, run) => {
    const ended: unknown[] = [];
    const undo = setDeletionCleanup(async (id) => {
      ended.push([id, (await peekDurableConfigs(project)).map((agent) => agent.id)]);
      throw new Error('ENOSPC');
    });
    try { await run(); } finally { undo(); }
    expect(ended).toEqual([[GONE, [KEPT]]]);
    expect(fs.existsSync(folder(GONE))).toBe(false);
  });

  it('removing from a project that doesn\'t list the agent leaves its transcripts and connections', async () => {
    const ended = vi.fn(async () => {});
    const undo = setDeletionCleanup(ended);
    const other = path.join(m.root, 'other');
    fs.mkdirSync(path.join(other, '.clubhouse'), { recursive: true });
    fs.writeFileSync(path.join(other, '.clubhouse', 'agents.json'), '[]');
    try { await deleteUnregister(other, GONE); await deleteDurable(other, GONE); } finally { undo(); }
    expect(ended).not.toHaveBeenCalled();
    expect(fs.existsSync(transcriptPath(GONE, 's1'))).toBe(true);
    expect(fs.existsSync(transcriptPath(GONE))).toBe(true);
  });
});
