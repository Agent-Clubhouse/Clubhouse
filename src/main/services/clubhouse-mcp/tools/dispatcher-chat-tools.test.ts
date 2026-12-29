import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpToolHandler } from '../types';
import type { ChannelResult, HandOffResult } from '../../dispatcher/dispatcher-channel';
import { McpArgError } from './validation';

const tools = vi.hoisted(() => new Map<string, { definition: Record<string, unknown>; handler: McpToolHandler; options: unknown }>());

const env = vi.hoisted(() => ({
  appLog: vi.fn(),
  handOffToDispatcher: vi.fn<(_agentId: string, _request: string, _requestId?: string) => Promise<HandOffResult>>(),
  deliverToChat: vi.fn<(_agentId: string, _payload: Record<string, unknown>) => Promise<ChannelResult & { held?: 'later' | 'never'; reason?: string; note?: string }>>(),
  presentToDispatcherChat: vi.fn<(_agentId: string, _payload: Record<string, unknown>) => Promise<ChannelResult>>(),
  readDispatcherMemory: vi.fn<(_page?: string) => Promise<unknown>>(),
  writeDispatcherMemory: vi.fn<(_page: string, _text: string) => Promise<unknown>>(),
  readDispatcherAbilities: vi.fn<() => Promise<unknown>>(),
  capabilitiesText: vi.fn<(_abilities: unknown) => string>(),
  noteRequestDone: vi.fn<(_requestId: string, _steps: string[]) => number | null>(),
}));

vi.mock('../tool-registry', () => ({
  registerGlobalTool: (name: string, definition: Record<string, unknown>, handler: McpToolHandler, options: unknown) => {
    tools.set(name, { definition, handler, options });
  },
}));
vi.mock('../../log-service', () => ({ appLog: (...args: unknown[]) => env.appLog(...args) }));
vi.mock('../../dispatcher/dispatcher-channel', () => ({
  handOffToDispatcher: (agentId: string, request: string, requestId?: string) => env.handOffToDispatcher(agentId, request, requestId),
  deliverToChat: (agentId: string, payload: Record<string, unknown>) => env.deliverToChat(agentId, payload),
  presentToDispatcherChat: (agentId: string, payload: Record<string, unknown>) => env.presentToDispatcherChat(agentId, payload),
}));
vi.mock('../../dispatcher/dispatcher-memory-reader', async (original) => {
  const actual = await original<typeof import('../../dispatcher/dispatcher-memory-reader')>();
  return {
    MemoryReadError: actual.MemoryReadError,
    readDispatcherMemory: (page?: string) => env.readDispatcherMemory(page),
  };
});
vi.mock('../../dispatcher/dispatcher-memory-writer', () => ({
  writeDispatcherMemory: (page: string, text: string) => env.writeDispatcherMemory(page, text),
}));
vi.mock('../../dispatcher/dispatcher-teaching', () => ({
  readDispatcherAbilities: () => env.readDispatcherAbilities(),
}));
vi.mock('../../../../shared/dispatcher-teaching', () => ({
  capabilitiesText: (abilities: unknown) => env.capabilitiesText(abilities),
}));
vi.mock('../../dispatcher/dispatcher-requests', () => ({
  noteRequestDone: (requestId: string, steps: string[]) => env.noteRequestDone(requestId, steps),
}));

import { MemoryReadError } from '../../dispatcher/dispatcher-memory-reader';
import { MemoryWasResetError } from '../../dispatcher/dispatcher-memory-gate';
import { MAX_CHANNEL_TEXT, registerDispatcherChatTools } from './dispatcher-chat-tools';

function call(toolName: string, agentId: string, args: Record<string, unknown> = {}) {
  return tools.get(toolName)!.handler(agentId, args);
}

beforeEach(() => {
  tools.clear();
  env.appLog.mockReset();
  env.handOffToDispatcher.mockResolvedValue({ outcome: 'delivered', requestId: 'req_1' });
  env.deliverToChat.mockResolvedValue({ outcome: 'delivered' });
  env.presentToDispatcherChat.mockResolvedValue({ outcome: 'delivered' });
  env.readDispatcherMemory.mockResolvedValue({ page: 'index.md', text: 'Index', pages: [] });
  env.writeDispatcherMemory.mockResolvedValue({ page: 'topics/a.md', saved: true });
  env.readDispatcherAbilities.mockResolvedValue({ groups: [] });
  env.capabilitiesText.mockReturnValue('You can manage agents.');
  env.noteRequestDone.mockReturnValue(1);
  registerDispatcherChatTools();
});

afterEach(() => {
  tools.clear();
  vi.restoreAllMocks();
});

describe('dispatcher-chat-tools registration and scoping', () => {
  it('registers all five tools with exact groups and grant declarations', () => {
    expect(tools.get('start_work')?.options).toEqual({
      group: 'dispatcherChat',
      grant: { actions: ['agent.message'], target: 'self' },
    });
    expect(tools.get('read_memory')?.options).toEqual({
      group: ['dispatcher', 'dispatcherChat'],
      grant: { actions: ['agent.read'], target: 'self' },
    });
    expect(tools.get('write_memory')?.options).toEqual({
      group: 'dispatcher',
      grant: { actions: ['memory.write'], target: 'self' },
    });
    expect(tools.get('list_abilities')?.options).toEqual({
      group: 'dispatcherChat',
      grant: { actions: ['agent.read'], target: 'self' },
    });
    expect(tools.get('tell_user')?.options).toEqual({
      group: 'dispatcher',
      grant: { actions: ['user.notify'], target: 'app' },
    });
  });
});

describe('start_work', () => {
  it('trims request and request_id, enforces exact 8000-char and 100-char bounds, and formats new/again/already/default responses', async () => {
    expect(MAX_CHANNEL_TEXT).toBe(8_000);
    const maxReq = 'a'.repeat(8_000);
    const maxId = 'r'.repeat(100);
    const r1 = await call('start_work', 'chat_1', { request: `  ${maxReq}  `, request_id: `  ${maxId}  ` });
    expect(r1.isError).toBeUndefined();
    expect(env.handOffToDispatcher).toHaveBeenCalledWith('chat_1', maxReq, maxId);
    expect(r1.content[0].text).toContain('Request req_1 is under way.');

    env.handOffToDispatcher.mockResolvedValueOnce({ outcome: 'started', requestId: 'req_2', reuse: 'again' });
    const r2 = await call('start_work', 'chat_1', { request: 'retry task', request_id: '   ' });
    expect(r2.isError).toBeUndefined();
    expect(env.handOffToDispatcher).toHaveBeenLastCalledWith('chat_1', 'retry task', undefined);
    expect(r2.content[0].text).toContain('Request req_2 is under way again.');

    env.handOffToDispatcher.mockResolvedValueOnce({ outcome: 'delivered', requestId: 'req_3', reuse: 'already' });
    const r3 = await call('start_work', 'chat_1', { request: 'dup task' });
    expect(r3.isError).toBeUndefined();
    expect(r3.content[0].text).toContain("Request req_3 is already under way, so it wasn't handed off twice.");

    env.handOffToDispatcher.mockResolvedValueOnce({ outcome: 'delivered' });
    const r4 = await call('start_work', 'chat_1', { request: 'no id' });
    expect(r4.content[0].text).toContain('Request it is under way.');
  });

  it('rejects blank, over-limit request text, and over-limit request_id without calling handOffToDispatcher', async () => {
    const blank = await call('start_work', 'chat_1', { request: '   ' });
    expect(blank.isError).toBe(true);
    expect(blank.content[0].text).toContain('Missing required argument: request');

    const tooLong = await call('start_work', 'chat_1', { request: 'x'.repeat(8_001) });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.content[0].text).toContain('8001 characters');

    const badId = await call('start_work', 'chat_1', { request: 'ok', request_id: 'i'.repeat(101) });
    expect(badId.isError).toBe(true);
    expect(badId.content[0].text).toContain('request_id is not a request id');

    await expect(call('start_work', 'chat_1', { request: 42 })).rejects.toThrow(McpArgError);
    expect(env.handOffToDispatcher).not.toHaveBeenCalled();
  });

  it('reports channel failures with explicit or fallback error text', async () => {
    env.handOffToDispatcher.mockResolvedValueOnce({ outcome: 'off', error: 'Dispatcher is turned off.' });
    const r1 = await call('start_work', 'chat_1', { request: 'wake' });
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toBe('Dispatcher is turned off.');

    env.handOffToDispatcher.mockResolvedValueOnce({ outcome: 'undelivered' });
    const r2 = await call('start_work', 'chat_1', { request: 'wake' });
    expect(r2.isError).toBe(true);
    expect(r2.content[0].text).toBe('It could not be delivered.');
  });

  it('distinguishes chat_input_outcome_unknown from generic errors and logs warning', async () => {
    const unknownErr = Object.assign(new Error('restart race'), { code: 'chat_input_outcome_unknown' });
    env.handOffToDispatcher.mockRejectedValueOnce(unknownErr);
    const r1 = await call('start_work', 'chat_1', { request: 'deploy' });
    expect(r1.isError).toBe(true);
    expect(r1.content[0].text).toContain('Delivery unknown.');
    expect(r1.content[0].text).toContain("won't be resent automatically");
    expect(env.appLog).toHaveBeenCalledWith('core:mcp', 'warn', 'start_work failed', {
      meta: { agentId: 'chat_1', error: 'restart race' },
    });

    env.handOffToDispatcher.mockRejectedValueOnce(new Error('channel offline'));
    const r2 = await call('start_work', 'chat_1', { request: 'deploy' });
    expect(r2.isError).toBe(true);
    expect(r2.content[0].text).toBe('It could not be started: channel offline');
  });
});

describe('read_memory, write_memory, and list_abilities', () => {
  it('read_memory returns JSON, passes optional page, refuses MemoryReadError without prefix, and prefixes unexpected errors', async () => {
    const ok = await call('read_memory', 'chat_1', { page: 'agents/lead.md' });
    expect(ok.isError).toBeUndefined();
    expect(env.readDispatcherMemory).toHaveBeenCalledWith('agents/lead.md');
    expect(JSON.parse(ok.content[0].text!)).toEqual({ page: 'index.md', text: 'Index', pages: [] });

    await call('read_memory', 'disp_1', {});
    expect(env.readDispatcherMemory).toHaveBeenLastCalledWith(undefined);

    env.readDispatcherMemory.mockRejectedValueOnce(new MemoryReadError('Memory pages are .md files.'));
    const refused = await call('read_memory', 'chat_1', { page: '../secret' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe('Memory pages are .md files.');
    expect(env.appLog).not.toHaveBeenCalled();

    env.readDispatcherMemory.mockRejectedValueOnce(new Error('EIO'));
    const failed = await call('read_memory', 'chat_1', {});
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toBe('Memory could not be read: EIO');
    expect(env.appLog).toHaveBeenCalled();
  });

  it('write_memory trims page, preserves verbatim text (including empty string), validates missing/non-string text, and handles errors', async () => {
    const ok = await call('write_memory', 'disp_1', { page: '  topics/a.md  ', text: '  keep leading space\n' });
    expect(ok.isError).toBeUndefined();
    expect(env.writeDispatcherMemory).toHaveBeenCalledWith('topics/a.md', '  keep leading space\n');
    expect(JSON.parse(ok.content[0].text!)).toEqual({ page: 'topics/a.md', saved: true });

    const emptyText = await call('write_memory', 'disp_1', { page: 'topics/a.md', text: '' });
    expect(emptyText.isError).toBeUndefined();
    expect(env.writeDispatcherMemory).toHaveBeenLastCalledWith('topics/a.md', '');

    const blankPage = await call('write_memory', 'disp_1', { page: '   ', text: 'body' });
    expect(blankPage.isError).toBe(true);
    expect(blankPage.content[0].text).toBe('write_memory needs page and text.');

    const badText = await call('write_memory', 'disp_1', { page: 'topics/a.md', text: 123 });
    expect(badText.isError).toBe(true);
    expect(badText.content[0].text).toBe('write_memory needs page and text.');

    env.writeDispatcherMemory.mockRejectedValueOnce(new MemoryReadError('History is read only.'));
    const refused = await call('write_memory', 'disp_1', { page: 'history/x.md', text: 'x' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe('History is read only.');

    env.writeDispatcherMemory.mockRejectedValueOnce(new MemoryWasResetError());
    const reset = await call('write_memory', 'disp_1', { page: 'topics/a.md', text: 'x' });
    expect(reset.isError).toBe(true);
    expect(reset.content[0].text).toBe('Memory was just reset, so this was not saved. Read memory again before writing.');
    expect(env.appLog).not.toHaveBeenCalled();

    env.writeDispatcherMemory.mockRejectedValueOnce(new Error('ENOSPC'));
    const failed = await call('write_memory', 'disp_1', { page: 'topics/a.md', text: 'x' });
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toBe('Memory could not be written: ENOSPC');
  });

  it('list_abilities formats abilities text and prefixes errors', async () => {
    const ok = await call('list_abilities', 'chat_1', {});
    expect(ok.isError).toBeUndefined();
    expect(ok.content[0].text).toBe('You can manage agents.');

    env.readDispatcherAbilities.mockRejectedValueOnce(new Error('grants store broken'));
    const failed = await call('list_abilities', 'chat_1', {});
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toBe('Your permissions could not be read: grants store broken');
  });
});

describe('tell_user presentation, validation, done-step tracking, and triage responses', () => {
  it('routes presentation args to presentToDispatcherChat, rejects unknown args, and handles failures without logging targets', async () => {
    const ok = await call('tell_user', 'disp_1', {
      message: '  Review this preview  ',
      present_url: 'https://example.com/preview',
      present_title: 'Preview',
    });
    expect(ok.isError).toBeUndefined();
    expect(ok.content[0].text).toBe('Presentation request sent to the Dispatcher chat for its decision.');
    expect(env.presentToDispatcherChat).toHaveBeenCalledWith('disp_1', {
      url: 'https://example.com/preview',
      artifactPath: undefined,
      title: 'Preview',
      reason: 'Review this preview',
    });
    expect(env.deliverToChat).not.toHaveBeenCalled();

    // Valid artifact presentation with permitted optional fields forwards artifactPath cleanly without news/step side effects
    const artifactOk = await call('tell_user', 'disp_1', {
      message: '  Open report artifact  ',
      present_artifact_path: '/tmp/artifacts/report',
      present_title: 'Report',
      kind: 'routine',
      from: 'worker_1',
      request_id: 'req_7',
      done: ['step 1'],
    });
    expect(artifactOk.isError).toBeUndefined();
    expect(artifactOk.content[0].text).toBe('Presentation request sent to the Dispatcher chat for its decision.');
    expect(env.presentToDispatcherChat).toHaveBeenNthCalledWith(2, 'disp_1', {
      url: undefined,
      artifactPath: '/tmp/artifacts/report',
      title: 'Report',
      reason: 'Open report artifact',
    });
    expect(env.deliverToChat).not.toHaveBeenCalled();
    expect(env.noteRequestDone).not.toHaveBeenCalled();

    // Artifact path trigger with unknown argument is refused before forwarding
    const unknown = await call('tell_user', 'disp_1', {
      message: 'Open artifact',
      present_artifact_path: '/tmp/out',
      extra_field: 'sneaky',
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toBe('Unknown presentation argument.');
    expect(env.presentToDispatcherChat).toHaveBeenCalledTimes(2);

    // Channel failure and thrown error (redacted from appLog)
    env.presentToDispatcherChat.mockResolvedValueOnce({ outcome: 'refused', error: 'Panel closed.' });
    const refused = await call('tell_user', 'disp_1', { message: 'Show', present_title: 'Only Title' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toBe('Panel closed.');

    env.presentToDispatcherChat.mockRejectedValueOnce(new Error('credentials not allowed'));
    const threw = await call('tell_user', 'disp_1', { message: 'Show', present_url: 'https://user:pass@secret.test' });
    expect(threw.isError).toBe(true);
    expect(threw.content[0].text).toBe('Presentation request refused: credentials not allowed');
    expect(env.appLog).not.toHaveBeenCalled();
  });

  it('validates message, kind, request_id, and done constraints before delivering', async () => {
    const blankMsg = await call('tell_user', 'disp_1', { message: '   ' });
    expect(blankMsg.isError).toBe(true);

    const longMsg = await call('tell_user', 'disp_1', { message: 'm'.repeat(MAX_CHANNEL_TEXT + 1) });
    expect(longMsg.isError).toBe(true);

    const badKind = await call('tell_user', 'disp_1', { message: 'hi', kind: 'urgent' });
    expect(badKind.isError).toBe(true);
    expect(badKind.content[0].text).toContain('kind must be one of');

    const badReq = await call('tell_user', 'disp_1', { message: 'hi', request_id: 'r'.repeat(101) });
    expect(badReq.isError).toBe(true);

    const badDoneType = await call('tell_user', 'disp_1', { message: 'hi', request_id: 'req_1', done: ['valid step', 123] });
    expect(badDoneType.isError).toBe(true);
    expect(badDoneType.content[0].text).toBe('done must be a list of short lines.');

    const badDoneObj = await call('tell_user', 'disp_1', { message: 'hi', request_id: 'req_1', done: { a: 1 } });
    expect(badDoneObj.isError).toBe(true);

    const tooManySteps = await call('tell_user', 'disp_1', {
      message: 'hi',
      request_id: 'req_1',
      done: Array.from({ length: 11 }, (_, i) => `step ${i}`),
    });
    expect(tooManySteps.isError).toBe(true);
    expect(tooManySteps.content[0].text).toContain('11 steps; send at most 10');

    const doneWithoutReq = await call('tell_user', 'disp_1', { message: 'hi', done: 'Finished build' });
    expect(doneWithoutReq.isError).toBe(true);
    expect(doneWithoutReq.content[0].text).toContain('done needs request_id');

    expect(env.deliverToChat).not.toHaveBeenCalled();
    expect(env.noteRequestDone).not.toHaveBeenCalled();
  });

  it('notes single-string and array done steps (up to 10 non-blank), handles unknown request_id, and formats singular/plural notes', async () => {
    // Unknown request_id stops before deliverToChat
    env.noteRequestDone.mockReturnValueOnce(null);
    const missing = await call('tell_user', 'disp_1', { message: 'Done', request_id: 'req_missing', done: 'Step A' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain('There is no request req_missing');
    expect(env.deliverToChat).not.toHaveBeenCalled();

    // Exactly 10 non-blank steps + blank lines filtered out, singular vs plural wording
    const tenWithBlanks = [...Array.from({ length: 10 }, (_, i) => `  step ${i + 1}  `), '   ', ''];
    env.noteRequestDone.mockReturnValueOnce(2);
    env.deliverToChat.mockResolvedValueOnce({ outcome: 'delivered', note: 'Chat notified.' });
    const plural = await call('tell_user', 'disp_1', {
      message: '  All set.  ',
      kind: 'answer',
      from: '  worker_1  ',
      request_id: '  req_9  ',
      done: tenWithBlanks,
    });
    expect(plural.isError).toBeUndefined();
    expect(env.noteRequestDone).toHaveBeenCalledWith('req_9', Array.from({ length: 10 }, (_, i) => `step ${i + 1}`));
    expect(env.deliverToChat).toHaveBeenCalledWith('disp_1', {
      message: 'All set.',
      kind: 'answer',
      from: 'worker_1',
      request: 'req_9',
    });
    expect(plural.content[0].text).toBe('The user has it. Noted 2 steps done for request req_9. Chat notified.');

    // Single step string + singular "step"
    env.noteRequestDone.mockReturnValueOnce(1);
    const singular = await call('tell_user', 'disp_1', { message: 'Progress', request_id: 'req_9', done: '  Compiled  ' });
    expect(env.noteRequestDone).toHaveBeenLastCalledWith('req_9', ['Compiled']);
    expect(singular.content[0].text).toBe('The user has it. Noted 1 step done for request req_9.');

    // Blank-only done or omitted done with request_id must not call noteRequestDone
    env.noteRequestDone.mockClear();
    const blankDone = await call('tell_user', 'disp_1', { message: 'Ping', from: '   ', done: ['   '] });
    expect(blankDone.isError).toBeUndefined();
    expect(env.noteRequestDone).not.toHaveBeenCalled();
    expect(env.deliverToChat).toHaveBeenLastCalledWith('disp_1', { message: 'Ping' });
    expect(blankDone.content[0].text).toBe('The user has it.');

    const reqWithoutDone = await call('tell_user', 'disp_1', { message: 'Working on it', request_id: 'req_9' });
    expect(reqWithoutDone.isError).toBeUndefined();
    expect(env.noteRequestDone).not.toHaveBeenCalled();
    expect(env.deliverToChat).toHaveBeenLastCalledWith('disp_1', { message: 'Working on it', request: 'req_9' });
    expect(reqWithoutDone.content[0].text).toBe('The user has it.');
  });

  it('formats held later, held never, channel failures, and delivery exceptions accurately', async () => {
    env.deliverToChat.mockResolvedValueOnce({ outcome: 'delivered', held: 'later', reason: 'Queued for summary.' });
    const laterCustom = await call('tell_user', 'disp_1', { message: 'Routine', kind: 'routine' });
    expect(laterCustom.isError).toBeUndefined();
    expect(laterCustom.content[0].text).toBe('Not shown yet. Queued for summary.');

    env.deliverToChat.mockResolvedValueOnce({ outcome: 'delivered', held: 'later' });
    const laterDefault = await call('tell_user', 'disp_1', { message: 'Routine', kind: 'routine' });
    expect(laterDefault.content[0].text).toBe('Not shown yet. Held for the next check-in summary.');

    env.deliverToChat.mockResolvedValueOnce({ outcome: 'delivered', held: 'never', reason: 'Duplicate news.' });
    const neverCustom = await call('tell_user', 'disp_1', { message: 'Repeat' });
    expect(neverCustom.content[0].text).toBe('Not shown. Duplicate news.');

    env.deliverToChat.mockResolvedValueOnce({ outcome: 'delivered', held: 'never' });
    const neverDefault = await call('tell_user', 'disp_1', { message: 'Empty' });
    expect(neverDefault.content[0].text).toBe('Not shown. It was held back.');

    env.deliverToChat.mockResolvedValueOnce({ outcome: 'stopping', error: 'Chat shutting down.' });
    const failed = await call('tell_user', 'disp_1', { message: 'Important', kind: 'needs_user' });
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toBe('Chat shutting down.');

    env.deliverToChat.mockRejectedValueOnce(new Error('IPC broken'));
    const threw = await call('tell_user', 'disp_1', { message: 'Important', kind: 'check_in' });
    expect(threw.isError).toBe(true);
    expect(threw.content[0].text).toBe('It could not be delivered: IPC broken');
  });
});
