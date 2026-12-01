import { describe, expect, it } from 'vitest';
import {
  isCheckpointAdmission, isCheckpointReceipt, isCheckpointResult, isCheckpointTarget, isCheckpointView,
  type CheckpointChange, type CheckpointView,
} from './remote-checkpoint-operation';

const target = { projectId: 'project-1', agentId: 'agent-1' };
const operation = '00000000-0000-4000-8000-000000000001';
const revision = 'a'.repeat(64);
const view = (): CheckpointView => ({
  version: 1, target, revision,
  turn: { sessionId: 'session:opaque/native.id', turnId: 'turn:opaque/native.id', shared: true, undoable: true },
  canRevert: true, canUndo: true,
});
const result = () => ({ reverted: ['src/restored.ts'], conflicts: ['src/changed.ts'], skipped: ['large.bin'], undoable: true });
const change: CheckpointChange = { target, revision, action: 'revert' };
const admission = () => ({ operation, admission: 'b'.repeat(64), summary: { action: 'revert', turnId: 'turn:opaque/native.id', force: false, shared: true, files: 3 } });
const receipt = () => ({ operation, subject: target, state: 'settled', applied: true, result: result() });

describe('remote checkpoint wire guards', () => {
  it('admits the exact host target and valid opaque session and turn identities', () => {
    expect(isCheckpointTarget(target)).toBe(true);
    expect(isCheckpointView(view(), target)).toBe(true);
    expect(isCheckpointTarget({ projectId: 'p'.repeat(240), agentId: 'a'.repeat(240) })).toBe(true);
    expect(isCheckpointView({ ...view(), target: { ...target, agentId: 'another-agent' } }, target)).toBe(false);
    expect(isCheckpointView(view(), { ...target, projectId: 'another-project' })).toBe(false);
  });

  it.each([
    { value: null }, { value: [] }, { value: { projectId: 'project-1' } }, { value: { ...target, path: '/caller/path' } },
    { value: { ...target, agentId: '../agent' } }, { value: { ...target, projectId: 'p'.repeat(241) } },
  ])('rejects missing, path-like or extended targets: %j', ({ value }) => {
    expect(isCheckpointTarget(value)).toBe(false);
  });

  it.each([
    { version: 2 }, { revision: '' }, { revision: 'A'.repeat(64) }, { canRevert: 'yes' },
    { localPath: '/caller/path' }, { reason: '/private/host/error' }, { reason: 'unknown reason' },
  ])('rejects unsupported or malformed view fields without inferring defaults: %j', (patch) => {
    expect(isCheckpointView({ ...view(), ...patch }, target)).toBe(false);
  });

  it('allows no-turn views only with both actions disabled', () => {
    expect(isCheckpointView({ ...view(), turn: null, canRevert: false, canUndo: false }, target)).toBe(true);
    expect(isCheckpointView({ ...view(), turn: null, canRevert: true, canUndo: false }, target)).toBe(false);
    expect(isCheckpointView({ ...view(), turn: null, canRevert: false, canUndo: true }, target)).toBe(false);
  });

  it.each(['', 'x'.repeat(1025), 'session\nwith-control'])('rejects unusable native identities while retaining opaque punctuation', (value) => {
    expect(isCheckpointView({ ...view(), turn: { ...view().turn!, sessionId: value } }, target)).toBe(false);
    expect(isCheckpointView({ ...view(), turn: { ...view().turn!, turnId: value } }, target)).toBe(false);
  });

  it('matches the human-reviewed action and force flag instead of accepting another action admission', () => {
    expect(isCheckpointAdmission(admission(), change)).toBe(true);
    expect(isCheckpointAdmission(admission(), { ...change, action: 'undo' })).toBe(false);
    expect(isCheckpointAdmission(admission(), { ...change, force: true })).toBe(false);
    const force = { ...admission(), summary: { ...admission().summary, force: true } };
    expect(isCheckpointAdmission(force, { ...change, force: true })).toBe(true);
    const undo = { ...admission(), summary: { ...admission().summary, action: 'undo' } };
    expect(isCheckpointAdmission(undo, { ...change, action: 'undo' })).toBe(true);
    expect(isCheckpointAdmission({ ...undo, summary: { ...undo.summary, force: true } }, { ...change, action: 'undo', force: true })).toBe(false);
    for (const files of [-1, 0.5, 1001, Number.NaN]) {
      expect(isCheckpointAdmission({ ...admission(), summary: { ...admission().summary, files } }, change)).toBe(false);
    }
  });

  it('rejects extra admission fields, invalid tokens and unknown summary fields', () => {
    expect(isCheckpointAdmission({ ...admission(), admission: 'invalid' }, change)).toBe(false);
    expect(isCheckpointAdmission({ ...admission(), operation: 'not-an-operation' }, change)).toBe(false);
    expect(isCheckpointAdmission({ ...admission(), target }, change)).toBe(false);
    expect(isCheckpointAdmission({ ...admission(), summary: { ...admission().summary, overwritePath: 'another-file' } }, change)).toBe(false);
  });

  it('requires actual bounded result arrays before confirming applied work', () => {
    expect(isCheckpointResult(result())).toBe(true);
    expect(isCheckpointResult({ reverted: [], conflicts: [], skipped: [] })).toBe(true);
    expect(isCheckpointReceipt(receipt(), target, operation)).toBe(true);
    const withoutResult = { operation, subject: target, state: 'settled', applied: true };
    expect(isCheckpointReceipt(withoutResult, target, operation)).toBe(false);
    expect(isCheckpointResult({ ...result(), reverted: ['x'.repeat(4097)] })).toBe(false);
    expect(isCheckpointResult({ ...result(), conflicts: Array.from({ length: 1001 }, () => 'file') })).toBe(false);
    expect(isCheckpointResult({ ...result(), skipped: [null] })).toBe(false);
    expect(isCheckpointResult({ ...result(), undoable: 'yes' })).toBe(false);
    expect(isCheckpointResult({ ...result(), extra: true })).toBe(false);
  });

  it('keeps pending, definite refusal and indeterminate outcomes distinct', () => {
    const pending = { operation, subject: target, state: 'pending', applied: null };
    expect(isCheckpointReceipt(pending, target, operation)).toBe(true);
    expect(isCheckpointReceipt({ ...pending, applied: false }, target, operation)).toBe(false);
    expect(isCheckpointReceipt({ ...pending, result: result() }, target, operation)).toBe(false);
    expect(isCheckpointReceipt({ ...pending, error: 'checkpoint_busy' }, target, operation)).toBe(false);
    expect(isCheckpointReceipt({ ...pending, state: 'settled', applied: false, error: 'checkpoint_busy' }, target, operation)).toBe(true);
    expect(isCheckpointReceipt({ ...pending, state: 'settled', applied: null, error: 'checkpoint_outcome_unknown' }, target, operation)).toBe(true);
  });

  it('accepts only the original operation, subject, error family and known receipt fields', () => {
    expect(isCheckpointReceipt(receipt(), target, '00000000-0000-4000-8000-000000000002')).toBe(false);
    expect(isCheckpointReceipt({ ...receipt(), subject: { ...target, agentId: 'another-agent' } }, target, operation)).toBe(false);
    expect(isCheckpointReceipt({ ...receipt(), error: 'agent_icon_stale' }, target, operation)).toBe(false);
    expect(isCheckpointReceipt({ ...receipt(), error: 'checkpoint_stale /private/path' }, target, operation)).toBe(false);
    expect(isCheckpointReceipt({ ...receipt(), retryPost: true }, target, operation)).toBe(false);
  });
});
