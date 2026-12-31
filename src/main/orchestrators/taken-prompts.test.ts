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
import { cwdKey } from './copilot-session-store';

const AT = '2026-12-31T01:19:11.843Z';
const at = Date.parse(AT);
const paths = (...folders: string[]) => new Set(folders.map(folder => cwdKey(folder)));

describe('Copilot session records', () => {
  const read = (record: unknown) => new CopilotCliProvider().takenPrompt(record);
  const message = (data: object, extra: object = {}) => ({ type: 'user.message', timestamp: AT, data, ...extra });

  it('names a message with the turn that took it', () => {
    expect(read(message({ content: 'one\ntwo', delivery: 'idle', turnId: '0' }))).toEqual({ text: 'one\ntwo', at });
    expect(read(message({ content: 'one', delivery: 'steering', turnId: '3' }))).toEqual({ text: 'one', at });
  });

  it.each([
    ['no turn took', message({ content: 'one', delivery: 'queued' })],
    ['a subagent took', message({ content: 'one', turnId: '0' }, { agentId: 'sub' })],
    ['has no time', { type: 'user.message', data: { content: 'one', turnId: '0' } }],
    ['is a reply', { type: 'assistant.message', timestamp: AT, data: { content: 'one', turnId: '0' } }],
    ['is empty', null],
  ])('ignores a record that %s', (_name, record) => { expect(read(record)).toBeUndefined(); });

  describe('sessions of a folder', () => {
    let home: string;
    const session = (id: string, cwd: string, writtenAt?: number) => {
      const dir = path.join(home, 'session-state', `d54807b6-d53a-4f8f-9adf-${id}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'workspace.yaml'), `cwd: ${JSON.stringify(cwd)}\ncreated_at: ${AT}\n`);
      const file = path.join(dir, 'events.jsonl');
      if (writtenAt !== undefined) { fs.writeFileSync(file, ''); fs.utimesSync(file, writtenAt / 1000, writtenAt / 1000); }
      return file;
    };
    beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-home-')); shell.env = { COPILOT_HOME: home }; });
    afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

    it('finds those written since then, and no other folder\'s', async () => {
      const work = path.join(path.sep, 'work', 'one');
      const written = [session('000000000001', work, at + 1_000), session('000000000002', work, at + 2_000)];
      session('000000000003', work, at - 1_000);
      session('000000000004', path.join(path.sep, 'work', 'two'), at + 2_000);
      session('000000000005', work);
      expect((await new CopilotCliProvider().sessionFilesSince(paths(work), at)).sort()).toEqual(written);
    });

    it('finds none without a store', async () => {
      expect(await new CopilotCliProvider().sessionFilesSince(paths('/work/one'), at)).toEqual([]);
    });
  });
});

describe('Claude session records', () => {
  const read = (record: unknown) => new ClaudeCodeProvider().takenPrompt(record);

  it('names a prompt a turn took, and one the running turn took from the queue', () => {
    expect(read({ type: 'user', timestamp: AT, promptSource: 'typed', message: { role: 'user', content: 'one\ntwo' } })).toEqual({ text: 'one\ntwo', at });
    expect(read({ type: 'attachment', timestamp: AT, attachment: { type: 'queued_command', prompt: 'one\ntwo', commandMode: 'prompt' } })).toEqual({ text: 'one\ntwo', at });
  });

  it.each([
    [{ type: 'queue-operation', operation: 'enqueue', content: '<pasted_content id="a1">\none\n</pasted_content id="a1">', timestamp: AT }],
    [{ type: 'attachment', timestamp: AT, attachment: { type: 'queued_command', prompt: 'one', commandMode: 'task-notification' } }],
    [{ type: 'user', timestamp: AT, message: { role: 'user', content: [{ type: 'tool_result', content: 'one' }] } }],
    [{ type: 'user', message: { role: 'user', content: 'one' } }],
    [null], ['one'], [{}],
  ])('ignores %j', (record) => { expect(read(record)).toBeUndefined(); });
});

describe('a paste in Claude session records', () => {
  const taken = (prompt: string) => [
    { type: 'user', timestamp: AT, message: { role: 'user', content: prompt } },
    { type: 'attachment', timestamp: AT, attachment: { type: 'queued_command', prompt, commandMode: 'prompt' } },
  ].map((record) => new ClaudeCodeProvider().takenPrompt(record)?.text);
  const wrapped = (text: string, id = 'f5d6', end = id) => `\n\n<pasted_content id="${id}">\n${text}\n</pasted_content id="${end}">\n`;

  it('gives the pasted text when the prompt is nothing else', () => {
    expect(taken(wrapped('one\n\ntwo'))).toEqual(['one\n\ntwo', 'one\n\ntwo']);
    const inner = wrapped('two', 'b2');
    expect(taken(wrapped(inner))).toEqual([inner, inner]);
  });

  it.each([
    ['text was typed around it', `please ${wrapped('one')}`],
    ['text was typed after it', `${wrapped('one')} thanks`],
    ['its ids differ', wrapped('one', 'a1', 'b2')],
  ])('leaves the prompt as it is when %s', (_name, prompt) => { expect(taken(prompt)).toEqual([prompt, prompt]); });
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
      expect((await new CodexCliProvider().sessionFilesSince(paths(work), at)).sort()).toEqual([resumed, fresh].sort());
    });

    it('finds a session of a linked folder under either path', async () => {
      const [real, link] = ['real', 'link'].map(name => path.join(home, name));
      const written = [rollout('30', '000000000005', real, at + 1_000), rollout('30', '000000000006', link, at + 1_000)];
      expect((await new CodexCliProvider().sessionFilesSince(paths(link, real), at)).sort()).toEqual(written);
    });
  });
});
