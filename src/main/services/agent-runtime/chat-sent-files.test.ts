import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { ChatEventDraft, ChatFileAttachment } from '../../../shared/chat';
import { SENT_FILE_TTL_MS, SENT_FILE_PREVIEW_MAX_BYTES } from '../../../shared/chat';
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
