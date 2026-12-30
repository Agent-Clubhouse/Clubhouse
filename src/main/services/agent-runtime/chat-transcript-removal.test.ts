/** Removing a deleted agent's transcripts (#4485), on real files in a temp folder. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import { withDeleteReview, type DeleteReviewProgress } from '../delete-review-guard';
import * as path from 'path';
import { CHAT_CONTRACT_VERSION, type ChatEvent } from '../../../shared/chat';

const m = vi.hoisted(() => ({
  root: '',
  afterLstat: undefined as undefined | ((file: string) => void),
  rm: undefined as undefined | ((file: string) => void),
}));
vi.mock('electron', () => ({ app: { getPath: () => m.root } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs', async original => {
  const actual = await original<typeof import('fs')>();
  return { ...actual, promises: await import('fs/promises') };
});
vi.mock('fs/promises', async (importActual) => {
  const actual = await importActual<typeof import('fs/promises')>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const stat = await actual.lstat(...args);
      m.afterLstat?.(String(args[0]));
      return stat;
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      m.rm?.(String(args[0]));
      return actual.rm(...args);
    },
  };
});

import {
  appendChatEvent, chatTranscriptHead, chatTranscriptRoot, flushAllTranscripts, listChatSessions,
  readChatTranscript, removeAgentTranscripts, resetTranscriptCache, transcriptPath,
} from './chat-transcript';
import { appLog } from '../log-service';

const ID = 'durable_1_gone';
const folder = (id: string) => path.dirname(transcriptPath(id, 's1'));
const state = (seq: number, sessionId = 's1'): ChatEvent => ({ v: CHAT_CONTRACT_VERSION, agentId: ID, sessionId, seq, ts: seq, type: 'session_state', data: { state: 'idle' } });
const started = (sessionId: string): ChatEvent => ({ v: CHAT_CONTRACT_VERSION, agentId: ID, sessionId, seq: 1, ts: 5, type: 'session_started', data: { driver: 'claude-sdk', provider: 'claude-code', cwd: m.root, resumed: false } }) as ChatEvent;
/** Directory links need no privilege on Windows as junctions. */
const linkFolder = (target: string, link: string) => fs.symlinkSync(target, link, 'junction');

let outside = '';
beforeEach(() => {
  m.afterLstat = undefined;
  m.rm = undefined;
  m.root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-removal-')));
  outside = path.join(m.root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep.jsonl'), 'keep\n');
  fs.mkdirSync(chatTranscriptRoot(), { recursive: true });
  fs.writeFileSync(path.join(m.root, 'agent-logs', 'headless.jsonl'), 'keep\n');
});

afterEach(() => {
  m.afterLstat = undefined;
  m.rm = undefined;
  resetTranscriptCache();
  fs.rmSync(m.root, { recursive: true, force: true });
});

describe('removeAgentTranscripts', () => {
  it('drops a late write and answers reads without creating the folder', async () => {
    await appendChatEvent(state(1));
    const queued = appendChatEvent(state(2));
    await removeAgentTranscripts(ID);
    await queued;
    await appendChatEvent(state(3));
    expect(await readChatTranscript(ID, { sessionId: 's1' })).toEqual([]);
    expect(await listChatSessions(ID)).toEqual([]);
    expect(await chatTranscriptHead(ID)).toEqual({ sessionId: null, lastSeq: 0 });
    expect((await chatTranscriptHead(ID, 's1')).lastSeq).toBe(0);
    await flushAllTranscripts();
    expect(fs.existsSync(folder(ID))).toBe(false);
    expect(fs.existsSync(transcriptPath(ID))).toBe(false);
  });

  it('records again when the same agent starts a new session', async () => {
    await removeAgentTranscripts(ID);
    await appendChatEvent(started('s2'));
    await appendChatEvent(state(2, 's2'));
    expect((await readChatTranscript(ID)).map((e) => e.seq)).toEqual([1, 2]);
  });

  it('stays removed when a session start was already queued', async () => {
    const queued = appendChatEvent(started('s2'));
    const removal = removeAgentTranscripts(ID);
    await Promise.all([queued, removal]);
    await appendChatEvent(state(2, 's2'));
    await flushAllTranscripts();
    expect(fs.existsSync(folder(ID))).toBe(false);
    expect(fs.existsSync(transcriptPath(ID))).toBe(false);
  });

  it('records a session start queued right after the removal', async () => {
    await appendChatEvent(state(1));
    const removal = removeAgentTranscripts(ID);
    const queued = appendChatEvent(started('s2'));
    await Promise.all([removal, queued]);
    expect((await readChatTranscript(ID, { sessionId: 's2' })).map((e) => e.type)).toEqual(['session_started']);
    expect(fs.existsSync(transcriptPath(ID, 's1'))).toBe(false);
  });

  it('checks each inspected entry immediately before requesting its removal', async () => {
    await appendChatEvent(state(1));
    const legacy = transcriptPath(ID);
    fs.writeFileSync(legacy, 'legacy\n');
    let inspected: string | undefined;
    let checked: string | undefined;
    const requests: Array<[string, string | undefined]> = [];
    m.afterLstat = (file) => { inspected = file; };
    m.rm = (file) => { requests.push([file, checked]); };

    await removeAgentTranscripts(ID, () => {
      checked = inspected;
      queueMicrotask(() => { checked = undefined; });
    });

    expect(requests).toEqual([[folder(ID), folder(ID)], [legacy, legacy]]);
    expect(fs.existsSync(folder(ID))).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
  });

  it.each([
    ['queued writes', 0],
    ['the first folder inspection', 1],
    ['the final folder inspection', 2],
  ] as const)('keeps transcripts writable when the review expires during %s', async (_wait, expiryInspection) => {
    await appendChatEvent(state(1));
    const dir = folder(ID);
    const legacy = transcriptPath(ID);
    fs.writeFileSync(legacy, 'legacy\n');
    const refusal = new Error('Review expired');
    let current = true;
    let inspections = 0;
    m.afterLstat = (file) => {
      if (file === dir && ++inspections === expiryInspection) current = false;
    };
    const rm = vi.fn();
    m.rm = rm;
    const queued = appendChatEvent(state(2));
    const removal = removeAgentTranscripts(ID, () => { if (!current) throw refusal; });
    if (expiryInspection === 0) current = false;

    await Promise.all([queued, expect(removal).rejects.toBe(refusal)]);

    expect(rm).not.toHaveBeenCalled();
    expect(appLog).not.toHaveBeenCalled();
    expect(fs.readFileSync(legacy, 'utf-8')).toBe('legacy\n');
    await appendChatEvent(state(3));
    expect((await readChatTranscript(ID, { sessionId: 's1' })).map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('passes through expiry during legacy inspection after the folder was removed', async () => {
    await appendChatEvent(state(1));
    const legacy = transcriptPath(ID);
    fs.writeFileSync(legacy, 'legacy\n');
    const refusal = new Error('Review expired');
    let current = true;
    m.afterLstat = (file) => { if (file === legacy) current = false; };
    const rm = vi.fn();
    m.rm = rm;

    const progress = new Set<DeleteReviewProgress>();
    const check = () => { if (!current) throw refusal; };
    await expect(withDeleteReview(async () => {}, () => removeAgentTranscripts(ID, check),
      undefined, check, { force: false, progress })).rejects.toBe(refusal);
    expect([...progress]).toEqual(['transcripts']);

    expect(rm).toHaveBeenCalledExactlyOnceWith(folder(ID));
    expect(appLog).not.toHaveBeenCalled();
    expect(fs.readFileSync(legacy, 'utf-8')).toBe('legacy\n');
    await appendChatEvent(state(2));
    expect(fs.existsSync(folder(ID))).toBe(false);
  });

  it.each(['', '.', '..', '../outside', '..\\outside', 'durable_1_gone/../..', 'a/b'])('refuses the id %j and removes nothing', async (id) => {
    await appendChatEvent(state(1));
    await removeAgentTranscripts(id);
    expect(fs.existsSync(transcriptPath(ID, 's1'))).toBe(true);
    expect(fs.existsSync(path.join(outside, 'keep.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(m.root, 'agent-logs', 'headless.jsonl'))).toBe(true);
    expect(vi.mocked(appLog)).toHaveBeenCalledWith('core:chat', 'warn', expect.stringContaining('plain name'), expect.anything());
  });

  it('refuses a linked agent folder and leaves what it points at', async () => {
    linkFolder(outside, folder(ID));
    await removeAgentTranscripts(ID);
    expect(fs.lstatSync(folder(ID)).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'keep.jsonl'), 'utf-8')).toBe('keep\n');
  });

  it('refuses a legacy log that isn\'t an ordinary file', async () => {
    linkFolder(outside, transcriptPath(ID));
    await removeAgentTranscripts(ID);
    expect(fs.lstatSync(transcriptPath(ID)).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(outside, 'keep.jsonl'))).toBe(true);
  });

  it('does not follow a link inside the folder', async () => {
    await appendChatEvent(state(1));
    linkFolder(outside, path.join(folder(ID), 'media'));
    await removeAgentTranscripts(ID);
    expect(fs.existsSync(folder(ID))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'keep.jsonl'))).toBe(true);
  });

  it('leaves a legacy name that another agent id would share', async () => {
    fs.writeFileSync(transcriptPath('a_b'), 'keep\n');
    await removeAgentTranscripts('a:b');
    expect(fs.existsSync(transcriptPath('a_b'))).toBe(true);
  });

  it.each(['folder inspection', 'removal request'] as const)('logs a failed %s during ordinary cleanup', async (phase) => {
    await appendChatEvent(state(1));
    await flushAllTranscripts();
    const failure = Object.assign(new Error('locked'), { code: 'EBUSY' });
    if (phase === 'folder inspection') {
      let inspections = 0;
      m.afterLstat = (file) => { if (file === folder(ID) && ++inspections === 2) throw failure; };
    } else {
      m.rm = () => { throw failure; };
    }
    await expect(removeAgentTranscripts(ID)).resolves.toBeUndefined();
    expect(vi.mocked(appLog)).toHaveBeenCalledWith('core:chat', 'warn', expect.stringContaining('Could not remove'), expect.anything());
    expect(await fsp.readdir(folder(ID))).toContain('s1.jsonl');
    expect(await chatTranscriptHead(ID)).toEqual({ sessionId: null, lastSeq: 0 });
  });
});
