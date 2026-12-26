import { describe, expect, it } from 'vitest';
import {
  GROUP_BOARD_ERROR_PREFIX, GROUP_BOARD_LIMITS, isGroupBoardAdmission, isGroupBoardChange,
  isGroupBoardReceipt, isGroupBoardSummary, isGroupBoardTarget, isGroupBoardView, sameGroupBoardTarget,
} from './remote-group-board';

const target = { groupProjectId: 'team_A-9' };
const other = { groupProjectId: 'team_a-9' };
const revision = 'a'.repeat(64);
const operation = '12345678-1234-1234-1234-123456abcdef';
const limits = { maxPerTopic: 1, maxTotal: 1_000_000 };
const clear = { action: 'clear', target, revision } as const;
const retention = { action: 'retention', target, revision, ...limits } as const;
const topic = { topic: 'Release', remove: 2, remain: 0 };
const cleared = { action: 'clear', topics: [topic], remove: 2 };
const trimmed = {
  action: 'retention', ...limits, remove: 3,
  topics: [{ ...topic, remain: 1 }, { topic: 'Updates', remove: 1, remain: 0 }],
};

describe('group board wire contract', () => {
  it('pins the error family and byte, retention and preview bounds', () => {
    expect(GROUP_BOARD_ERROR_PREFIX).toBe('group_board');
    expect(GROUP_BOARD_LIMITS).toEqual({
      bodyBytes: 4096, responseBytes: 65_536, maxLimit: 1_000_000, previewTopics: 256, previewBytes: 61_440,
    });
  });

  it('requires exactly one case-sensitive project ID with 1–200 safe characters', () => {
    for (const groupProjectId of ['a', target.groupProjectId, 'X'.repeat(200)]) {
      expect(isGroupBoardTarget({ groupProjectId })).toBe(true);
    }
    for (const groupProjectId of ['', 'a'.repeat(201), '/abc', 'abc/', 'a.b', 'a b', 42]) {
      expect(isGroupBoardTarget({ groupProjectId })).toBe(false);
    }
    expect(isGroupBoardTarget({ ...target, name: 'extra' })).toBe(false);
    expect(sameGroupBoardTarget({ ...target }, target)).toBe(true);
    expect(sameGroupBoardTarget(target, other)).toBe(false);
  });

  it('accepts only a closed change with a valid target and revision', () => {
    expect(isGroupBoardChange(retention)).toBe(true);
    expect(isGroupBoardChange(clear)).toBe(true);
    expect(isGroupBoardChange({ ...clear, ...limits })).toBe(false);
    expect(isGroupBoardChange({ ...clear, action: 'retention' })).toBe(false);
    for (const change of [clear, retention]) {
      expect(isGroupBoardChange({ ...change, target: { groupProjectId: '' } })).toBe(false);
      expect(isGroupBoardChange({ ...change, revision: 'A'.repeat(64) })).toBe(false);
      expect(isGroupBoardChange({ ...change, readProof: 'local only' })).toBe(false);
    }
    expect(isGroupBoardChange({ ...clear, action: 'delete' })).toBe(false);
  });

  it.each(['maxPerTopic', 'maxTotal'])('requires bounded %s for retention and forbids it for clear', field => {
    for (const value of [0, 1.5, 1_000_001, '1', undefined]) {
      expect(isGroupBoardChange({ ...retention, [field]: value })).toBe(false);
    }
    expect(isGroupBoardChange({ ...clear, [field]: 1 })).toBe(false);
  });

  it('binds a versioned view to the requested target, revision and whole-number limits and counts', () => {
    const view = { version: 1, target, revision, ...limits, messageCount: 0, topicCount: 0 };
    expect(isGroupBoardView(view, { ...target })).toBe(true);
    expect(isGroupBoardView(view, other)).toBe(false);
    for (const patch of [
      { version: 2 }, { revision: revision.slice(1) }, { target: { ...target, extra: true } }, { readProof: 'secret' },
      { maxPerTopic: 0 }, { maxTotal: 1_000_001 }, { messageCount: -1 }, { topicCount: 0.5 },
    ]) {
      expect(isGroupBoardView({ ...view, ...patch }, target)).toBe(false);
    }
  });
});

describe('isGroupBoardSummary', () => {
  it('accepts empty or exact previews and rejects either direction of a total mismatch', () => {
    expect(isGroupBoardSummary({ action: 'clear', topics: [], remove: 0 })).toBe(true);
    expect(isGroupBoardSummary(trimmed)).toBe(true);
    expect(isGroupBoardSummary(cleared)).toBe(true);
    expect(isGroupBoardSummary({ ...cleared, topics: [{ ...topic, messages: [] }] })).toBe(false);
    expect(isGroupBoardSummary({ ...cleared, readProof: 'local only' })).toBe(false);
    for (const remove of [2, 4]) expect(isGroupBoardSummary({ ...trimmed, remove })).toBe(false);
    expect(isGroupBoardSummary({ ...trimmed, action: 'delete' })).toBe(false);
  });

  it.each(['maxTotal', 'maxPerTopic'])('allows %s only for retention, where it is mandatory', field => {
    expect(isGroupBoardSummary({ ...cleared, [field]: 1 })).toBe(false);
    expect(isGroupBoardSummary({ ...trimmed, [field]: undefined })).toBe(false);
    expect(isGroupBoardSummary({ ...trimmed, [field]: 0 })).toBe(false);
  });

  it('requires each topic to lose at least one message and none to remain after clear', () => {
    expect(isGroupBoardSummary({ ...cleared, topics: [{ ...topic, remain: 1 }] })).toBe(false);
    expect(isGroupBoardSummary({ ...trimmed, topics: [{ ...topic, remain: -1 }], remove: 2 })).toBe(false);
    expect(isGroupBoardSummary({ ...cleared, topics: [{ ...topic, remove: 0 }], remove: 0 })).toBe(false);
    const fractional = ['one', 'two'].map(name => ({ ...topic, topic: name, remove: 1.5 }));
    expect(isGroupBoardSummary({ ...trimmed, topics: fractional })).toBe(false);
  });

  it('requires distinct, nonempty topic lines up to 200 characters', () => {
    const preview = (name: string) => ({ ...cleared, topics: [{ ...topic, topic: name }] });
    expect(isGroupBoardSummary(preview('x'.repeat(200)))).toBe(true);
    for (const name of ['', 'x'.repeat(201), 'two\nlines', 'bad\0name']) {
      expect(isGroupBoardSummary(preview(name))).toBe(false);
    }
    const pair = (name: string) => ({ ...cleared, topics: [topic, { ...topic, topic: name }], remove: 4 });
    expect(isGroupBoardSummary(pair('Release'))).toBe(false);
    expect(isGroupBoardSummary(pair('release'))).toBe(true);
  });

  it('caps previews at 256 topics even when every count balances', () => {
    const topics = Array.from({ length: 256 }, (_, i) => ({ topic: String(i), remove: 1, remain: 0 }));
    expect(isGroupBoardSummary({ ...cleared, topics, remove: 256 })).toBe(true);
    expect(isGroupBoardSummary({ ...cleared, topics: [...topics, topic], remove: 258 })).toBe(false);
  });
});

describe('group board review and recovery', () => {
  it('requires the admitted operation, proof and preview to agree with the requested change', () => {
    const admission = { operation, admission: revision, summary: trimmed };
    const admittedClear = { ...admission, summary: cleared };
    expect(isGroupBoardAdmission(admission, retention)).toBe(true);
    expect(isGroupBoardAdmission(admittedClear, clear)).toBe(true);
    expect(isGroupBoardAdmission(admission, clear)).toBe(false);
    expect(isGroupBoardAdmission(admittedClear, retention)).toBe(false);
    expect(isGroupBoardAdmission({ ...admission, admission: 'invalid' }, retention)).toBe(false);
    expect(isGroupBoardAdmission({ ...admission, operation: 'invalid' }, retention)).toBe(false);
    for (const patch of [{ maxPerTopic: 2 }, { maxTotal: 2 }, { remove: 4 }]) {
      expect(isGroupBoardAdmission({ ...admission, summary: { ...trimmed, ...patch } }, retention)).toBe(false);
    }
  });

  const settled = { operation, subject: target, state: 'settled', applied: true };
  const accepts = (patch: Record<string, unknown>) => isGroupBoardReceipt({ ...settled, ...patch }, target, operation);

  it('binds receipts to the operation, closed subject, state and error family', () => {
    expect(accepts({ state: 'pending', applied: null })).toBe(true);
    expect(accepts({ state: 'pending' })).toBe(false);
    expect(accepts({ applied: false, error: 'group_board_refused' })).toBe(true);
    expect(accepts({ applied: false, error: 'group_other_refused' })).toBe(false);
    expect(accepts({ operation: 'b'.repeat(36) })).toBe(false);
    expect(accepts({ subject: other })).toBe(false);
    expect(accepts({ subject: { ...target, extra: true } })).toBe(false);
  });

  it('only reports a closed removal count for an applied operation', () => {
    expect(accepts({})).toBe(true);
    expect(accepts({ result: { removed: 0 } })).toBe(true);
    expect(accepts({ result: { removed: 3 } })).toBe(true);
    for (const applied of [false, null]) expect(accepts({ applied, result: { removed: 1 } })).toBe(false);
    for (const result of [{ removed: -1 }, { removed: 1.5 }, { removed: 1, topics: [] }, {}, null]) {
      expect(accepts({ result })).toBe(false);
    }
  });
});
