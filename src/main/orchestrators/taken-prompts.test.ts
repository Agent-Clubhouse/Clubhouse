/** What each CLI's own evidence says of a prompt. Records are the shapes real CLIs wrote, with other text. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const shell = vi.hoisted(() => ({ env: {} as Record<string, string> }));
vi.mock('../util/shell', async (importActual) => ({ ...await importActual<typeof import('../util/shell')>(), getShellEnvironment: () => shell.env }));

import { ClaudeCodeProvider } from './claude-code-provider';
import { CodexCliProvider } from './codex-cli-provider';
import { CopilotCliProvider } from './copilot-cli-provider';

const AT = '2026-12-31T01:19:11.843Z';
const at = Date.parse(AT);

describe('prompt hooks', () => {
  it('Copilot gives the prompt its agent takes', () => {
    const provider = new CopilotCliProvider();
    expect(provider.promptHookNamesTaken).toBe(true);
    expect(provider.parseHookEvent({ hook_event_name: 'userPromptSubmitted', prompt: 'one\ntwo' })).toMatchObject({ prompt: 'one\ntwo' });
    expect(provider.parseHookEvent({ hook_event_name: 'userPromptSubmitted' })).not.toHaveProperty('prompt');
    expect(provider.parseHookEvent({ hook_event_name: 'sessionStart', prompt: 'one', initialPrompt: 'one' })).not.toHaveProperty('prompt');
  });

  it('Claude and Codex do not: theirs also run for a prompt that is only queued', () => {
    for (const provider of [new ClaudeCodeProvider(), new CodexCliProvider()]) {
      expect(provider.parseHookEvent({ hook_event_name: 'UserPromptSubmit', prompt: 'one' })).not.toHaveProperty('prompt');
      expect(provider).not.toHaveProperty('promptHookNamesTaken');
    }
  });
});

describe('Claude session records', () => {
  const read = (record: unknown) => new ClaudeCodeProvider().takenPrompt(record);

  it('names a prompt a turn took, and one the running turn took from the queue', () => {
    expect(read({ type: 'user', timestamp: AT, promptSource: 'typed', message: { role: 'user', content: 'one\ntwo' } })).toEqual({ text: 'one\ntwo', at });
    expect(read({ type: 'attachment', timestamp: AT, attachment: { type: 'queued_command', prompt: 'one\ntwo', commandMode: 'prompt' } })).toEqual({ text: 'one\ntwo', at });
  });

  it.each([
    [{ type: 'queue-operation', operation: 'enqueue', content: 'one', timestamp: AT }],
    [{ type: 'attachment', timestamp: AT, attachment: { type: 'queued_command', prompt: 'one', commandMode: 'task-notification' } }],
    [{ type: 'user', timestamp: AT, message: { role: 'user', content: [{ type: 'tool_result', content: 'one' }] } }],
    [{ type: 'user', message: { role: 'user', content: 'one' } }],
    [null], ['one'], [{}],
  ])('ignores %j', (record) => { expect(read(record)).toBeUndefined(); });
});

describe('Codex session records', () => {
  const item = (type: string, content: unknown) => ({ type: 'event_msg', timestamp: AT, payload: { type: 'item_completed', item: { type, content } } });
  const read = (record: unknown) => new CodexCliProvider().takenPrompt(record);

  it('names the text of a completed user message', () => {
    expect(read(item('UserMessage', [{ type: 'text', text: 'one\ntwo', text_elements: [] }]))).toEqual({ text: 'one\ntwo', at });
    expect(read(item('AgentMessage', [{ type: 'text', text: 'one' }]))).toBeUndefined();
    expect(read({ type: 'event_msg', payload: { type: 'item_completed' } })).toBeUndefined();
    expect(read(null)).toBeUndefined();
  });

  describe('sessions of a folder', () => {
    let home: string;
    const rollout = (day: string, id: string, cwd: string, writtenAt: number) => {
      const dir = path.join(home, 'sessions', '2026', '12', day);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `rollout-2026-12-${day}T10-00-00-01a2c9b1-c397-7e23-86d0-${id}.jsonl`);
      fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { cwd, timestamp: AT } }) + '\n');
      fs.utimesSync(file, writtenAt / 1000, writtenAt / 1000);
      return file;
    };
    beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-')); shell.env = { CODEX_HOME: home }; });
    afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

    it('finds those written since then, a resumed older one included, and no other folder\'s', async () => {
      const work = path.join(path.sep, 'work', 'one');
      const resumed = rollout('02', '000000000001', work, at + 1_000);
      const fresh = rollout('30', '000000000002', work, at + 2_000);
      rollout('30', '000000000003', work, at - 1_000);
      rollout('30', '000000000004', path.join(path.sep, 'work', 'two'), at + 2_000);
      expect((await new CodexCliProvider().sessionFilesSince(work, at)).sort()).toEqual([resumed, fresh].sort());
    });
  });
});
