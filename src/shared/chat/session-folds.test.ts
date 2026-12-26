import { describe, expect, it } from 'vitest';
import { MINIMAL_CHAT_CAPABILITIES } from './capabilities';
import { CHAT_CONTRACT_VERSION, type ChatEvent, type ChatEventDraft } from './events';
import {
  chatSessionFold, chatSessionFoldOf, cloneChatSessionFold, controlsFold, foldChatSession,
  foldControls, foldPending, pendingFold, pendingOf, readRuntimeSessionFold, SESSION_FOLD_TYPES,
} from './session-folds';

function event(draft: ChatEventDraft, seq = 1): ChatEvent {
  return { ...draft, seq, ts: seq, v: CHAT_CONTRACT_VERSION, agentId: 'agent', sessionId: 'session' };
}

const permission = (requestId: string, seq: number) => event({
  type: 'permission_request', data: { requestId, title: 'Run', options: [] },
}, seq);
const question = (requestId: string, seq: number) => event({
  type: 'question', data: { requestId, questions: [{ id: 'choice', prompt: 'Which?', allowFreeText: true }] },
}, seq);
const start = {
  driver: 'codex_app_server', provider: 'codex-cli', cwd: '.', resumed: false, capabilities: MINIMAL_CHAT_CAPABILITIES,
} as const;
const info = {
  model: 'fast', level: 'ask' as const, models: [{ id: 'fast', label: 'Fast' }], efforts: ['low', 'high'],
  levelNames: { ask: 'Ask first' }, contextLimits: { effectiveTokens: 100, reservedTokens: 10, compactAtTokens: 90 },
};
const context = { size: 90, used: 21, window: 'input' as const };

describe('pending interactions', () => {
  it('replaces duplicate ids in first-asked order, separately for permissions and questions', () => {
    const fold = pendingFold();
    const p = permission('one', 1);
    const q = question('one', 2);
    const p2 = permission('two', 3);
    const q2 = question('two', 4);
    const again = permission('one', 5);
    const askAgain = question('one', 6);
    for (const e of [p, q, p2, q2]) foldPending(fold, e);
    const before = pendingOf(fold);
    for (const e of [again, askAgain]) foldPending(fold, e);
    expect(before).toStrictEqual({ pendingPermissions: [p, p2], pendingQuestions: [q, q2] });
    expect(pendingOf(fold)).toStrictEqual({ pendingPermissions: [again, p2], pendingQuestions: [askAgain, q2] });
    expect([...fold.permissions.keys()]).toEqual(['one', 'two']);
    expect([...fold.questions.keys()]).toEqual(['one', 'two']);
  });

  it('ignores early resolutions and settles only the requested kind and id on cancellation', () => {
    const fold = pendingFold();
    const cancel = event({ type: 'permission_resolved', data: { requestId: 'a', decision: 'cancelled', by: 'user' } });
    const answer = event({ type: 'question_resolved', data: { requestId: 'a', cancelled: true, answers: {} } });
    const p = permission('a', 2);
    const q = question('a', 3);
    const other = permission('b', 4);
    const unanswered = question('b', 5);
    for (const e of [cancel, answer, p, q, other, unanswered]) foldPending(fold, e);
    expect(pendingOf(fold)).toStrictEqual({ pendingPermissions: [p, other], pendingQuestions: [q, unanswered] });
    foldPending(fold, cancel);
    expect(pendingOf(fold)).toStrictEqual({ pendingPermissions: [other], pendingQuestions: [q, unanswered] });
    foldPending(fold, answer);
    expect(pendingOf(fold)).toStrictEqual({ pendingPermissions: [other], pendingQuestions: [unanswered] });
  });

  it('clears both queues on session end and accepts new requests afterwards', () => {
    const fold = pendingFold();
    const p = permission('a', 1);
    const q = question('b', 2);
    foldPending(fold, p);
    foldPending(fold, q);
    foldPending(fold, event({ type: 'turn_ended', data: { stopReason: 'cancelled' } }, 3));
    expect(pendingOf(fold)).toStrictEqual({ pendingPermissions: [p], pendingQuestions: [q] });
    foldPending(fold, event({ type: 'session_ended', data: { reason: 'stopped' } }, 4));
    expect(pendingOf(fold)).toStrictEqual({ pendingPermissions: [], pendingQuestions: [] });
    const next = question('b', 5);
    foldPending(fold, next);
    expect(pendingOf(fold).pendingQuestions).toEqual([next]);
  });
});

describe('composer controls', () => {
  it('starts with no reports and independent state per fold', () => {
    const a = controlsFold();
    const b = controlsFold();
    a.models.push(...info.models);
    a.efforts.push('high');
    a.levelNames.ask = 'Ask';
    expect(b).toStrictEqual({
      model: null, startModel: null, modelUnknown: false, effort: null, effortIsDefault: false, effortReported: false,
      level: null, models: [], efforts: [], levelNames: {}, limits: null, usageContext: null,
    });
  });

  it('keeps the starting model while handshake and mode changes override live values', () => {
    const f = controlsFold();
    foldControls(f, event({ type: 'session_started', data: { ...start, model: 'base', level: 'plan' } }));
    expect(f).toMatchObject({ model: 'base', startModel: 'base', level: 'plan' });
    foldControls(f, event({ type: 'session_info', data: info }));
    expect(f).toMatchObject({
      model: 'fast', startModel: 'base', level: 'ask', models: info.models, efforts: info.efforts,
      levelNames: info.levelNames, limits: info.contextLimits,
    });
    foldControls(f, event({ type: 'mode_changed', data: { level: 'auto' } }));
    const snapshot = structuredClone(f);
    foldControls(f, event({ type: 'session_info', data: { title: 'Only a title' } }));
    expect(f).toStrictEqual(snapshot);
    expect(f.level).toBe('auto');
  });

  it('distinguishes an unknown model from a missing update, then fills in the first known model', () => {
    const f = controlsFold();
    foldControls(f, event({ type: 'session_info', data: { model: null } }));
    expect(f).toMatchObject({ model: null, startModel: null, modelUnknown: true });
    foldControls(f, event({ type: 'model_changed', data: { modelId: 'one', effort: 'low', effortIsDefault: true } }));
    expect(f).toMatchObject({
      model: 'one', startModel: 'one', modelUnknown: false, effort: 'low', effortIsDefault: true, effortReported: true,
    });
    foldControls(f, event({ type: 'session_info', data: { effort: null } }));
    expect(f).toMatchObject({ effort: null, effortIsDefault: true });
    foldControls(f, event({ type: 'session_info', data: { effort: 'high' } }));
    expect(f).toMatchObject({ effort: 'high', effortIsDefault: false });
    foldControls(f, event({ type: 'model_changed', data: { modelId: 'two' } }));
    expect(f).toMatchObject({ model: 'two', startModel: 'one', effort: null, effortIsDefault: false, effortReported: true });
  });

  it('distinguishes omitted reports, nulls and explicitly supplied empty strings', () => {
    const f = controlsFold();
    foldControls(f, event({ type: 'session_info', data: { title: 'Loading' } }));
    expect(f).toMatchObject({ startModel: null, effort: null, effortReported: false });
    foldControls(f, event({ type: 'session_info', data: { model: '', effort: 'high' } }));
    expect(f).toMatchObject({ startModel: '', model: '', modelUnknown: false });
    foldControls(f, event({ type: 'model_changed', data: { modelId: 'next', effort: '' } }));
    expect(f).toMatchObject({ startModel: '', model: 'next', effort: '', effortReported: true });
    foldControls(f, event({ type: 'session_info', data: { model: null } }));
    expect(f).toMatchObject({ model: null, modelUnknown: true, effort: '' });
    foldControls(f, event({ type: 'session_started', data: { ...start, model: 'new' } }));
    expect(f).toMatchObject({ model: 'new', startModel: 'new', modelUnknown: false });
  });

  it('retains usage across token-only reports and resets session metadata on resume', () => {
    const f = controlsFold();
    foldControls(f, event({ type: 'session_info', data: { ...info, effort: 'high' } }));
    foldControls(f, event({ type: 'usage', data: { scope: 'session', context } }));
    foldControls(f, event({ type: 'usage', data: { scope: 'turn', tokens: { output: 5 } } }));
    expect(f.usageContext).toStrictEqual(context);
    foldControls(f, event({ type: 'session_started', data: { ...start, resumed: true } }));
    expect(f).toStrictEqual({
      model: 'fast', startModel: null, modelUnknown: false, level: 'ask', effort: 'high',
      effortIsDefault: false, effortReported: true, models: [], efforts: [], levelNames: {}, limits: null, usageContext: null,
    });
  });
});

describe('whole session and runtime reads', () => {
  const commands = event({ type: 'commands_available', data: { commands: [{ name: 'review' }] } }, 4);
  const p = permission('p', 1);
  const q = question('q', 2);
  const events = [p, q, event({ type: 'session_info', data: info }, 3), commands];

  it('advertises exactly the events a ranged scan needs', () => {
    expect(SESSION_FOLD_TYPES).toEqual(new Set([
      'permission_request', 'permission_resolved', 'question', 'question_resolved', 'session_ended',
      'session_started', 'session_info', 'usage', 'model_changed', 'mode_changed', 'commands_available',
    ]));
  });

  it('takes the last commands event, including an empty list, and ignores unrelated events', () => {
    expect(chatSessionFold().commands).toBeUndefined();
    const cleared = event({ type: 'commands_available', data: { commands: [] } }, 5);
    const f = chatSessionFoldOf([...events, cleared]);
    const snapshot = structuredClone(f);
    foldChatSession(f, event({ type: 'workspace_changed', data: { reason: 'vcs' } }, 6));
    expect(f).toStrictEqual(snapshot);
    expect(f.commands).toBe(cleared);
  });

  it('advances a clone without altering its source or previously received metadata', () => {
    const original = structuredClone(events);
    const source = chatSessionFoldOf(events);
    const copy = cloneChatSessionFold(source);
    expect(copy).toStrictEqual(source);
    foldChatSession(copy, event({ type: 'permission_resolved', data: { requestId: 'p', decision: 'allow', by: 'user' } }));
    foldChatSession(copy, event({ type: 'question_resolved', data: { requestId: 'q', answers: { choice: 'A' } } }));
    foldChatSession(copy, event({ type: 'session_info', data: { models: [], efforts: [], levelNames: {}, model: 'new' } }));
    expect(pendingOf(copy.pending)).toStrictEqual({ pendingPermissions: [], pendingQuestions: [] });
    expect(copy.controls).toMatchObject({ models: [], efforts: [], levelNames: {}, model: 'new' });
    expect(pendingOf(source.pending)).toStrictEqual({ pendingPermissions: [p], pendingQuestions: [q] });
    expect(source.controls).toMatchObject({ model: 'fast', startModel: 'fast', models: info.models, efforts: info.efforts });
    expect(events).toStrictEqual(original);
  });

  it('prefers the runtime scan without reading the transcript', async () => {
    const scanned = chatSessionFoldOf(events);
    await expect(readRuntimeSessionFold({
      readSessionFold: async () => scanned,
      readTranscript: async () => { throw new Error('unexpected transcript read'); },
    })).resolves.toBe(scanned);
  });

  it('surfaces a failed scan or transcript read instead of reporting an empty session', async () => {
    const failure = new Error('unavailable');
    const fail = async (): Promise<never> => { throw failure; };
    await expect(readRuntimeSessionFold({ readSessionFold: fail, readTranscript: async () => ({ kind: 'pty' }) }))
      .rejects.toBe(failure);
    await expect(readRuntimeSessionFold({ readTranscript: fail })).rejects.toBe(failure);
  });

  it('folds transcript events when no scan exists and treats PTY text as an empty session', async () => {
    const f = await readRuntimeSessionFold({ readTranscript: async () => ({ kind: 'chat', events }) });
    expect(f.commands).toBe(commands);
    expect(f.controls.model).toBe('fast');
    expect(f.pending.questions.get('q')).toBe(q);
    await expect(readRuntimeSessionFold({ readTranscript: async () => ({ kind: 'pty', text: 'raw' }) }))
      .resolves.toStrictEqual(chatSessionFold());
  });
});
