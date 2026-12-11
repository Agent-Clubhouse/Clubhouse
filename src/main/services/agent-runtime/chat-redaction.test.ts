/** A Codex answer withdrawn after it streamed leaves no copy in saved history (#3905). */
import { describe, it, expect, vi, afterAll } from 'vitest';
import * as fs from 'fs';

const tmpRoot = vi.hoisted(() => {
  const fs = require('fs') as typeof import('fs'); const os = require('os') as typeof import('os'); const path = require('path') as typeof import('path');
  return fs.mkdtempSync(path.join(os.tmpdir(), 'chat-redaction-'));
});
vi.mock('electron', () => ({ app: { getPath: () => tmpRoot } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn() }));

import type { ChatEvent } from '../../../shared/chat';
import { CodexChatEventMapper } from '../../orchestrators/adapters/codex-chat-events';
import type { ServerNotification } from '../../orchestrators/adapters/codex-protocol';
import { buildChatPage } from '../annex-chat-pages';
import { onChatEvent, onChatRedaction, type ChatRedaction } from './chat-event-bus';
import { ChatAgentRuntime } from './chat-runtime';
import { chatEventsToText } from './chat-text';
import { flushAllTranscripts, readChatTranscript, transcriptPath } from './chat-transcript';
import { FakeChatDriver } from './fake-chat-driver';

afterAll(async () => {
  await flushAllTranscripts();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const at = { threadId: 'fixture-thread', turnId: 'fixture-turn' };
const answer = (text: string) => ({ type: 'agentMessage' as const, id: 'm1', text, phase: 'final_answer' as const, memoryCitation: null, delivery: null, questions: null });
const block = { mode: 'block' as const, version: 1, reason: { kind: 'cyber' as const } };

describe('Codex answer blocked after it streamed (#3905)', () => {
  it('leaves no streamed text in the saved transcript or a page rebuilt from it', async () => {
    const mapper = new CodexChatEventMapper();
    const notifications: ServerNotification[] = [
      { method: 'item/started', params: { ...at, item: { ...answer(''), moderation: null }, startedAtMs: 1 } },
      { method: 'item/agentMessage/delta', params: { ...at, itemId: 'm1', delta: 'the moderated ' } },
      { method: 'item/agentMessage/delta', params: { ...at, itemId: 'm1', delta: 'answer' } },
      { method: 'item/completed', params: { ...at, completedAtMs: 2, item: { ...answer('the moderated answer'), moderation: { moderated: true, promptWellbeingResults: null, display: block } } } },
    ];
    const drafts = notifications.flatMap((notification) => mapper.mapNotification(notification));
    const driver = new FakeChatDriver('codex_app_server', 'codex-cli');
    const runtime = new ChatAgentRuntime({
      agentId: 'agent-1', provider: 'codex-cli', driverId: driver.id, cwd: '/repo', level: 'ask', idleTimeoutMs: 0, onEnded: vi.fn(),
      startSession: () => driver.start({ agentId: 'agent-1', provider: 'codex-cli', cwd: '/repo', binaryPath: '/bin/codex', level: 'ask' }),
    });
    const live: ChatEvent[] = [];
    const redactions: ChatRedaction[] = [];
    const offEvent = onChatEvent((event) => { live.push(event); });
    const offRedaction = onChatRedaction((redaction) => { redactions.push(redaction); });
    await runtime.start();
    try {
      driver.last.emit({ type: 'turn_started', turnId: 'fixture-turn', data: { trigger: 'prompt' } });
      for (const draft of drafts) driver.last.emit(draft);
      await vi.waitFor(() => expect(live.some((e) => e.type === 'agent_message')).toBe(true));

      const sessionId = runtime.getSessionId()!;
      const saved = fs.readFileSync(transcriptPath('agent-1', sessionId), 'utf-8');
      const events = await readChatTranscript('agent-1', { sessionId });
      const page = buildChatPage({ metadata: { version: 1 }, eligible: events, limit: 2000, pendingPermissions: [], pendingQuestions: [] });
      for (const kept of [saved, JSON.stringify(page), chatEventsToText(events, 100)]) {
        expect(kept).toContain('Codex withheld this message.');
        expect(kept).not.toContain('the moderated');
        expect(kept).not.toContain('answer"');
      }
      expect(redactions).toEqual([{ agentId: 'agent-1', sessionId, messageId: 'm1', text: 'Codex withheld this message.' }]);
      // The flag that asked for the redaction is internal: no event carries it.
      expect(JSON.stringify(live)).not.toContain('redactsStreamed');
    } finally {
      offEvent();
      offRedaction();
      await runtime.stop();
    }
  });
});
