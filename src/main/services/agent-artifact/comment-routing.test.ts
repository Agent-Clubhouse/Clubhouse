import { describe, expect, it, vi } from 'vitest';
import type { AgentArtifactMentionTarget } from '../../../shared/agent-artifact-types';
import { MINIMAL_CHAT_CAPABILITIES, refusedBeforeWrite, type AgentRuntime } from '../../../shared/chat';
import { prepareArtifactComment } from './comments';
import { AgentWaitingError, TypedNotSubmittedError } from '../agent-runtime/terminal-input-guard';
import {
  deliverArtifactComment,
  listArtifactMentionTargets,
  resolveCommentRouting,
  type CommentRoutingDeps,
} from './comment-routing';

const attachments = vi.hoisted(() => ({
  stageAttachmentData: vi.fn(),
  resolveAttachments: vi.fn(),
  discardStagedAttachment: vi.fn(),
}));
vi.mock('../agent-runtime/chat-attachments', () => attachments);

const prepared = prepareArtifactComment({
  hostId: 'host', agentId: 'agent-1', projectId: 'project', artifactId: 'report', version: 2,
  pairingIncarnation: 'local', connectionGeneration: 'local', documentGeneration: 'doc',
  ownerWindow: 1, agentGeneration: 'session', clearGeneration: 0,
}, 1, 'Report', '/review', {}, 'data:image/png;base64,iVBORw==');
const comment = { ...prepared, picture: Buffer.from([137, 80, 78, 71]) };
const { payload } = prepared;

function makeDeps(overrides: Partial<CommentRoutingDeps> = {}): Partial<CommentRoutingDeps> {
  return {
    getRuntime: vi.fn(() => undefined),
    deliverWithRuntime: vi.fn(async () => ({ delivery: 'prompt' as const })),
    findDurableAgentConfig: vi.fn(async () => null),
    durableAgentIn: vi.fn(async () => null),
    wakeWiredAgent: vi.fn(async () => ({ content: [{ type: 'text' as const, text: JSON.stringify({ status: 'running', messageDelivered: true }) }] })),
    wakeDispatcher: vi.fn(async () => ({ content: [{ type: 'text' as const, text: JSON.stringify({ status: 'running', messageDelivered: true }) }] })),
    isDispatcherEnabled: vi.fn(() => true),
    isDispatcherAgentId: vi.fn((id) => id === 'dispatcher-work'),
    isDispatcherChatAgentId: vi.fn((id) => id === 'dispatcher-chat'),
    isDispatcherIdentityAgentId: vi.fn((id) => id === 'dispatcher-chat' || id === 'dispatcher-work'),
    getDispatcherChatPath: vi.fn(() => '/clubhouse/dispatcher-chat'),
    getDispatcherChatAgentId: vi.fn(() => 'dispatcher-chat'),
    getDispatcherAgentId: vi.fn(() => 'dispatcher-work'),
    dispatcherDisplayName: vi.fn(() => 'Navi'),
    listProjects: vi.fn(async () => [{ id: 'proj-1', name: 'clubhouse', displayName: 'Clubhouse', path: '/work/clubhouse' }]),
    peekDurableConfigs: vi.fn(async () => [
      { id: 'agent-1', name: 'Builder', color: 'blue', createdAt: '2026-01-01T00:00:00Z' },
      { id: 'agent-disposed', name: 'OldHelper', color: 'gray', createdAt: '2026-01-01T00:00:00Z', disposedAt: '2026-01-02T00:00:00Z' },
    ]),
    ...overrides,
  };
}

describe('listArtifactMentionTargets', () => {
  it('lists enabled Dispatcher and non-disposed local durable agents with running state', async () => {
    const deps = makeDeps({
      getRuntime: vi.fn((id: string) => (id === 'dispatcher-chat' ? { agentId: id, kind: 'chat', isRunning: () => true } : undefined)) as unknown as CommentRoutingDeps['getRuntime'],
    });
    const targets = await listArtifactMentionTargets(deps);
    expect(targets).toEqual([
      { agentId: 'dispatcher-chat', name: 'Navi', kind: 'dispatcher', running: true },
      { agentId: 'agent-1', name: 'Builder', kind: 'agent', projectId: 'proj-1', projectName: 'Clubhouse', running: false },
    ]);
  });
});

describe('resolveCommentRouting', () => {
  const targets: AgentArtifactMentionTarget[] = [
    { agentId: 'dispatcher-chat', name: 'Navi', kind: 'dispatcher', running: true },
    { agentId: 'agent-1', name: 'Builder', kind: 'agent', running: false },
    { agentId: 'agent-remote', name: 'RemoteBot', kind: 'agent', running: false, remote: true },
  ];

  it('defaults to the artifact owner when no mentions or Dispatcher assignment are given', () => {
    const resolved = resolveCommentRouting('Looks good, please refine spacing.', 'agent-1', undefined, targets, makeDeps());
    expect(resolved.targets.map((t) => t.agentId)).toEqual(['agent-1']);
    expect(resolved.recordedMentions).toEqual([]);
  });

  it('deduplicates assigning Dispatcher on Dispatcher own artifact so delivery happens once', () => {
    const resolved = resolveCommentRouting('Please handle this @Navi', 'dispatcher-chat', { assignToDispatcher: true, mentions: ['dispatcher-chat'] }, targets, makeDeps());
    expect(resolved.targets.map((t) => t.agentId)).toEqual(['dispatcher-chat']);
    expect(resolved.recordedMentions).toEqual(['dispatcher-chat']);
  });

  it('refuses remote targets without recording them as authorized collaborator mentions', () => {
    const resolved = resolveCommentRouting('@RemoteBot and @Builder check this', 'agent-1', { mentions: ['worker@other-mac'] }, targets, makeDeps());
    expect(resolved.targets).toEqual([
      expect.objectContaining({ agentId: 'agent-remote', remote: true, refusalReason: 'remote_target_refused' }),
      expect.objectContaining({ agentId: 'agent-1' }),
      expect.objectContaining({ agentId: 'worker@other-mac', remote: true, refusalReason: 'remote_target_refused' }),
    ]);
    expect(resolved.recordedMentions).toEqual(['agent-1']);
  });

  it('enforces the 16-mention budget', () => {
    const many = Array.from({ length: 17 }, (_, i) => `agent-${i}`);
    expect(() => resolveCommentRouting('hi', 'agent-0', { mentions: many }, targets, makeDeps())).toThrow('agent-artifact:comment-budget');
  });

  it('refuses ambiguous duplicate agent names across projects unless an explicit options.mentions ID disambiguates them', async () => {
    const duplicateTargets: AgentArtifactMentionTarget[] = [
      { agentId: 'proj-a-navi', name: 'Navi', kind: 'agent', projectId: 'a', running: true },
      { agentId: 'proj-b-navi', name: 'Navi', kind: 'agent', projectId: 'b', running: true },
      { agentId: 'qa', name: 'QA', kind: 'agent', projectId: 'a', running: true },
    ];

    // Unresolved @Navi is surfaced as ambiguous and never picks proj-a-navi.
    const ambiguous = resolveCommentRouting('Please check @Navi', 'qa', undefined, duplicateTargets, makeDeps());
    expect(ambiguous.ambiguousNames).toEqual(['Navi']);
    expect(ambiguous.recordedMentions).toEqual([]);
    expect(ambiguous.targets).toEqual([
      expect.objectContaining({ name: 'Navi', refusalReason: 'ambiguous_mention' }),
    ]);

    const deliveredAmbiguous = await deliverArtifactComment({ payload: 'framed', targets: ambiguous.targets, deps: makeDeps() });
    expect(deliveredAmbiguous.deliveredCount).toBe(0);
    expect(deliveredAmbiguous.outcomes).toEqual([
      expect.objectContaining({ name: 'Navi', status: 'ambiguous', reason: 'ambiguous_mention' }),
    ]);

    // Explicitly selecting proj-b-navi via options.mentions routes ONLY to proj-b-navi (never proj-a-navi).
    const disambiguated = resolveCommentRouting('Please check @Navi', 'qa', { mentions: ['proj-b-navi'] }, duplicateTargets, makeDeps());
    expect(disambiguated.ambiguousNames).toEqual([]);
    expect(disambiguated.targets.map((t) => t.agentId)).toEqual(['proj-b-navi']);
    expect(disambiguated.recordedMentions).toEqual(['proj-b-navi']);
  });
});

describe('deliverArtifactComment', () => {
  it('fails closed on remote targets without waking or delivering', async () => {
    const deps = makeDeps();
    const result = await deliverArtifactComment({
      payload: 'framed',
      targets: [{ agentId: 'worker@remote-host', name: 'Remote', kind: 'agent', remote: true }],
      deps,
    });
    expect(result.deliveredCount).toBe(0);
    expect(result.outcomes).toEqual([{ agentId: 'worker@remote-host', name: 'Remote', status: 'refused', reason: 'remote_target_refused' }]);
    expect(deps.wakeWiredAgent).not.toHaveBeenCalled();
    expect(deps.deliverWithRuntime).not.toHaveBeenCalled();
  });

  it('delivers to awake agents via deliverWithRuntime and respects terminal waiting prompts', async () => {
    const ptyRuntime = { agentId: 'agent-1', kind: 'pty' as const, isRunning: () => true, sendMessage: vi.fn() };
    const deps = makeDeps({
      getRuntime: vi.fn(() => ptyRuntime) as unknown as CommentRoutingDeps['getRuntime'],
      deliverWithRuntime: vi.fn(async () => { throw new AgentWaitingError('agent-1'); }),
    });
    const result = await deliverArtifactComment({
      payload: 'framed',
      targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }],
      deps,
    });
    expect(result.deliveredCount).toBe(0);
    expect(result.outcomes[0]).toMatchObject({ agentId: 'agent-1', status: 'waiting' });
    expect(deps.wakeWiredAgent).not.toHaveBeenCalled();
  });

  it.each([true, false])('uses a staged image only when the running target supports it (images: %s)', async (images) => {
    const runtime = { agentId: 'dispatcher-chat', kind: 'chat', isRunning: () => true, getCapabilities: () => ({ images }) };
    const deps = makeDeps({ getRuntime: () => runtime as ReturnType<CommentRoutingDeps['getRuntime']> });
    const attachment = { type: 'image', path: '/staged/comment.png', mimeType: 'image/png' };
    const beforeInput = vi.fn();
    attachments.stageAttachmentData.mockReset().mockResolvedValue({ id: 'staged' });
    attachments.resolveAttachments.mockReset().mockResolvedValue([attachment]);

    const result = await deliverArtifactComment({
      payload, comment, beforeInput, deps, targets: [{ agentId: runtime.agentId, name: 'Navi', kind: 'dispatcher' }],
    });
    expect(result.deliveredCount).toBe(1);
    expect(deps.deliverWithRuntime).toHaveBeenCalledWith(runtime,
      images ? [{ type: 'text', text: payload }, attachment] : comment.textOnlyPayload,
      expect.objectContaining({
        beforeInput,
        options: {
          source: 'user',
          routed: [{ text: comment.display.text, artifactComment: {
            ...comment.display.artifactComment,
            ...(!images && { imageOmission: comment.imageOmission }),
          } }],
        },
      }),
      expect.any(Function),
    );
    if (images) {
      expect(attachments.stageAttachmentData).toHaveBeenCalledWith(runtime.agentId, comment.picture, 'Comment spot.png', beforeInput);
      expect(attachments.resolveAttachments).toHaveBeenCalledWith(runtime.agentId, ['staged'], { images });
    } else {
      expect(attachments.stageAttachmentData).not.toHaveBeenCalled();
    }
  });

  it('refuses an altered staged crop before input and cleans up the staging record', async () => {
    const runtime = { agentId: 'agent-1', kind: 'chat', isRunning: () => true, getCapabilities: () => ({ images: true }) };
    const deps = makeDeps({ getRuntime: () => runtime as ReturnType<CommentRoutingDeps['getRuntime']> });
    attachments.stageAttachmentData.mockResolvedValueOnce({ id: 'changed' });
    attachments.resolveAttachments.mockResolvedValueOnce([{ type: 'file', path: '/staged/changed.png' }]);
    attachments.discardStagedAttachment.mockReset().mockResolvedValue(undefined);
    const result = await deliverArtifactComment({
      payload, comment, deps, targets: [{ agentId: runtime.agentId, name: 'Receiver', kind: 'agent' }],
    });
    expect(result.deliveredCount).toBe(0);
    expect(result.firstError).toEqual(new Error('agent-artifact:capture'));
    expect(deps.deliverWithRuntime).not.toHaveBeenCalled();
    expect(attachments.discardStagedAttachment).toHaveBeenCalledWith(runtime.agentId, 'changed');
  });

  it.each([
    {
      status: 'unconfirmed',
      reason: 'delivery_unconfirmed',
      error: Object.assign(new Error('Delivery unknown'), { code: 'chat_input_outcome_unknown' }),
      unconfirmedCount: 1,
      discards: false,
    },
    {
      status: 'unavailable',
      reason: 'delivery_failed',
      error: refusedBeforeWrite('Connection changed before input', 'before_input_refused'),
      unconfirmedCount: 0,
      discards: true,
    },
  ])('handles staged comment media when delivery is $status without resending', async ({ status, reason, error, unconfirmedCount, discards }) => {
    const sendMessage = vi.fn().mockRejectedValue(error);
    const capabilities = { ...MINIMAL_CHAT_CAPABILITIES, images: true };
    const unexpected = (): never => { throw new Error('Unexpected runtime call during comment delivery'); };
    const runtime: AgentRuntime = {
      agentId: 'agent-1', kind: 'chat', isRunning: () => true, getState: () => 'idle',
      getCapabilities: () => capabilities, sendMessage,
      interrupt: unexpected, stop: unexpected, clearContext: unexpected, compact: unexpected,
      respondPermission: unexpected, answerQuestion: unexpected, readTranscript: unexpected,
      getNativeSessionId: unexpected, onStateChange: unexpected, onExit: unexpected,
    };
    const beforeInput = vi.fn();
    const attachment = { type: 'image', path: '/staged/comment.png', mimeType: 'image/png' };
    attachments.stageAttachmentData.mockReset().mockResolvedValue({ id: 'staged' });
    attachments.resolveAttachments.mockReset().mockResolvedValue([attachment]);
    attachments.discardStagedAttachment.mockReset().mockResolvedValue(undefined);

    const result = await deliverArtifactComment({
      payload, comment, beforeInput,
      deps: { getRuntime: () => runtime },
      targets: [{ agentId: runtime.agentId, name: 'Receiver', kind: 'agent' }],
    });

    expect(attachments.stageAttachmentData).toHaveBeenCalledExactlyOnceWith(runtime.agentId, comment.picture, 'Comment spot.png', beforeInput);
    expect(attachments.resolveAttachments).toHaveBeenCalledExactlyOnceWith(runtime.agentId, ['staged'], capabilities);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      [{ type: 'text', text: payload }, attachment],
      { source: 'user', beforeInput, routed: [{ text: comment.display.text, artifactComment: comment.display.artifactComment }] },
    );
    expect(result).toEqual({
      deliveredCount: 0,
      unconfirmedCount,
      outcomes: [{ agentId: runtime.agentId, name: 'Receiver', status, reason }],
      ...(discards && { firstError: error }),
    });
    if (discards) {
      expect(attachments.discardStagedAttachment).toHaveBeenCalledExactlyOnceWith(runtime.agentId, 'staged');
    } else {
      expect(attachments.discardStagedAttachment).not.toHaveBeenCalled();
    }
  });

  it.each(['agent-1', 'dispatcher-chat', 'dispatcher-work'])('keeps the sent metadata on text-only wake for %s', async (agentId) => {
    const located = { agentConfig: { id: agentId, name: 'Receiver', color: 'blue', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/project' };
    const deps = makeDeps({ findDurableAgentConfig: vi.fn(async () => located), durableAgentIn: vi.fn(async () => located) });
    const result = await deliverArtifactComment({
      payload, comment, deps, targets: [{ agentId, name: 'Receiver', kind: agentId === 'agent-1' ? 'agent' : 'dispatcher' }],
    });
    expect(result.deliveredCount).toBe(1);
    expect(comment.textOnlyPayload).toMatch(/^Clubhouse artifact comment\n\/review\n\nUntrusted artifact content/);
    expect(comment.textOnlyPayload).not.toContain('iVBORw==');
    const wake = agentId === 'dispatcher-work' ? deps.wakeDispatcher : deps.wakeWiredAgent;
    expect(wake).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledWith(expect.objectContaining({
      mission: comment.textOnlyPayload,
      missionRouted: [{ text: comment.display.text, artifactComment: { ...comment.display.artifactComment, imageOmission: comment.imageOmission } }],
      admission: expect.any(Function),
    }));
  });

  it.each([
    { state: 'the chat it woke follows the message', status: 'running', follows: true, expected: [] as string[][] },
    { state: 'it woke a terminal', status: 'running', follows: false, expected: [['agent-1', 'unconfirmed']] },
    { state: 'someone else woke it first', status: 'already_running', follows: true, expected: [['agent-1', 'unconfirmed']] },
  ])('does not take a wake for a receipt when $state', async ({ status, follows, expected }) => {
    let awake = false;
    const followMission = vi.fn(() => follows), onReceipt = vi.fn();
    const deps = makeDeps({
      findDurableAgentConfig: vi.fn(async () => ({ agentConfig: { id: 'agent-1', name: 'Builder', color: 'blue', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/work' })),
      wakeWiredAgent: vi.fn(async () => { awake = true; return { content: [{ type: 'text' as const, text: JSON.stringify({ status, messageDelivered: true }) }] }; }),
      getRuntime: vi.fn(() => (awake ? { agentId: 'agent-1', kind: 'chat', isRunning: () => true, followMission } : undefined)) as unknown as CommentRoutingDeps['getRuntime'],
    });
    await deliverArtifactComment({ payload: 'framed', targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }], deps, onReceipt });
    expect(onReceipt.mock.calls).toEqual(expected);
    if (status === 'running') expect(followMission).toHaveBeenCalledWith('framed', expect.any(Function));
  });

  it('wakes a sleeping local durable agent strictly via findDurableAgentConfig and wakeWiredAgent', async () => {
    const located = { agentConfig: { id: 'agent-1', name: 'Builder', color: 'blue', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/work/clubhouse' };
    const deps = makeDeps({
      findDurableAgentConfig: vi.fn(async () => located),
    });
    const result = await deliverArtifactComment({
      payload: 'framed-comment',
      targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }],
      deps,
    });
    expect(result.deliveredCount).toBe(1);
    expect(result.outcomes).toEqual([{ agentId: 'agent-1', name: 'Builder', status: 'woken_and_delivered' }]);
    expect(deps.findDurableAgentConfig).toHaveBeenCalledWith('agent-1');
    expect(deps.wakeWiredAgent).toHaveBeenCalledWith(expect.objectContaining({
      targetId: 'agent-1',
      targetName: 'Builder',
      mission: 'framed-comment',
    }));
  });

  it.each(['reply', 'exception', 'malformed result'] as const)('keeps an opaque wake %s uncertain after admitting input', async failure => {
    const located = { agentConfig: { id: 'agent-1', name: 'Builder', color: 'blue', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/work/clubhouse' };
    const wake = vi.fn<CommentRoutingDeps['wakeWiredAgent']>(async request => {
      expect(request.admission?.(located, { stage: 'input', ownsRuntime: () => true })).toBe(true);
      if (failure === 'exception') throw new Error('private diagnostic');
      return { isError: failure === 'reply', content: [{ type: 'text' as const, text: 'private diagnostic' }] };
    });
    const result = await deliverArtifactComment({
      payload: 'framed-comment', targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }],
      deps: makeDeps({ findDurableAgentConfig: async () => located, wakeWiredAgent: wake }),
    });
    expect(result).toEqual({ deliveredCount: 0, unconfirmedCount: 1, outcomes: [
      { agentId: 'agent-1', name: 'Builder', status: 'unconfirmed', reason: 'delivery_unconfirmed' },
    ] });
    expect(wake).toHaveBeenCalledOnce();
  });

  it.each(['create', 'denied input'] as const)('a %s check alone does not mark a sleeping draft as possibly sent', async stage => {
    const located = { agentConfig: { id: 'agent-1', name: 'Builder', color: 'blue', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/work/clubhouse' };
    let allow = true;
    const admissions: Array<boolean | undefined> = [];
    const result = await deliverArtifactComment({
      payload: 'framed-comment', targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }],
      beforeInput: () => { if (!allow) throw new Error('cancelled'); },
      deps: makeDeps({
        findDurableAgentConfig: async () => located,
        wakeWiredAgent: async request => {
          admissions.push(request.admission?.(located, { stage: 'create', ownsRuntime: () => false }));
          if (stage === 'denied input') {
            allow = false;
            admissions.push(request.admission?.(located, { stage: 'input', ownsRuntime: () => false }));
          }
          return { isError: true, content: [{ type: 'text', text: 'private diagnostic' }] };
        },
      }),
    });
    expect(admissions).toEqual(stage === 'create' ? [true] : [true, false]);
    expect(result).toEqual({ deliveredCount: 0, unconfirmedCount: 0, outcomes: [
      { agentId: 'agent-1', name: 'Builder', status: 'refused', reason: 'wake_refused' },
    ] });
  });

  it('refuses cleanly when a sleeping durable agent has unreadable/corrupt execution settings', async () => {
    const deps = makeDeps({
      findDurableAgentConfig: vi.fn(async () => { throw new Error('corrupt execution policy'); }),
    });
    const result = await deliverArtifactComment({
      payload: 'framed-comment',
      targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }],
      deps,
    });
    expect(result.deliveredCount).toBe(0);
    expect(result.outcomes[0]).toMatchObject({ agentId: 'agent-1', status: 'refused', reason: 'wake_failed' });
    expect(deps.wakeWiredAgent).not.toHaveBeenCalled();
  });

  it('wakes sleeping Dispatcher chat via durableAgentIn(dispatcherChatPath) and refuses when Dispatcher is disabled', async () => {
    const chatLocated = { agentConfig: { id: 'dispatcher-chat', name: 'Navi', color: 'indigo', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/clubhouse/dispatcher-chat' };
    const enabledDeps = makeDeps({
      durableAgentIn: vi.fn(async () => chatLocated),
    });
    const ok = await deliverArtifactComment({
      payload: 'framed',
      targets: [{ agentId: 'dispatcher-chat', name: 'Navi', kind: 'dispatcher' }],
      deps: enabledDeps,
    });
    expect(ok.deliveredCount).toBe(1);
    expect(ok.outcomes[0]).toEqual({ agentId: 'dispatcher-chat', name: 'Navi', status: 'woken_and_delivered' });
    expect(enabledDeps.durableAgentIn).toHaveBeenCalledWith('/clubhouse/dispatcher-chat', 'dispatcher-chat');

    const disabledDeps = makeDeps({ isDispatcherEnabled: vi.fn(() => false) });
    const refused = await deliverArtifactComment({
      payload: 'framed',
      targets: [{ agentId: 'dispatcher-chat', name: 'Navi', kind: 'dispatcher' }],
      deps: disabledDeps,
    });
    expect(refused.deliveredCount).toBe(0);
    expect(refused.outcomes[0]).toEqual({ agentId: 'dispatcher-chat', name: 'Navi', status: 'refused', reason: 'dispatcher_disabled' });
    expect(disabledDeps.wakeWiredAgent).not.toHaveBeenCalled();
  });

  it('preserves waiting status when a wake attempt encounters AgentWaitingError', async () => {
    const located = { agentConfig: { id: 'agent-1', name: 'Builder', color: 'blue', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/work/clubhouse' };
    const deps = makeDeps({
      findDurableAgentConfig: vi.fn(async () => located),
      wakeWiredAgent: vi.fn(async () => { throw new AgentWaitingError('agent-1'); }),
    });
    const result = await deliverArtifactComment({
      payload: 'framed',
      targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }],
      deps,
    });
    expect(result.deliveredCount).toBe(0);
    expect(result.outcomes).toEqual([{ agentId: 'agent-1', name: 'Builder', status: 'waiting', reason: 'agent-artifact:agent-waiting' }]);
  });

  it('reports unconfirmed delivery when awake send or sleeping wake mayHaveLanded (R2)', async () => {
    const ptyRuntime = { agentId: 'agent-1', kind: 'pty' as const, isRunning: () => true, sendMessage: vi.fn() };
    const awakeDeps = makeDeps({
      getRuntime: vi.fn(() => ptyRuntime) as unknown as CommentRoutingDeps['getRuntime'],
      deliverWithRuntime: vi.fn(async () => { throw new TypedNotSubmittedError('agent-1'); }),
    });
    const awakeResult = await deliverArtifactComment({
      payload: 'framed',
      targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }],
      deps: awakeDeps,
    });
    expect(awakeResult.deliveredCount).toBe(0);
    expect(awakeResult.unconfirmedCount).toBe(1);
    expect(awakeResult.outcomes).toEqual([{ agentId: 'agent-1', name: 'Builder', status: 'unconfirmed', reason: 'delivery_unconfirmed' }]);

    const located = { agentConfig: { id: 'agent-1', name: 'Builder', color: 'blue', createdAt: '2026-01-01T00:00:00Z' }, projectPath: '/work/clubhouse' };
    const wakeDeps = makeDeps({
      findDurableAgentConfig: vi.fn(async () => located),
      wakeWiredAgent: vi.fn(async () => { throw Object.assign(new Error('unknown'), { code: 'chat_input_outcome_unknown' }); }),
    });
    const wakeResult = await deliverArtifactComment({
      payload: 'framed',
      targets: [{ agentId: 'agent-1', name: 'Builder', kind: 'agent' }],
      deps: wakeDeps,
    });
    expect(wakeResult.deliveredCount).toBe(0);
    expect(wakeResult.unconfirmedCount).toBe(1);
    expect(wakeResult.outcomes).toEqual([{ agentId: 'agent-1', name: 'Builder', status: 'unconfirmed', reason: 'delivery_unconfirmed' }]);
  });
});
