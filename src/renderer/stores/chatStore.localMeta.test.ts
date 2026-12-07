import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatCapabilities, ChatEvent, ChatEventDataMap, ChatEventType, ChatRuntimeSessionMeta } from '../../shared/chat';
import { MINIMAL_CHAT_CAPABILITIES } from '../../shared/chat';
import { holdChatItems, releaseUnviewedChatItems, resetChatItemHolders, setChatItemRelease, useChatStore, withLocalSessionMeta, withRemoteMeta, createChatViewState } from './chatStore';

/**
 * A long local session read from the end (#4550 pages) can start after its
 * session_started, the only event with its capabilities and level. Main's
 * live session fills them, so pasted images aren't refused and the level
 * isn't Unknown for an agent that has run a while.
 */
const AGENT = 'agent-local-meta';
const TAIL = 1500;
const CAPS: ChatCapabilities = { ...MINIMAL_CHAT_CAPABILITIES, images: true, liveLevels: ['plan', 'ask', 'auto_edit'] };

function makeEmitter(sessionId = 's1') {
  let seq = 0;
  return function ev<T extends ChatEventType>(type: T, data: ChatEventDataMap[T], turnId?: string): ChatEvent {
    seq += 1;
    return { v: 2, agentId: AGENT, sessionId, seq, ts: 1000 + seq, type, data, ...(turnId && { turnId }) } as ChatEvent;
  };
}

/** A full tail of one long running turn, after the session's start. */
function cutTail(sessionId = 's1'): ChatEvent[] {
  const ev = makeEmitter(sessionId);
  const all: ChatEvent[] = [
    ev('session_started', { driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/p', resumed: true, level: 'auto_edit', capabilities: CAPS }),
    ev('session_info', { levelNames: { auto_edit: 'Accept edits' } }),
    ev('turn_started', { trigger: 'prompt' }, 't1'),
  ];
  for (let i = 0; i < TAIL + 10; i++) all.push(ev('agent_message_chunk', { messageId: 'm1', text: `chunk ${i} ` }, 't1'));
  return all.slice(-TAIL);
}

function meta(overrides: Partial<ChatRuntimeSessionMeta> = {}): ChatRuntimeSessionMeta {
  return {
    sessionId: 's1', capabilities: CAPS, level: 'auto_edit', levelNames: { auto_edit: 'Accept edits' },
    model: 'claude-x[1m]', models: [], efforts: [], commands: [{ name: 'review' }], ...overrides,
  };
}

describe('local chat page cut after its session_started', () => {
  const read = window.clubhouse.chat.readTranscript;
  const runtime = window.clubhouse.chat.getAgentRuntime;
  beforeEach(() => {
    useChatStore.setState({ agents: {}, loading: {}, loaded: {}, partial: {}, live: {} });
    resetChatItemHolders();
  });
  afterEach(() => {
    window.clubhouse.chat.readTranscript = read;
    window.clubhouse.chat.getAgentRuntime = runtime;
    setChatItemRelease(false);
    resetChatItemHolders();
  });

  it('takes capabilities, level and commands from the live runtime for the same session', async () => {
    const tail = cutTail();
    expect(tail.some((e) => e.type === 'session_started')).toBe(false);
    window.clubhouse.chat.readTranscript = vi.fn(async () => tail);
    window.clubhouse.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true, session: meta() }));
    await useChatStore.getState().loadTranscript(AGENT, TAIL);
    const s = useChatStore.getState().agents[AGENT];
    expect(useChatStore.getState().partial[AGENT]).toBe(true);
    expect(s.capabilities?.images).toBe(true);
    expect(s.level).toBe('auto_edit');
    expect(s.levelNames).toEqual({ auto_edit: 'Accept edits' });
    expect(s.commands).toEqual([{ name: 'review' }]);
  });

  it('keeps a runtime that truly cannot take images refusing them', async () => {
    window.clubhouse.chat.readTranscript = vi.fn(async () => cutTail());
    window.clubhouse.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true, session: meta({ capabilities: { ...CAPS, images: false } }) }));
    await useChatStore.getState().loadTranscript(AGENT, TAIL);
    expect(useChatStore.getState().agents[AGENT].capabilities?.images).toBe(false);
  });

  it('ignores runtime facts for a different session, leaving them unknown rather than allowed', async () => {
    window.clubhouse.chat.readTranscript = vi.fn(async () => cutTail());
    window.clubhouse.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true, session: meta({ sessionId: 's-other' }) }));
    await useChatStore.getState().loadTranscript(AGENT, TAIL);
    const s = useChatStore.getState().agents[AGENT];
    expect(s.capabilities).toBeNull();
    expect(s.level).toBeNull();
  });

  it('ignores runtime facts when the runtime no longer runs the agent', async () => {
    window.clubhouse.chat.readTranscript = vi.fn(async () => cutTail());
    window.clubhouse.chat.getAgentRuntime = vi.fn(async () => ({ chat: false, live: false, chatAvailable: true, session: meta() }));
    await useChatStore.getState().loadTranscript(AGENT, TAIL);
    expect(useChatStore.getState().agents[AGENT].capabilities).toBeNull();
  });

  it('stays filled after the view releases the transcript and a later view reads it again', async () => {
    window.clubhouse.chat.readTranscript = vi.fn(async () => cutTail());
    window.clubhouse.chat.getAgentRuntime = vi.fn(async () => ({ chat: true, live: true, chatAvailable: true, session: meta() }));
    setChatItemRelease(true);
    // A view holds it, then the user switches away: nobody holds or recently viewed it.
    const release = holdChatItems(AGENT);
    await useChatStore.getState().loadTranscript(AGENT, TAIL);
    release();
    resetChatItemHolders();
    releaseUnviewedChatItems();
    expect(useChatStore.getState().loaded[AGENT]).toBeUndefined();
    // Switching back reads the cut page again.
    const hold = holdChatItems(AGENT);
    await useChatStore.getState().loadTranscript(AGENT, TAIL);
    const s = useChatStore.getState().agents[AGENT];
    expect(s.items.length).toBeGreaterThan(0);
    expect(s.capabilities?.images).toBe(true);
    expect(s.level).toBe('auto_edit');
    hold();
  });

  it('lets what the page carried win, except partial capabilities without the start', () => {
    const page = { ...createChatViewState(AGENT), sessionId: 's1', level: 'plan' as const, capabilities: { ...MINIMAL_CHAT_CAPABILITIES, steer: true } };
    const filled = withLocalSessionMeta(page, meta());
    expect(filled.level).toBe('plan');
    expect(filled.capabilities).toEqual(CAPS);
    const started = { ...page, driver: 'claude_agent_sdk' as const, capabilities: { ...CAPS, images: false } };
    expect(withLocalSessionMeta(started, meta()).capabilities?.images).toBe(false);
  });

  it("replaces a remote page's partial capabilities when the page has no session_started, and keeps a started page's", () => {
    const remoteCaps = { ...CAPS } as unknown as Record<string, unknown>;
    // session_info merged over MINIMAL: not MINIMAL itself, but still images:false.
    const partial = { ...createChatViewState(AGENT), sessionId: 's1', capabilities: { ...MINIMAL_CHAT_CAPABILITIES, steer: true } };
    expect(withRemoteMeta(partial, { sessionId: 's1', capabilities: remoteCaps }).capabilities?.images).toBe(true);
    const started = { ...partial, driver: 'claude_agent_sdk' as const, capabilities: { ...CAPS, images: false } };
    expect(withRemoteMeta(started, { sessionId: 's1', capabilities: remoteCaps }).capabilities?.images).toBe(false);
  });
});
