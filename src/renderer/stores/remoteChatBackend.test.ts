import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readRemoteTranscript, remoteChat, remoteChatTarget } from './remoteChatBackend';
import { useChatStore, initChatEventListener } from './chatStore';
import { useAnnexClientStore, type SatelliteConnection } from './annexClientStore';

const SAT = Array.from({ length: 16 }, () => 'ab').join(':');
const NS = `remote||${SAT}||durable_chat`;

const ev = (seq: number, type: string, data: Record<string, unknown> = {}) =>
  ({ v: 2, agentId: 'durable_chat', sessionId: 'sess_live', seq, ts: 1000 + seq, type, data }) as never;

describe('chat for an agent on another desktop (#2390)', () => {
  const chatPage = vi.fn();
  const chatCommand = vi.fn();
  const chatAnswer = vi.fn();
  const local = { sendMessage: vi.fn(), readTranscript: vi.fn(), interrupt: vi.fn(), respondPermission: vi.fn(), answerQuestion: vi.fn(), setLevel: vi.fn(), setModel: vi.fn(), removeQueued: vi.fn(), getAgentRuntime: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    const satellites: SatelliteConnection[] = [{
      id: SAT, fingerprint: SAT, alias: 'Synthetic desktop', state: 'connected',
      icon: '', color: '', host: 'synthetic.invalid', mainPort: 1, pairingPort: 2,
      snapshot: null, lastError: null,
    }];
    useAnnexClientStore.setState({ satellites });
    Object.assign(window.clubhouse.annexClient, { chatPage, chatCommand, chatAnswer, getSatellites: async () => satellites });
    Object.assign(window.clubhouse.chat, local);
    chatPage.mockResolvedValue({ events: [ev(1, 'session_started', { resumed: false }), ev(2, 'turn_started', { trigger: 'prompt' })], pendingPermissions: [], pendingQuestions: [], state: 'idle' });
    chatCommand.mockResolvedValue({ status: 'completed', result: { delivery: 'prompt', messageId: 'msg_1' } });
    chatAnswer.mockResolvedValue({ status: 'completed', result: {} });
    useChatStore.setState({ agents: {}, loading: {}, partial: {}, loaded: {}, live: {} } as never);
  });

  it('knows a namespaced id is on another desktop, and a local one is not', () => {
    expect(remoteChatTarget(NS)).toEqual({ satelliteId: SAT, agentId: 'durable_chat' });
    expect(remoteChatTarget('durable_chat')).toBeNull();
  });
  it('retains only positive selected history receipts and consistent host cursors without extra reads', async () => {
    const binding = { version: 1, projectId: 'p1', agentId: 'durable_chat', sessionId: 'sess_live', providerId: 'claude-code', driver: 'claude_agent_sdk', nativeSessionId: 'native', displayRunId: 'run', startSeq: 1, subagents: 'full' };
    chatPage.mockResolvedValue({ agentId: 'durable_chat', sessionId: 'sess_live', displayRunId: 'run', historyBinding: binding, events: [], readOnly: false, truncated: true, nextBeforeSeq: 50 });
    expect(await readRemoteTranscript(NS)).toMatchObject({ historyBinding: binding, nextBeforeSeq: 50 });
    chatPage.mockResolvedValue({ sessionId: 'sess_live', displayRunId: 'run', historyBinding: binding, events: [], truncated: true, nextBeforeSeq: null });
    expect((await readRemoteTranscript(NS)).nextBeforeSeq).toBeUndefined();
    chatPage.mockResolvedValue({ sessionId: 'sess_live', displayRunId: 'replacement', historyBinding: binding, events: [], truncated: false, nextBeforeSeq: null });
    expect(await readRemoteTranscript(NS)).toMatchObject({ nextBeforeSeq: null });
    expect((await readRemoteTranscript(NS)).historyBinding).toBeUndefined();
    expect(chatPage.mock.calls.every((call) => !('beforeSeq' in call[2]))).toBe(true);
  });

  it('reads the transcript from that desktop, keyed by the namespaced id, pending prompts folded in once', async () => {
    const pending = ev(3, 'permission_request', { requestId: 'p1' });
    chatPage.mockResolvedValueOnce({ events: [ev(1, 'session_started'), pending], pendingPermissions: [pending], pendingQuestions: [], state: 'waiting_permission', readOnly: false });
    const read = await readRemoteTranscript(NS, 50);
    expect(chatPage).toHaveBeenCalledWith(SAT, 'durable_chat', { limit: 50 });
    expect(read.events.map((e) => [e.agentId, e.seq])).toEqual([[NS, 1], [NS, 3]]);
    expect(read.live).toBe(true);
    expect(chatAnswer).not.toHaveBeenCalled();
    expect(chatCommand).not.toHaveBeenCalled();
    // A sleeping agent's page still has a state; readOnly is what says nothing runs it.
    chatPage.mockResolvedValueOnce({ events: [], state: 'sleeping', readOnly: true });
    expect((await readRemoteTranscript(NS)).live).toBe(false);
  });

  it('loads a pending preview whole before forwarding its digest and supported feedback', async () => {
    const preview = ev(9, 'permission_request', { requestId: 'full-review', truncated: { originalBytes: 400000 } });
    const full = ev(9, 'permission_request', { requestId: 'full-review', rawInput: { content: 'complete input' } });
    chatPage.mockResolvedValueOnce({ events: [preview], pendingPermissions: [preview] }).mockResolvedValueOnce({ event: full, digest: 'sha256:full' });
    const result = await readRemoteTranscript(NS);
    expect(result.events).toEqual([{ ...full, agentId: NS }]);
    expect(chatPage).toHaveBeenLastCalledWith(SAT, 'durable_chat', { fullEventSeq: 9, sessionId: 'sess_live' });
    expect(chatAnswer).not.toHaveBeenCalled();
    await remoteChat.respondPermission(NS, 'sess_live', 'full-review', 'no', undefined, { message: 'Change the plan' });
    expect(chatAnswer).toHaveBeenLastCalledWith(SAT, expect.objectContaining({ reviewedDigest: 'sha256:full', extras: { message: 'Change the plan' } }));
  });

  it('reuses an exact full review within an epoch and fetches again after an epoch change', async () => {
    const preview = ev(19, 'permission_request', { requestId: 'cached-review', truncated: { originalBytes: 400000 } });
    const full = ev(19, 'permission_request', { requestId: 'cached-review', rawInput: { content: 'complete' } });
    const page = { epoch: 'cache-e1', events: [preview] };
    chatPage.mockResolvedValueOnce(page).mockResolvedValueOnce({ event: full, digest: 'sha256:cache1' });
    await readRemoteTranscript(NS);
    chatPage.mockResolvedValueOnce(page);
    expect((await readRemoteTranscript(NS)).events).toEqual([{ ...full, agentId: NS }]);
    expect(chatPage).toHaveBeenCalledTimes(3);
    chatPage.mockResolvedValueOnce({ ...page, epoch: 'cache-e2' }).mockResolvedValueOnce({ event: full, digest: 'sha256:cache2' });
    await readRemoteTranscript(NS);
    expect(chatPage).toHaveBeenCalledTimes(5);
    await remoteChat.respondPermission(NS, 'sess_live', 'cached-review', 'ok');
    expect(chatAnswer).toHaveBeenLastCalledWith(SAT, expect.objectContaining({ reviewedDigest: 'sha256:cache2' }));
  });

  it('removes the Electron wrapper from a local raced answer error', async () => {
    local.respondPermission.mockRejectedValueOnce(new Error("Error invoking remote method 'chat:respond-permission': Error: This request was already answered or has ended."));
    await expect(useChatStore.getState().respondPermission('local-agent', 'r', 'ok')).rejects.toThrow(/^That request was already answered or has ended\.$/);
  });

  it('sends only edited plan text, leaving reconstruction of reviewed tool fields to the host', async () => {
    await remoteChat.respondPermission(NS, 'sess_live', 'edited-plan', 'ok', undefined, { updatedInput: { plan: 'Revised', permissionMode: 'acceptEdits' } });
    expect(chatAnswer).toHaveBeenLastCalledWith(SAT, expect.objectContaining({ extras: { updatedInput: { plan: 'Revised' } } }));
  });

  it.each(['fetch failure', 'changed identity'])('keeps a preview incomplete after %s', async (failure) => {
    const preview = ev(10, 'permission_request', { requestId: `incomplete-${failure}`, truncated: { originalBytes: 400000 } });
    chatPage.mockResolvedValueOnce({ events: [preview] });
    if (failure === 'fetch failure') chatPage.mockRejectedValueOnce(new Error('offline'));
    else chatPage.mockResolvedValueOnce({ event: { ...preview, sessionId: 'another-session' }, digest: 'sha256:wrong' });
    expect((await readRemoteTranscript(NS)).events).toEqual([{ ...preview, agentId: NS }]);
    await remoteChat.respondPermission(NS, 'sess_live', `incomplete-${failure}`, 'no');
    expect(chatAnswer.mock.calls.at(-1)![1]).not.toHaveProperty('reviewedDigest');
  });

  it('sends commands to that desktop with the session, and throws a refusal\'s message', async () => {
    await expect(remoteChat.send(NS, 'sess_live', 'hi', 'auto')).resolves.toEqual({ delivery: 'prompt', messageId: 'msg_1' });
    expect(chatCommand).toHaveBeenCalledWith(SAT, { type: 'chat.send', agentId: 'durable_chat', sessionId: 'sess_live', text: 'hi', delivery: 'auto' });
    // Refusals in words, not codes.
    chatCommand.mockResolvedValueOnce({ status: 'rejected', error: { code: 'session_mismatch', message: 'session_mismatch' } });
    await expect(remoteChat.interrupt(NS, 'sess_live')).rejects.toThrow('That chat has moved on to a new session. Try again.');
    chatCommand.mockResolvedValueOnce({ status: 'rejected', error: { code: 'invalid_name', message: 'That name is taken.' } });
    await expect(remoteChat.interrupt(NS, 'sess_live')).rejects.toThrow('That name is taken.');
    // The provider's default effort (null) is sent; a missing one isn't.
    chatCommand.mockResolvedValue({ status: 'completed', result: {} });
    await remoteChat.setModel(NS, 'sess_live', 'opus', null);
    expect(chatCommand.mock.calls.at(-1)![1]).toMatchObject({ effort: null });
    await remoteChat.setModel(NS, 'sess_live', 'opus');
    expect(chatCommand.mock.calls.at(-1)![1]).not.toHaveProperty('effort');
    await expect(remoteChat.send(NS, null, 'hi')).rejects.toThrow(/not loaded yet/);
  });

  it.each(['/compact', '/clear'])('keeps %s on the host command path and propagates its failure receipt', async (text) => {
    await expect(remoteChat.send(NS, 'sess_live', text, 'auto')).resolves.toEqual({ delivery: 'prompt', messageId: 'msg_1' });
    expect(chatCommand).toHaveBeenLastCalledWith(SAT, { type: 'chat.send', agentId: 'durable_chat', sessionId: 'sess_live', text, delivery: 'auto' });
    chatCommand.mockResolvedValueOnce({ status: 'failed', error: { message: 'The host refused this session control' } });
    await expect(remoteChat.send(NS, 'sess_live', text, 'auto')).rejects.toThrow('The host refused this session control');
    for (const fn of Object.values(local)) expect(fn).not.toHaveBeenCalled();
  });

  it('follows host compaction and clear-session events without a local runtime transition', async () => {
    let fire: ((event: { satelliteId: string; type: string; payload: unknown }) => void) | null = null;
    Object.assign(window.clubhouse.annexClient, { onSatelliteEvent: (callback: typeof fire) => { fire = callback; return () => { fire = null; }; } });
    const { initAnnexClientListener } = await import('./annexClientStore');
    const offAnnex = initAnnexClientListener();
    const offChat = initChatEventListener();
    try {
      await useChatStore.getState().loadTranscript(NS);
      const publish = (event: ReturnType<typeof ev>) => fire!({ satelliteId: SAT, type: 'chat:event', payload: { agentId: 'durable_chat', event } });
      await useChatStore.getState().send(NS, '/compact');
      publish(ev(3, 'notice', { code: 'compaction_in_progress', message: 'Compacting on host', level: 'info' }));
      expect(useChatStore.getState().agents[NS]?.compactionItemId).not.toBeNull();
      publish(ev(4, 'notice', { code: 'context_compacted', message: 'Host context compacted', level: 'info' }));
      expect(useChatStore.getState().agents[NS]?.compactionItemId).toBeNull();
      expect(useChatStore.getState().agents[NS]?.items.some((item) => item.kind === 'notice' && item.message === 'Host context compacted')).toBe(true);
      await useChatStore.getState().send(NS, '/clear');
      publish({ v: 2, agentId: 'durable_chat', sessionId: 'host_new_session', seq: 1, ts: 2000, type: 'session_started', data: { resumed: false } } as never);
      expect(useChatStore.getState().agents[NS]?.sessionId).toBe('host_new_session');
      expect(useChatStore.getState().agents[NS]?.compactionItemId).toBeNull();
      expect(useChatStore.getState().agents.durable_chat).toBeUndefined();
      for (const fn of Object.values(local)) expect(fn).not.toHaveBeenCalled();
    } finally { offChat(); offAnnex(); }
  });

  it('sends a human permission choice and exact reviewed digest only through the dedicated answer bridge', async () => {
    await expect(remoteChat.respondPermission(NS, 'sess_live', 'permission-1', 'allow_once', 'host-reviewed-digest')).resolves.toBeUndefined();
    expect(chatAnswer).toHaveBeenCalledWith(SAT, { type: 'chat.permission', agentId: 'durable_chat', sessionId: 'sess_live', requestId: 'permission-1', optionId: 'allow_once', reviewedDigest: 'host-reviewed-digest' });
    expect(chatCommand).not.toHaveBeenCalled();
    chatAnswer.mockResolvedValueOnce({ status: 'rejected', error: { code: 'pending_request_not_found' } });
    await expect(remoteChat.respondPermission(NS, 'sess_live', 'permission-1', 'allow_once')).rejects.toThrow('already answered');
    expect(chatCommand).not.toHaveBeenCalled();
  });

  it('sends a human question answer through the dedicated bridge and propagates host failure', async () => {
    const answers = { which: ['main'] };
    await expect(remoteChat.answerQuestion(NS, 'sess_live', 'question-1', answers)).resolves.toBeUndefined();
    expect(chatAnswer).toHaveBeenCalledWith(SAT, { type: 'chat.question', agentId: 'durable_chat', sessionId: 'sess_live', requestId: 'question-1', answers });
    chatAnswer.mockResolvedValueOnce({ status: 'failed', error: { message: 'Host could not accept this answer' } });
    await expect(remoteChat.answerQuestion(NS, 'sess_live', 'question-1', answers)).rejects.toThrow('Host could not accept this answer');
    expect(chatCommand).not.toHaveBeenCalled();
  });

  it('does not send either answer before a chat session has loaded', async () => {
    await expect(remoteChat.respondPermission(NS, null, 'p1', 'allow_once')).rejects.toThrow('not loaded yet');
    await expect(remoteChat.answerQuestion(NS, null, 'q1', {})).rejects.toThrow('not loaded yet');
    expect(chatAnswer).not.toHaveBeenCalled();
    expect(chatCommand).not.toHaveBeenCalled();
  });

  it('the store routes an agent on another desktop through it, never this machine\'s chat runtime', async () => {
    const store = useChatStore.getState();
    await store.loadTranscript(NS);
    expect(chatPage).toHaveBeenCalled();
    expect(useChatStore.getState().agents[NS]?.sessionId).toBe('sess_live');
    await store.send(NS, 'hello');
    await store.interrupt(NS);
    await store.setLevel(NS, 'plan' as never);
    await store.setModel(NS, 'opus', 'high');
    await store.respondPermission(NS, 'p1', 'allow');
    await store.answerQuestion(NS, 'q1', { which: ['main'] } as never);
    expect(chatCommand.mock.calls.map((c) => (c[1] as { type: string }).type)).toEqual([
      'chat.send', 'chat.interrupt', 'chat.setLevel', 'chat.setModel',
    ]);
    expect(chatAnswer.mock.calls.map((call) => call[1].type)).toEqual(['chat.permission', 'chat.question']);
    for (const fn of Object.values(local)) expect(fn).not.toHaveBeenCalled();
  });

  it('keeps the explicit Access session witness when the current remote session has changed', async () => {
    await useChatStore.getState().loadTranscript(NS);
    await useChatStore.getState().setLevel(NS, 'auto', 'original-session');
    expect(chatCommand).toHaveBeenCalledWith(SAT, expect.objectContaining({ type: 'chat.setLevel', agentId: 'durable_chat', sessionId: 'original-session', level: 'auto' }));
    expect(local.setLevel).not.toHaveBeenCalled();
  });

  it('applies a connected desktop\'s chat:event under the namespaced id', async () => {
    let fire: ((e: { satelliteId: string; type: string; payload: unknown }) => void) | null = null;
    Object.assign(window.clubhouse.annexClient, {
      onSatelliteEvent: (cb: typeof fire) => { fire = cb; return () => { fire = null; }; },
    });
    const { initAnnexClientListener } = await import('./annexClientStore');
    const offAnnex = initAnnexClientListener();
    const offChat = initChatEventListener();
    fire!({ satelliteId: SAT, type: 'chat:event', payload: { agentId: 'durable_chat', event: ev(1, 'session_started', { resumed: false }) } });
    expect(useChatStore.getState().agents[NS]?.sessionId).toBe('sess_live');
    expect(useChatStore.getState().agents.durable_chat).toBeUndefined();
    offChat();
    offAnnex();
  });

  it('marks a cut page as partial, and takes what it left out about the session from the page', async () => {
    chatPage.mockResolvedValueOnce({
      events: [ev(900, 'turn_started', { trigger: 'prompt' })], state: 'idle', readOnly: false, truncated: true,
      capabilities: { steer: true, queue: 'client', interrupt: true }, slashCommands: [{ name: 'compact', description: 'Compact' }],
      chatControls: { level: 'ask', levelNames: { ask: 'default' }, efforts: ['low', 'high'], models: [{ id: 'opus', label: 'Opus' }], model: 'opus' },
    });
    await useChatStore.getState().loadTranscript(NS);
    const s = useChatStore.getState();
    expect(s.partial[NS]).toBe(true);
    expect(s.agents[NS]).toMatchObject({ capabilities: { steer: true }, commands: [{ name: 'compact' }], level: 'ask', efforts: ['low', 'high'], model: 'opus' });
  });

  it('reads a satellite\'s chats again on its next snapshot, so nothing missed while it was away is lost', async () => {
    let fire: ((e: { satelliteId: string; type: string; payload: unknown }) => void) | null = null;
    Object.assign(window.clubhouse.annexClient, { onSatelliteEvent: (cb: typeof fire) => { fire = cb; return () => { fire = null; }; } });
    const { initAnnexClientListener } = await import('./annexClientStore');
    const offAnnex = initAnnexClientListener();
    const offChat = initChatEventListener();
    await useChatStore.getState().loadTranscript(NS);
    chatPage.mockClear();
    fire!({ satelliteId: SAT, type: 'snapshot', payload: { projects: [], agents: {}, quickAgents: {} } });
    await vi.waitFor(() => expect(chatPage).toHaveBeenCalledWith(SAT, 'durable_chat', expect.anything()));
    offChat();
    offAnnex();
  });

  it('retries a failed first chat read on reconnect without remounting the view', async () => {
    let fire: ((e: { satelliteId: string; type: string; payload: unknown }) => void) | null = null;
    Object.assign(window.clubhouse.annexClient, { onSatelliteEvent: (cb: typeof fire) => { fire = cb; return () => { fire = null; }; } });
    const { initAnnexClientListener } = await import('./annexClientStore');
    const offAnnex = initAnnexClientListener();
    const offChat = initChatEventListener();
    try {
      chatPage.mockRejectedValueOnce(new Error('Satellite not connected'));
      await useChatStore.getState().loadTranscript(NS);
      expect(useChatStore.getState().loaded[NS]).toBeUndefined();
      fire!({ satelliteId: SAT, type: 'snapshot', payload: { projects: [], agents: {}, quickAgents: {} } });

      await vi.waitFor(() => expect(useChatStore.getState().agents[NS]?.sessionId).toBe('sess_live'));
      expect(chatPage).toHaveBeenCalledTimes(2);
    } finally {
      offChat();
      offAnnex();
    }
  });

  it.each([
    { alreadyLoaded: false, snapshots: 1 },
    { alreadyLoaded: true, snapshots: 1 },
    { alreadyLoaded: false, snapshots: 3 },
  ])('rereads once after $snapshots wake snapshots cross a read (already loaded: $alreadyLoaded)', async ({ alreadyLoaded, snapshots }) => {
    let fire: ((e: { satelliteId: string; type: string; payload: unknown }) => void) | null = null;
    Object.assign(window.clubhouse.annexClient, { onSatelliteEvent: (cb: typeof fire) => { fire = cb; return () => { fire = null; }; } });
    const { initAnnexClientListener } = await import('./annexClientStore');
    const offAnnex = initAnnexClientListener();
    const offChat = initChatEventListener();
    try {
      if (alreadyLoaded) await useChatStore.getState().loadTranscript(NS);
      chatPage.mockClear();
      let respond!: (page: unknown) => void;
      chatPage.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
      const firstRead = useChatStore.getState().loadTranscript(NS);
      for (let i = 0; i < snapshots; i++) {
        fire!({ satelliteId: SAT, type: 'snapshot', payload: { projects: [], agents: {}, quickAgents: {} } });
      }
      respond({ events: [], state: 'sleeping', readOnly: true });
      await firstRead;

      await vi.waitFor(() => expect(useChatStore.getState().agents[NS]?.sessionId).toBe('sess_live'));
      expect(chatPage).toHaveBeenCalledTimes(2);
    } finally {
      offChat();
      offAnnex();
    }
  });
});
