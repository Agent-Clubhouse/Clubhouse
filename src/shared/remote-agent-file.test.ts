import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agentFileContract, isAgentFileSource, isAgentFileTarget, isBoundedText, isMessageText,
  messageFits, sameAgentFileTarget, type AgentFileSource, type AgentFileTarget,
} from './remote-agent-file';

const target = { projectId: 'project_1', agentId: 'agent-A' };
const other = { ...target, agentId: 'agent-B' };
const source = { provider: 'claude-code', relative: '.config/agent-A/rules', scope: 'agent-worktree' } as const;
const change = { target, revision: 'a'.repeat(64), content: 'rules' };
const view = { ...change, ...source, version: 1, editable: true };
const operation = '01234567-89ab-cdef-0123-456789abcdef';
const summary = { ...source, content: change.content };
const admission = { operation, admission: 'b'.repeat(64), summary };
const receipt = { operation, subject: target, state: 'settled', applied: true, result: { saved: true } };

describe('agent file identity', () => {
  it('accepts bounded ordinary project and agent identifiers only', () => {
    expect(isAgentFileTarget(target)).toBe(true);
    expect(isAgentFileTarget({ projectId: 'p', agentId: 'a'.repeat(200) })).toBe(true);
    expect(isAgentFileTarget({ projectId: 'p', agentId: 'dispatcher' })).toBe(true);
    for (const invalid of [
      { ...target, projectId: 'dispatcher' }, { ...target, projectId: 'p/p' },
      { ...target, agentId: '' }, { ...target, agentId: 'a.b' }, { ...target, agentId: 'a'.repeat(201) },
      { ...target, path: 'unexpected' }, { projectId: 'p' }, null,
    ]) expect(isAgentFileTarget(invalid)).toBe(false);
  });

  it('compares both ids by value', () => {
    expect(sameAgentFileTarget(target, { ...target })).toBe(true);
    expect(sameAgentFileTarget(target, other)).toBe(false);
    expect(sameAgentFileTarget(target, { ...target, projectId: 'other' })).toBe(false);
  });
});

describe('agent file source on the wire', () => {
  it('accepts either scope, both path separators and the exact length limits', () => {
    expect(isAgentFileSource(source)).toBe(true);
    expect(isAgentFileSource({ ...source, relative: '.config\\règles du projet', scope: 'shared-project-root' })).toBe(true);
    expect(isAgentFileSource({ ...source, provider: 'x'.repeat(100), relative: 'x'.repeat(4096) })).toBe(true);
  });

  it.each([
    ['empty segments', ['', 'a//b', 'a/']],
    ['dot segments', ['a/./b', 'a\\..\\b', '../a']],
    ['rooted paths', ['/root', '\\root', 'C:\\file']],
    ['alternate streams', ['dir/file:extra']],
    ['ASCII controls', ['a\0b', 'a\x1fb', 'a\x7fb']],
  ] as const)('rejects %s on every host', (_, paths) => {
    for (const relative of paths) expect(isAgentFileSource({ ...source, relative }), JSON.stringify(relative)).toBe(false);
  });

  it('refuses oversized paths, unknown scopes and malformed providers', () => {
    for (const fields of [
      { relative: 'x'.repeat(4097) }, { relative: null }, { scope: 'home' },
      { provider: '' }, { provider: 'a.b' }, { provider: 'p'.repeat(101) }, { provider: 5 },
    ]) expect(isAgentFileSource({ ...source, ...fields })).toBe(false);
  });
});

describe('UTF-8 and JSON limits', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('rejects obviously oversized input before allocating an encoded copy', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    const text = 'x'.repeat(65);
    expect(isBoundedText(text, 64)).toBe(false);
    expect(isMessageText(text, 64)).toBe(false);
    expect(encode).not.toHaveBeenCalledWith(text);
  });

  it('counts encoded bytes and requires the original text to survive decoding', () => {
    expect(isBoundedText('', 0)).toBe(true);
    expect(isBoundedText('🍏', 4)).toBe(true);
    expect(isBoundedText('🍏', 3)).toBe(false);
    expect(isBoundedText('\ufeffa', 4)).toBe(true);
    expect(isBoundedText('\ud800', 3)).toBe(false);
    expect(isBoundedText(null, 10)).toBe(false);
  });

  it('counts JSON quotes, escaping and non-ASCII bytes and refuses unserializable input', () => {
    expect(messageFits('é\n', 6)).toBe(true);
    expect(messageFits('é\n', 5)).toBe(false);
    expect(messageFits(1n, 100)).toBe(false);
  });

  it('includes the content wrapper and rejects lone surrogates even though JSON escapes them', () => {
    // {"content":"é"} takes 14 bytes plus the two-byte character.
    expect(isMessageText('é', 16)).toBe(true);
    expect(isMessageText('é', 15)).toBe(false);
    expect(isMessageText('\udfff', 64)).toBe(false);
    expect(isMessageText(null, 64)).toBe(false);
  });
});

const rules = {
  prefix: 'rules', bytes: 512, readOnly: 'busy',
  isTarget: isAgentFileTarget, sameTarget: sameAgentFileTarget,
  isText: (value: unknown): value is string => isBoundedText(value, 8),
};
const file = agentFileContract(rules);

describe('agentFileContract', () => {
  it('exposes the file policy and omits the size classifier for independently bounded text', () => {
    expect(file).toMatchObject({ prefix: 'rules', bytes: 512, readOnly: 'busy' });
    expect(file.size).toBeUndefined();
    expect(file.isTarget({ ...target, projectId: 'dispatcher' })).toBe(false);
    expect(file.sameTarget(target, other)).toBe(false);
    expect(file.isText('🍏🍏🍏')).toBe(false);
  });

  it('accepts only a closed change with valid target, revision and text', () => {
    expect(file.isChange(change)).toBe(true);
    for (const patch of [
      { target: other.agentId }, { revision: 'bad' }, { content: 'too many bytes' },
      { content: false }, { readProof: 'local-only' },
    ]) expect(file.isChange({ ...change, ...patch })).toBe(false);
    expect(file.isChange(null)).toBe(false);
  });

  it('ties a view to the requested target and limits read-only reasons to non-editable views', () => {
    expect(file.isView(view, { ...target })).toBe(true);
    expect(file.isView(null, target)).toBe(false);
    expect(file.isView({ ...view, editable: false }, target)).toBe(true);
    expect(file.isView({ ...view, editable: false, reason: 'busy' }, target)).toBe(true);
    expect(file.isView(view, other)).toBe(false);
    for (const patch of [
      { version: 2 }, { revision: null }, { editable: 1 }, { reason: 'busy' }, { reason: null },
      { target: { ...target, extra: true } },
      { editable: false, reason: 'other' }, { relative: '../rules' }, { content: 'too many bytes' },
      { readProof: 'local-only' },
    ]) expect(file.isView({ ...view, ...patch }, target)).toBe(false);
  });

  it('requires a complete review of exactly the proposed content from a valid source', () => {
    expect(file.isAdmission(admission, change)).toBe(true);
    for (const patch of [
      { content: 'other' }, { relative: '/rules' }, { target },
    ]) expect(file.isAdmission({ ...admission, summary: { ...summary, ...patch } }, change)).toBe(false);
    expect(file.isAdmission({ ...admission, summary: null }, change)).toBe(false);
    expect(file.isAdmission({ ...admission, admission: 'bad' }, change)).toBe(false);
    const content = 'too many bytes';
    expect(file.isAdmission({ ...admission, summary: { ...summary, content } }, { ...change, content })).toBe(false);
  });

  it('binds receipts to operation, subject and error family, permitting only an applied save result', () => {
    expect(file.isReceipt(receipt, target, operation)).toBe(true);
    expect(file.isReceipt(receipt, other, operation)).toBe(false);
    expect(file.isReceipt(receipt, target, 'other')).toBe(false);
    const pending = { operation, subject: target, state: 'pending', applied: null };
    expect(file.isReceipt(pending, target, operation)).toBe(true);
    expect(file.isReceipt({ ...pending, state: 'settled', applied: false, error: 'rules_busy' }, target, operation)).toBe(true);
    for (const patch of [
      { result: null }, { result: { saved: false } }, { result: { saved: true, content: 'private' } },
      { subject: { ...target, extra: true } },
      { applied: false }, { applied: null }, { error: 'other_busy' },
    ]) expect(file.isReceipt({ ...receipt, ...patch }, target, operation)).toBe(false);
  });
});

describe('feature-specific agent file rules', () => {
  const extended = agentFileContract<AgentFileTarget, AgentFileSource & { missing: boolean }, 'busy', { changed: boolean }>({
    ...rules,
    extra: { keys: ['missing'], isValid: value => typeof value.missing === 'boolean' },
    isPathOf: (relative, requested) => relative === '.config/' + requested.agentId + '/rules',
    isShown: content => content !== 'hidden',
    isText: (value): value is string => isMessageText(value, rules.bytes),
    fits: message => messageFits(message, rules.bytes),
    result: {
      isResult: value => typeof value.changed === 'boolean',
      agrees: (result, applied) => result.changed === applied,
    },
  });

  it('distinguishes malformed changes from well-shaped messages over the byte budget', () => {
    const oversized = { ...change, content: 'é'.repeat(220) };
    expect(extended.isChange(oversized)).toBe(true);
    expect(extended.size!.isShape({ ...change, content: false })).toBe(false);
    expect(extended.size!.isShape(oversized)).toBe(true);
    expect(extended.size!.fits(change)).toBe(true);
    expect(extended.size!.fits(oversized)).toBe(false);
  });

  it('checks the byte budget of the entire view and admission including source metadata', () => {
    const content = 'é'.repeat(180);
    expect(extended.isText(content)).toBe(true);
    expect(extended.isView({ ...view, content, missing: false }, target)).toBe(false);
    const review = { ...admission, summary: { ...summary, content, missing: false } };
    expect(extended.isAdmission(review, { ...change, content })).toBe(false);
  });

  it('binds reviewed paths to the proposed target and validates extra metadata', () => {
    const review = { ...admission, summary: { ...summary, missing: false } };
    expect(extended.isAdmission(review, change)).toBe(true);
    expect(extended.isAdmission(review, { ...change, target: other })).toBe(false);
    expect(extended.isAdmission(admission, change)).toBe(false);
  });

  it('checks extra source fields, target-specific paths and display-only restrictions', () => {
    const full = { ...view, missing: false };
    expect(extended.isView(full, target)).toBe(true);
    expect(extended.isView(view, target)).toBe(false);
    expect(extended.isView({ ...full, relative: '.config/agent-B/rules' }, target)).toBe(false);
    expect(extended.isView({ ...full, content: 'hidden' }, target)).toBe(false);
    expect(extended.isChange({ ...change, content: 'hidden' })).toBe(true);
  });

  it('checks the custom result and its agreement with the applied flag', () => {
    const unchanged = { ...receipt, applied: false, result: { changed: false } };
    expect(extended.isReceipt(unchanged, target, operation)).toBe(true);
    expect(extended.isReceipt({ ...unchanged, applied: true }, target, operation)).toBe(false);
    expect(extended.isReceipt({ ...receipt, applied: null, result: { changed: null } }, target, operation)).toBe(false);
    expect(extended.isReceipt(receipt, target, operation)).toBe(false);
  });
});
