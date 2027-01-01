import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { ChatEventDraft, ChatFileAttachment } from '../../../shared/chat';
import { CHAT_FILE_MAX_BYTES, SENT_FILE_TTL_MS, SENT_FILE_PREVIEW_MAX_BYTES, SENT_FILE_REFERENCE_MAX, CHAT_FILE_PREVIEW_TEXT_MAX_BYTES } from '../../../shared/chat';
import { readSentFile, SENT_FILE_CAPTURE_TIMEOUT_MS, withSentFileAttachments } from './chat-sent-files';
import { resolveLocalPath } from './chat-media';
import { remoteChatEvent } from '../annex-chat-echo';
import contract from '../../../../test/fixtures/annex-mobile/file-attachments-v1.json';

const state = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.root } }));
vi.mock('crypto', async original => { const actual = await original<typeof import('crypto')>(); return { ...actual, randomUUID: vi.fn(actual.randomUUID) }; });
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, open: vi.fn(actual.open) }; });
vi.mock('./chat-media', async original => { const actual = await original<typeof import('./chat-media')>(); return { ...actual, resolveLocalPath: vi.fn(actual.resolveLocalPath) }; });
beforeEach(async () => { state.root = await fsp.mkdtemp(path.join(os.tmpdir(), 'sent-file-')); });
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await fsp.rm(state.root, { force: true, recursive: true }); });
const draft = (file: string, name = 'Original.txt'): ChatEventDraft => ({ type: 'user_message', data: { messageId: 'message', content: [{ type: 'file', path: file, name }], source: 'user', delivery: 'prompt' } });
const capture = async (file: string, name?: string) => {
  const event = await withSentFileAttachments('agent', 'session', draft(file, name));
  if (event.type !== 'user_message' || event.data.content[0].type !== 'file') throw new Error('No file');
  return { event, attachment: event.data.content[0].attachment! };
};

const indexDir = () => path.join(state.root, 'sent-file-references');
const referenceFile = (number: number) => path.join(indexDir(), `att_00000000-0000-4000-8000-${number.toString(16).padStart(12, '0')}.json`);

it('prunes expired private records even when the count is below the cap', async () => {
  await fsp.mkdir(indexDir());
  const expired = referenceFile(1), recent = referenceFile(2);
  await fsp.writeFile(expired, 'private path metadata'); await fsp.writeFile(recent, 'recent metadata');
  const old = new Date(Date.now() - SENT_FILE_TTL_MS - 60_000); await fsp.utimes(expired, old, old);
  const file = path.join(state.root, 'file.txt'); await fsp.writeFile(file, 'sent');
  expect((await capture(file)).attachment).toBeDefined();
  await expect(fsp.stat(expired)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fsp.readFile(recent, 'utf8')).toBe('recent metadata');
  expect(await fsp.readdir(indexDir())).toHaveLength(2);
});

it('evicts the oldest record before admitting the 1001st reference', async () => {
  await fsp.mkdir(indexDir());
  for (let number = 1; number <= SENT_FILE_REFERENCE_MAX; number++) await fsp.writeFile(referenceFile(number), 'private metadata');
  const old = new Date(Date.now() - 60_000); await fsp.utimes(referenceFile(1), old, old);
  const file = path.join(state.root, 'file.txt'); await fsp.writeFile(file, 'sent');
  expect((await capture(file)).attachment).toBeDefined();
  expect(await fsp.readdir(indexDir())).toHaveLength(SENT_FILE_REFERENCE_MAX);
  await expect(fsp.stat(referenceFile(1))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await fsp.readFile(referenceFile(2), 'utf8')).toBe('private metadata');
}, 20_000); // writes 1,000 real reference files to disk, then the capture lists them and evicts the oldest

it('tolerates metadata-only changes and legacy ctime, but refuses a same-bytes replacement inode', async () => {
  const file = path.join(state.root, 'file.txt'); await fsp.writeFile(file, 'same bytes');
  const { attachment } = await capture(file);
  const recordFile = path.join(indexDir(), attachment.ref + '.json');
  const record = JSON.parse(await fsp.readFile(recordFile, 'utf8'));
  record.identity = JSON.stringify([...JSON.parse(record.identity), 123]); // Legacy record, whose ctime no longer matches.
  await fsp.writeFile(recordFile, JSON.stringify(record));
  await fsp.chmod(file, 0o600);
  expect((await readSentFile('agent', attachment.ref, 'session', true, () => true)).status).toBe('available');
  const replacement = path.join(state.root, 'replacement.txt'); await fsp.writeFile(replacement, 'same bytes');
  await fsp.unlink(file); await fsp.rename(replacement, file);
  expect((await readSentFile('agent', attachment.ref, 'session', true, () => true)).status).toBe('changed');
});

it.each(['é', '界', '😀'])('cuts a long text preview before a partial UTF-8 %s character', async character => {
  const file = path.join(state.root, 'file.txt');
  const prefix = 'a'.repeat(CHAT_FILE_PREVIEW_TEXT_MAX_BYTES - 1);
  await fsp.writeFile(file, prefix + character + 'tail');
  const { attachment } = await capture(file);
  expect(await readSentFile('agent', attachment.ref, 'session', true, () => true)).toMatchObject({ status: 'available', preview: { text: prefix, truncated: true } });
});

it('returns busy for a third concurrent read and releases both slots after completion', async () => {
  const file = path.join(state.root, 'file.txt'); await fsp.writeFile(file, 'sent');
  const { attachment } = await capture(file), real = await fsp.realpath(file);
  let release!: (value: string) => void;
  const paused = new Promise<string>(resolve => { release = resolve; });
  vi.mocked(resolveLocalPath).mockClear().mockReturnValueOnce(paused).mockReturnValueOnce(paused);
  const first = readSentFile('agent', attachment.ref, 'session', true, () => true);
  const second = readSentFile('agent', attachment.ref, 'session', true, () => true);
  try {
    await vi.waitFor(() => expect(resolveLocalPath).toHaveBeenCalledTimes(2));
    expect(await readSentFile('agent', attachment.ref, 'session', true, () => true)).toEqual({ version: 1, status: 'busy' });
  } finally {
    release(real);
    expect((await Promise.all([first, second])).map(result => result.status)).toEqual(['available', 'available']);
  }
  expect((await readSentFile('agent', attachment.ref, 'session', true, () => true)).status).toBe('available');
});

it('releases a stalled capture after one deadline without late references or further file reads', async () => {
  vi.useFakeTimers();
  let release!: (value: string) => void;
  vi.mocked(resolveLocalPath).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const message = draft('/Volumes/stalled/file.txt');
  const result = withSentFileAttachments('agent', 'session', message);
  await vi.advanceTimersByTimeAsync(SENT_FILE_CAPTURE_TIMEOUT_MS);
  expect(await result).toEqual(message);
  // A later event can proceed while the stalled OS lookup is still pending.
  const text: ChatEventDraft = { type: 'user_message', data: { messageId: 'next', content: [{ type: 'text', text: 'next event' }], source: 'user', delivery: 'prompt' } };
  expect(await withSentFileAttachments('agent', 'session', text)).toBe(text);
  release('/Volumes/stalled/file.txt');
  await Promise.resolve(); await Promise.resolve();
  expect(fsp.open).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps same-basename files distinct, preserves original names and reuses the reference in replay/history', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T00:00:00.000Z'));
  const attachments: ChatFileAttachment[] = [];
  const echoes = [];
  for (let i = 0; i < 2; i++) {
    const dir = path.join(state.root, `outside-agent-${i}`); await fsp.mkdir(dir);
    const file = path.join(dir, 'staging.txt'); await fsp.writeFile(file, i ? 'second' : 'first');
    vi.mocked(randomUUID).mockReturnValueOnce(`00000000-0000-4000-8000-00000000000${i + 1}`);
    const captured = await capture(file, 'Original.txt'); attachments.push(captured.attachment);
    const event = { v: 2 as const, agentId: 'agent', sessionId: 'session', seq: i + 1, ts: Date.now(), ...captured.event } as import('../../../shared/chat').ChatEvent;
    echoes.push(remoteChatEvent(event));
    expect(remoteChatEvent(JSON.parse(JSON.stringify(event)))).toEqual(remoteChatEvent(event));
    const result = await readSentFile('agent', captured.attachment.ref, 'session', true, () => true);
    expect(result).toEqual(contract.reads[i].response.body);
  }
  expect(attachments).toEqual(contract.descriptors);
  expect(attachments[0].ref).not.toBe(attachments[1].ref);
  expect(JSON.stringify(echoes)).not.toContain(state.root);
  // No in-memory lookup state: a new module instance after relaunch reads the same private record.
  vi.resetModules();
  const reloaded = await import('./chat-sent-files');
  expect(await reloaded.readSentFile('agent', attachments[0].ref, 'session', false, () => true)).toEqual(contract.historical.response.body);
});

it('refuses a cross-agent/session reference and reports changed, expired and missing explicitly', async () => {
  const file = path.join(state.root, 'file.txt'); await fsp.writeFile(file, 'sent');
  const { attachment } = await capture(file);
  expect(await readSentFile('other', attachment.ref, 'session', true, () => true)).toEqual(contract.crossAgent);
  expect((await readSentFile('agent', attachment.ref, 'other-session', true, () => true)).status).toBe('refused');
  await fsp.writeFile(file, 'replacement');
  expect(await readSentFile('agent', attachment.ref, 'session', true, () => true)).toEqual(contract.changed);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(attachment.expiresAt) + SENT_FILE_TTL_MS);
  expect(await readSentFile('agent', attachment.ref, 'session', true, () => true)).toEqual(contract.expired);
  vi.restoreAllMocks(); await fsp.rm(file);
  expect((await readSentFile('agent', attachment.ref, 'session', true, () => true)).status).toBe('missing');
});

it('withholds bytes when authorization ends during the file read', async () => {
  const file = path.join(state.root, 'file.txt'); await fsp.writeFile(file, 'private content');
  const { attachment } = await capture(file);
  const real = await fsp.realpath(file);
  let authorized = true;
  let intercepted = false;
  const originalOpen = vi.mocked(fsp.open).getMockImplementation()!;
  vi.mocked(fsp.open).mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
    const handle = await originalOpen(...args);
    if (String(args[0]) === real) {
      const original = handle.read.bind(handle);
      vi.spyOn(handle, 'read').mockImplementation(async (...readArgs: any[]) => { const result = await (original as any)(...readArgs); intercepted = true; authorized = false; return result; });
    }
    return handle;
  });
  expect(await readSentFile('agent', attachment.ref, 'session', true, () => authorized)).toEqual({ version: 1, status: 'refused' });
  expect(intercepted).toBe(true);
  expect(authorized).toBe(false);
});

it('bounds previews and distinguishes unsupported files, while refusing network/device and model-provided references', async () => {
  const file = path.join(state.root, 'large.pdf'); await fsp.writeFile(file, Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(SENT_FILE_PREVIEW_MAX_BYTES)]));
  const { attachment } = await capture(file);
  expect(attachment.availability).toBe('too_large');
  expect(await readSentFile('agent', attachment.ref, 'session', true, () => true)).toMatchObject({ status: 'too_large' });
  await fsp.writeFile(file, Buffer.from([0, 1, 2]));
  const unsupported = await capture(file); expect(unsupported.attachment.availability).toBe('unsupported');
  const source = draft('//server/share/file');
  expect(await withSentFileAttachments('agent', 'session', source)).toEqual(source);
  const forged = draft(file);
  if (forged.type !== 'user_message' || forged.data.content[0].type !== 'file') throw new Error('No file');
  forged.data.source = 'mcp'; forged.data.content[0].attachment = attachment;
  const sanitized = await withSentFileAttachments('agent', 'session', forged);
  if (sanitized.type !== 'user_message') throw new Error('No message');
  expect(sanitized.data.content[0]).not.toHaveProperty('attachment');
});

it('returns changed when readVersion detects an unsupported replacement or mid-read change', async () => {
  const file = path.join(state.root, 'file.txt'); await fsp.writeFile(file, 'sent');
  const { attachment } = await capture(file);
  const real = await fsp.realpath(file);
  const originalOpen = vi.mocked(fsp.open).getMockImplementation()!;
  let mode: 'non-file' | 'oversized' | 'short-read' | 'identity-changed' = 'non-file';
  vi.mocked(fsp.open).mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
    const handle = await originalOpen(...args);
    if (String(args[0]) === real) {
      if (mode === 'non-file') {
        const originalStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation(async (): Promise<any> => {
          const st = await originalStat();
          return { ...st, isFile: () => false };
        });
      } else if (mode === 'oversized') {
        const originalStat = handle.stat.bind(handle);
        vi.spyOn(handle, 'stat').mockImplementation(async (): Promise<any> => {
          const st = await originalStat();
          return { ...st, isFile: () => true, size: CHAT_FILE_MAX_BYTES + 1 };
        });
      } else if (mode === 'short-read') {
        vi.spyOn(handle, 'read').mockImplementation(async (...readArgs: any[]): Promise<any> => ({ bytesRead: 0, buffer: readArgs[0] }));
      } else if (mode === 'identity-changed') {
        const originalStat = handle.stat.bind(handle);
        let calls = 0;
        vi.spyOn(handle, 'stat').mockImplementation(async (): Promise<any> => {
          const st = await originalStat();
          return ++calls === 1 ? st : { ...st, isFile: () => true, mtimeMs: st.mtimeMs + 1000 };
        });
      }
    }
    return handle;
  });
  try {
    for (const nextMode of ['non-file', 'oversized', 'short-read', 'identity-changed'] as const) {
      mode = nextMode;
      expect(await readSentFile('agent', attachment.ref, 'session', true, () => true)).toEqual({ version: 1, status: 'changed' });
    }
  } finally {
    vi.mocked(fsp.open).mockImplementation(originalOpen);
  }
});

it.each(['changed', 'unsupported'])('returns unreadable when fsp.open rejects with a plain Error(%j)', async message => {
  const file = path.join(state.root, 'file.txt'); await fsp.writeFile(file, 'sent');
  const { attachment } = await capture(file);
  const real = await fsp.realpath(file);
  const originalOpen = vi.mocked(fsp.open).getMockImplementation()!;
  vi.mocked(fsp.open).mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
    if (String(args[0]) === real) throw new Error(message);
    return originalOpen(...args);
  });
  try {
    expect(await readSentFile('agent', attachment.ref, 'session', true, () => true)).toEqual({ version: 1, status: 'unreadable' });
  } finally {
    vi.mocked(fsp.open).mockImplementation(originalOpen);
  }
});
