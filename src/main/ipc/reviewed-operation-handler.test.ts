import { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appLog } from '../services/log-service';
import { createMockHostEvent, installTestHostEntryUrl } from './__test-utils__/mock-host-event';
import { agentFileRules, reviewedOperationHandler, withReadProof } from './reviewed-operation-handler';
import { HOST_SENDER_REFUSED_ERROR, setHostEntryUrl } from './validation';

vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

const target = { id: 'agent' };
const revision = 'a'.repeat(64);
const readProof = 'b'.repeat(64);
const change = { target, revision, content: 'text' };
const review = { ...change, readProof };
const operation = 'fedcba98-7654-3210-abcd-123456789abc';
const commit = { operation, admission: 'c'.repeat(64) };
const isTarget = (v: unknown): v is typeof target => !!v && typeof v === 'object' && 'id' in v && v.id === target.id;
const isChange = (v: unknown): v is typeof change =>
  !!v && typeof v === 'object' && !('readProof' in v) && 'target' in v && isTarget(v.target)
  && 'revision' in v && typeof v.revision === 'string' && 'content' in v && typeof v.content === 'string';
const rules = { prefix: 'file', isTarget, isChange };

describe('agent file changes', () => {
  it('validates the revision before passing just the change to its predicate', () => {
    const check = vi.fn(isChange);
    const accepts = withReadProof((value): value is typeof change => check(value));
    for (const proof of [undefined, 'a'.repeat(63), 'X'.repeat(64)]) {
      expect(accepts({ ...change, readProof: proof })).toBe(false);
    }
    expect(check).not.toHaveBeenCalled();
    expect(accepts(review)).toBe(true);
    expect(check).toHaveBeenCalledExactlyOnceWith(change);
    expect(accepts({ ...review, content: 0 })).toBe(false);
    expect(review.readProof).toBe(readProof);
  });

  it('requires proof even without a size limit', () => {
    const file = agentFileRules(rules);
    expect(file.changeKeys).toEqual(['target', 'revision', 'content', 'readProof']);
    expect(file.isChange(review)).toBe(true);
    expect(file.isChange(change)).toBe(false);
    expect(file.isTooLarge(review)).toBe(false);
  });

  it('sizes only a proven, well-shaped change and counts just the file payload', () => {
    const fits = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const file = agentFileRules({ ...rules, size: { isShape: isChange, fits } });
    expect(file.isTooLarge(change)).toBe(false);
    expect(file.isTooLarge({ ...review, content: null })).toBe(false);
    expect(fits).not.toHaveBeenCalled();
    expect(file.isTooLarge(review)).toBe(false);
    expect(file.isTooLarge({ ...review, content: 'longer' })).toBe(true);
    expect(fits.mock.calls).toEqual([[{ revision, content: 'text' }], [{ revision, content: 'longer' }]]);
  });
});

function setup(malformed?: string) {
  const event = createMockHostEvent();
  const doc = { current: vi.fn() };
  const open = vi.fn((): [typeof doc] => [doc]);
  const op = {
    ...agentFileRules(rules), malformed, isTooLarge: vi.fn(() => false),
    otherRead: vi.fn((): Promise<unknown> | undefined => undefined),
    read: vi.fn().mockResolvedValue('read'), review: vi.fn().mockResolvedValue('reviewed'),
    submit: vi.fn().mockResolvedValue('submitted'), outcome: vi.fn().mockResolvedValue('pending'),
  };
  const handler = reviewedOperationHandler('file:change', open, op);
  const invoke = (action: string, raw: unknown) => handler(event, 'host', action, raw);
  return { handler, event, open, doc, op, invoke };
}

describe('reviewedOperationHandler', () => {
  beforeEach(() => {
    installTestHostEntryUrl();
    vi.spyOn(BrowserWindow, 'fromWebContents').mockReturnValue({ isDestroyed: () => false } as BrowserWindow);
  });
  afterEach(() => setHostEntryUrl(null));

  it('refuses a subframe before opening a document or validating arguments', () => {
    const { handler, open } = setup();
    const frame = createMockHostEvent({ subframeUrl: 'https://example.org' });
    expect(() => handler(frame, '', 'read')).toThrow(HOST_SENDER_REFUSED_ERROR);
    expect(open).not.toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith('core:security', 'warn', expect.any(String),
      { meta: { channel: 'file:change', reason: 'subframe_sender' } });
  });

  it('opens the event scope before rejecting an empty or overlong host', async () => {
    const { handler, event, open, op } = setup();
    await expect(handler(event, '', 'read', target)).rejects.toThrow('host must be at least 1 character');
    await expect(handler(event, 'h'.repeat(257), 'read', target)).rejects.toThrow('host must be at most 256 characters');
    expect(open.mock.calls).toEqual([[event], [event]]);
    expect(op.otherRead).not.toHaveBeenCalled();
  });

  it('gives alternate reads first refusal and passes the scope through on fallthrough', async () => {
    const { handler, event, op, doc } = setup();
    op.otherRead.mockResolvedValueOnce(null);
    await expect(handler(event, 'h', 'read', target)).resolves.toBeNull();
    expect(op.otherRead).toHaveBeenCalledExactlyOnceWith('read', target, 'h', doc);
    expect(op.read).not.toHaveBeenCalled();
    const host = 'h'.repeat(256);
    await expect(handler(event, host, 'read', target)).resolves.toBe('read');
    expect(op.read).toHaveBeenCalledExactlyOnceWith(host, target, doc);
  });

  it('requires the read action, a matching target and an implemented reader', async () => {
    const { event, op, invoke } = setup();
    await expect(invoke('read', {})).rejects.toThrow('file_invalid');
    await expect(invoke('unknown', target)).rejects.toThrow('invalid_request');
    expect(op.read).not.toHaveBeenCalled();
    const noRead = reviewedOperationHandler('file:change', (): [] => [], {
      ...op, read: undefined, otherRead: undefined, isTooLarge: undefined,
    });
    await expect(noRead(event, 'host', 'read', target)).rejects.toThrow('invalid_request');
    await expect(noRead(event, 'host', 'review', review)).resolves.toBe('reviewed');
  });

  it('distinguishes malformed records from invalid changes before any review', async () => {
    const { op, invoke } = setup();
    const malformed: unknown[] = [null, 12, [], { ...review, extra: true }];
    for (const raw of malformed) {
      await expect(invoke('review', raw)).rejects.toThrow('invalid_request');
    }
    expect(op.isTooLarge).not.toHaveBeenCalled();
    await expect(invoke('review', change)).rejects.toThrow('file_invalid');
    expect(op.review).not.toHaveBeenCalled();
  });

  it('honors the resource refusal on closed review and operation records', async () => {
    const { invoke } = setup('bad_fields');
    await expect(invoke('review', { ...review, extra: true })).rejects.toThrow('bad_fields');
    await expect(invoke('submit', { target, ...commit, extra: true })).rejects.toThrow('bad_fields');
    await expect(invoke('status', { target, operation, extra: true })).rejects.toThrow('bad_fields');
  });

  it('reports size before change validity and forwards the complete accepted review', async () => {
    const { op, doc, invoke } = setup();
    const validate = vi.spyOn(op, 'isChange');
    op.isTooLarge.mockReturnValueOnce(true);
    await expect(invoke('review', change)).rejects.toThrow('file_too_large');
    expect(validate).not.toHaveBeenCalled();
    await expect(invoke('review', review)).resolves.toBe('reviewed');
    expect(op.review).toHaveBeenCalledExactlyOnceWith('host', review, doc);
  });

  it('separates the target from the commit and recovers with the operation alone', async () => {
    const { op, doc, invoke } = setup();
    await expect(invoke('submit', { target, ...commit })).resolves.toBe('submitted');
    expect(op.submit).toHaveBeenCalledExactlyOnceWith('host', target, commit, doc);
    await expect(invoke('status', { target, operation })).resolves.toBe('pending');
    expect(op.outcome).toHaveBeenCalledExactlyOnceWith('host', target, operation, doc);
  });

  it.each([
    ['submit', { target: {}, ...commit }], ['submit', { target, operation }],
    ['submit', { target, ...commit, operation: operation.slice(1) }], ['submit', { target, ...commit, admission: 'G'.repeat(64) }],
    ['status', { target, ...commit }], ['status', { target, operation, admission: '' }],
    ['status', { target, operation: operation.toUpperCase() }],
    ['unknown', { target, operation }], ['unknown', { target, ...commit }],
  ] as const)('refuses invalid %s requests (%#)', async (action, raw) => {
    const { op, invoke } = setup();
    await expect(invoke(action, raw)).rejects.toThrow('file_invalid');
    expect(op.submit).not.toHaveBeenCalled();
    expect(op.outcome).not.toHaveBeenCalled();
  });

  it('checks that the document is still current after the answer arrives', async () => {
    const { doc, invoke } = setup();
    const result = invoke('read', target);
    expect(doc.current).not.toHaveBeenCalled();
    doc.current.mockImplementation(() => { throw new Error('document closed'); });
    await expect(result).rejects.toThrow('document closed');
  });
});
