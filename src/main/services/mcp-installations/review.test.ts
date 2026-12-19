import { describe, expect, it, vi } from 'vitest';
import { InstallationReviews, parseInstallationCall, type ReviewRequest } from './review';

const selection = {
  agent: 'durable_1700000000000_0123456789abcdef', project: 'proj_1700000000000_abcdef',
  part: 'asset-12345678-0000-4000-8000-000000000001',
  definition: 'definition-12345678-0000-4000-8000-000000000002',
  settings: 'settings-12345678-0000-4000-8000-000000000003',
  secretRef: 'slot-12345678-0000-4000-8000-000000000004',
};
const preview = {
  host: 'Desktop', agent: 'Example agent', part: 'Notes', urlHost: 'service.example:8443',
  scopes: ['notes.read'], changes: ['Use the selected workspace'],
};
const request: ReviewRequest = {
  caller: 'controller', tool: 'propose_mcp_install', binding: [1], preview,
  selection, current: () => true,
};

describe('installation review', () => {
  it('accepts only closed selectors and never reads or serializes an accessor', () => {
    const read = vi.fn();
    const toJSON = vi.fn();
    for (const input of [
      { ...selection, toJSON }, { ...selection, secretRef: 'Bearer synthetic-value' },
      { ...selection, settings: { secret: 'synthetic-value' } }, { ...selection, path: '/tmp' },
      { ...selection, [Symbol()]: 'value' }, { ...selection, get agent() { return read(); } },
      Object.defineProperty({ ...selection }, 'hidden', { value: 1 }), Object.create(selection),
    ]) expect(parseInstallationCall(request.tool, input)).toBeNull();
    expect(toJSON).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    const parsed = parseInstallationCall(request.tool, selection);
    expect(parsed).toEqual(selection);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it('shows only the immutable reviewed host preview and consumes one exact retry', () => {
    const queue = new InstallationReviews(() => 100);
    const scopes = [...preview.scopes];
    expect(queue.request({ ...request, preview: { ...preview, scopes } })).toBe('pending');
    scopes.push('changed');
    const [card] = queue.list();
    expect(card).toEqual({
      ...preview, id: expect.any(String), action: 'Stage installation settings', expiresAt: 120100, entryRequired: false,
    });
    expect(queue.request(request)).toBe('pending');
    expect(queue.answer(card.id, card.action, card.expiresAt, true)).toBe('accepted');
    expect(queue.answer(card.id, card.action, card.expiresAt, true)).toBe('stale');
    expect(queue.request(request)).toBe('approved');
    expect(queue.request(request)).toBe('pending');
    expect(queue.list()[0].id).not.toBe(card.id);
  });

  it.each(['user@service.example', 'service.example/', 'service.example?x=y', 'service.example#fragment',
    'https://service.example', 'service.example/path'])('rejects a non-host preview %s', urlHost => {
    const queue = new InstallationReviews();
    expect(() => queue.request({ ...request, preview: { ...preview, urlHost } })).toThrow('Invalid preview');
    expect(queue.list()).toEqual([]);
  });

  it('discards approval on lifecycle, preview, reference or grant drift', () => {
    for (const change of [
      { binding: [2] }, { preview: { ...preview, changes: ['Replace workspace'] } },
      { selection: { ...selection, settings: selection.settings.slice(0, -1) + '8' } },
    ]) {
      const queue = new InstallationReviews();
      queue.request(request);
      const [card] = queue.list();
      queue.answer(card.id, card.action, card.expiresAt, true);
      expect(queue.request({ ...request, ...change })).toBe('pending');
      expect(queue.request(request)).toBe('pending');
    }
    let current = true;
    const queue = new InstallationReviews();
    queue.request({ ...request, current: () => current });
    const [card] = queue.list();
    current = false;
    expect(queue.answer(card.id, card.action, card.expiresAt, true)).toBe('stale');
    expect(queue.list()).toEqual([]);
  });

  it('refuses a late host entry when the selected slot was replaced', async () => {
    const queue = new InstallationReviews();
    let release!: () => void;
    queue.request({ ...request, enter: () => new Promise(resolve => { release = () => resolve('entered'); }) });
    const [card] = queue.list();
    const pending = queue.enter(card.id, card.action, card.expiresAt, () => true);
    expect(await queue.enter(card.id, card.action, card.expiresAt, () => true)).toBe('unavailable');
    queue.request({ ...request, binding: [2] });
    release();
    expect(await pending).toBe('unavailable');
    expect(queue.list()[0].id).not.toBe(card.id);
  });
});
