import { describe, it, expect } from 'vitest';
import type { ChatEvent } from '../../shared/chat';
import { MOBILE_SLASH_COMMANDS_MAX, latestSlashCommands, remoteChatEvent, remoteSlashCommands } from './annex-chat-echo';
import contract from '../../../test/fixtures/annex-mobile/file-attachments-v1.json';

const base = { v: 1, agentId: 'a', sessionId: 's', seq: 3, ts: 1 } as const;
const userMessage = (content: unknown[]): ChatEvent => ({ ...base, type: 'user_message', data: { messageId: 'm', clientCommandId: 'c', source: 'annex', delivery: 'prompt', content } } as unknown as ChatEvent);

describe('remoteChatEvent (#2453)', () => {
  it('keeps opaque references and original display names with a filename fallback for older clients', () => {
    const event = userMessage([{ type: 'file', path: '/private/staging.txt', name: 'Original.txt', attachment: contract.descriptors[0] }]);
    const out = remoteChatEvent(event) as Extract<ChatEvent, { type: 'user_message' }>;
    expect(out.data.content[0]).toEqual({ ...contract.legacy.block, attachment: contract.descriptors[0] });
    expect(JSON.stringify(out)).not.toContain('/private');
  });
  it('sends a question and its answers with long ids in full (#2676)', () => {
    const id = ` ${'q'.repeat(65534)} `;
    const question = { ...base, type: 'question', data: { requestId: 'r', questions: [{ id, prompt: id }] } } as unknown as ChatEvent;
    const resolved = { ...base, type: 'question_resolved', data: { requestId: 'r', answers: { [id]: 'a' } } } as unknown as ChatEvent;
    expect(remoteChatEvent(question)).toBe(question);
    expect(remoteChatEvent(resolved)).toBe(resolved);
  });
  it('turns user images into mediaRefs and never sends absolute paths or inline bytes', () => {
    const ref = `${'ab'.repeat(32)}.png`;
    const event = userMessage([
      { type: 'text', text: 'look' },
      { type: 'image', mimeType: 'image/png', path: '/Users/me/Library/Application Support/Clubhouse/chat-attachments/a/x.png', mediaRef: ref, width: 4, height: 5 },
      { type: 'image', mimeType: 'image/jpeg', path: 'C:\\Users\\me\\AppData\\pasted.jpg', data: 'QUJD' },
      { type: 'image', mimeType: 'image/png', uri: 'data:image/png;base64,QUJD' },
      { type: 'image', mimeType: 'image/png', uri: 'https://example.com/a.png' },
      { type: 'file', path: '/Users/me/project/notes.txt' },
    ]);
    const out = remoteChatEvent(event);
    expect(out).toEqual({ ...event, data: { ...(event as Extract<ChatEvent, { type: 'user_message' }>).data, content: [
      { type: 'text', text: 'look' },
      { type: 'image', mimeType: 'image/png', mediaRef: ref, width: 4, height: 5, path: 'x.png' },
      { type: 'image', mimeType: 'image/jpeg', path: 'pasted.jpg' },
      { type: 'image', mimeType: 'image/png' },
      { type: 'image', mimeType: 'image/png', uri: 'https://example.com/a.png' },
      { type: 'file', path: 'notes.txt' },
    ] } });
    const wire = JSON.stringify(out);
    expect(wire).not.toMatch(/\/Users|C:\\\\|QUJD|chat-attachments/);
  });

  it('passes other events, and text-only messages, through untouched', () => {
    const text = userMessage([{ type: 'text', text: 'hi' }]);
    expect(remoteChatEvent(text)).toBe(text);
    const other = { ...base, type: 'agent_message', data: { messageId: 'm', text: '/Users/me' } } as unknown as ChatEvent;
    expect(remoteChatEvent(other)).toBe(other);
  });
});

describe('slash commands for phones', () => {
  const commands = (list: unknown[]): ChatEvent => ({ ...base, type: 'commands_available', data: { commands: list } } as unknown as ChatEvent);

  it('keeps name, short description, hint and startOnly; drops names that would not run', () => {
    expect(remoteSlashCommands([
      { name: 'compact', description: 'Compact\n  the context', startOnly: true },
      { name: 'review', inputHint: '<pr>', startOnly: false },
      { name: 'skill', description: 'x'.repeat(400), inputHint: '   ' },
      { name: '' }, { name: 'two words' }, { name: 'n'.repeat(65) },
      { name: 'extra', description: 'd', source: 'project', path: '/Users/me/.claude/commands/extra.md' } as never,
    ])).toEqual([
      { name: 'compact', description: 'Compact the context', startOnly: true },
      { name: 'review', inputHint: '<pr>' },
      { name: 'skill', description: `${'x'.repeat(159)}…` },
      { name: 'extra', description: 'd' },
    ]);
  });

  it('caps the list', () => {
    const many = Array.from({ length: MOBILE_SLASH_COMMANDS_MAX + 5 }, (_, i) => ({ name: `c${i}` }));
    expect(remoteSlashCommands(many)).toHaveLength(MOBILE_SLASH_COMMANDS_MAX);
  });

  it('bounds commands_available as broadcast, and folds the latest for snapshots', () => {
    const first = commands([{ name: 'old' }]);
    const second = commands([{ name: 'new', description: 'y'.repeat(200) }]);
    expect((remoteChatEvent(second) as Extract<ChatEvent, { type: 'commands_available' }>).data.commands).toEqual([{ name: 'new', description: `${'y'.repeat(159)}…` }]);
    expect(latestSlashCommands([first, second])).toEqual([{ name: 'new', description: `${'y'.repeat(159)}…` }]);
    expect(latestSlashCommands([first])).toEqual([{ name: 'old' }]);
    expect(latestSlashCommands([])).toEqual([]);
  });
});

describe('remoteChatEvent: queue_state delivery_unknown (#5187)', () => {
  const queueState = (status: string, reason?: string) => ({ ...base, type: 'queue_state',
    data: { queuedMessageIds: ['q2'], transition: { messageIds: ['q1'], status, ...(reason && { reason }) } } } as unknown as ChatEvent);
  it('sends failed + reason, never the new status, and leaves the local event unknown', () => {
    const local = queueState('delivery_unknown');
    const out = remoteChatEvent(local);
    expect(out.data).toEqual({ queuedMessageIds: ['q2'], transition: { messageIds: ['q1'], status: 'failed', reason: 'delivery_unknown' } });
    expect(JSON.stringify(out)).not.toContain('"status":"delivery_unknown"');
    expect(local.data).toMatchObject({ transition: { status: 'delivery_unknown' } });
  });
  it('passes every older status through untouched', () => {
    for (const status of ['queued', 'dispatching', 'delivered', 'failed', 'removed']) {
      const event = queueState(status);
      expect(remoteChatEvent(event)).toBe(event);
    }
  });
});
