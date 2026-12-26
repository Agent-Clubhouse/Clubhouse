import { describe, expect, it } from 'vitest';
import { ICON_DATA_URL_MAX_LENGTH } from './icon-limits';
import {
  AGENT_ICON_ERROR_PREFIX, AGENT_ICON_LIMITS, AGENT_ICON_PNG_PREFIX, isAgentIconAdmission, isAgentIconReceipt,
  isAgentIconTarget, isAgentIconView, sameAgentIconTarget, type AgentIconChange, type AgentIconSummary, type AgentIconView,
} from './remote-agent-icon';
import { HOST_OPERATION_LIMITS } from './remote-host-operation';

const target = { projectId: 'Project_1', agentId: 'agent-A' };
const revision = 'a'.repeat(64);
const operation = '01234567-89ab-cdef-0123-456789abcdef';
const view: AgentIconView = { version: 1, target, revision, hasImage: false, emoji: null, editable: true };
const set: AgentIconChange = { target, revision, action: 'set', image: 'data:image/png;base64,AA==' };
const remove: AgentIconChange = { target, revision, action: 'remove' };
const upload = { action: 'set', bytes: set.image.length, digest: 'b'.repeat(64) };
const removal: AgentIconSummary = { action: 'remove', bytes: 0, digest: null };
const admission = (summary: unknown) => ({ operation, admission: 'c'.repeat(64), summary });
const receipt = { operation, subject: target, state: 'settled', applied: true };

describe('agent icon wire contract', () => {
  it('shares the local data URL and host record limits', () => {
    expect(AGENT_ICON_LIMITS).toStrictEqual({
      dataUrlChars: ICON_DATA_URL_MAX_LENGTH, bodyBytes: ICON_DATA_URL_MAX_LENGTH + 4096,
      maxPixels: 4096, records: HOST_OPERATION_LIMITS.records,
    });
    expect(AGENT_ICON_ERROR_PREFIX).toBe('agent_icon');
    expect(AGENT_ICON_PNG_PREFIX).toBe('data:image/png;base64,');
  });

  it('requires exactly two ASCII identifiers, each 1 to 200 characters', () => {
    expect(isAgentIconTarget(target)).toBe(true);
    expect(isAgentIconTarget({ projectId: 'p', agentId: 'a'.repeat(200) })).toBe(true);
    expect(isAgentIconTarget({ ...target, path: 'icon.png' })).toBe(false);
    for (const field of ['projectId', 'agentId']) {
      for (const value of [undefined, 42, '', 'a'.repeat(201), 'a.b', '/a', 'a/', 'a b', 'é']) {
        expect(isAgentIconTarget({ ...target, [field]: value }), field + '=' + value).toBe(false);
      }
    }
  });

  it('binds views and receipts to both identifiers by value', () => {
    expect(sameAgentIconTarget(target, { ...target })).toBe(true);
    for (const other of [{ ...target, projectId: 'elsewhere' }, { ...target, agentId: 'agent-B' }]) {
      expect(sameAgentIconTarget(target, other)).toBe(false);
      expect(isAgentIconView(view, other)).toBe(false);
      expect(isAgentIconReceipt(receipt, other, operation)).toBe(false);
    }
  });

  it('accepts an editable view or the running-agent lock with a bounded emoji', () => {
    expect(isAgentIconView(view, { ...target })).toBe(true);
    expect(isAgentIconView({ ...view, emoji: '' }, target)).toBe(true);
    expect(isAgentIconView({
      ...view, hasImage: true, emoji: '🐝'.repeat(32), editable: false, reason: 'agent_running',
    }, target)).toBe(true);
  });

  it('refuses malformed views and extra fields even inside the target', () => {
    for (const key of Object.keys(view)) {
      expect(isAgentIconView({ ...view, [key]: undefined }, target), key).toBe(false);
    }
    for (const patch of [
      { version: 2 }, { extra: true }, { target: { ...target, path: 'file' } }, { revision: 'G'.repeat(64) },
      { hasImage: 1 }, { editable: 'true' }, { emoji: 'x'.repeat(65) }, { emoji: 1 },
      { reason: 'busy' }, { reason: null },
    ]) expect(isAgentIconView({ ...view, ...patch }, target), JSON.stringify(patch)).toBe(false);
  });
});

describe('icon reviews', () => {
  it('admits extensible summaries at both byte bounds', () => {
    expect(isAgentIconAdmission(admission({ ...upload, bytes: ICON_DATA_URL_MAX_LENGTH, extra: true }), set)).toBe(true);
    expect(isAgentIconAdmission(admission(removal), remove)).toBe(true);
  });

  it('requires a digest exactly for uploads and matches the requested action', () => {
    expect(isAgentIconAdmission(admission({ ...upload, digest: null }), set)).toBe(false);
    expect(isAgentIconAdmission(admission({ ...removal, digest: upload.digest }), remove)).toBe(false);
    expect(isAgentIconAdmission(admission(removal), set)).toBe(false);
    expect(isAgentIconAdmission(admission(upload), remove)).toBe(false);
  });

  it('checks whole byte counts and revision digests', () => {
    for (const bytes of [undefined, -1, 0.5, ICON_DATA_URL_MAX_LENGTH + 1, '1']) {
      expect(isAgentIconAdmission(admission({ ...upload, bytes }), set)).toBe(false);
    }
    for (const digest of [undefined, 'short', 'G'.repeat(64)]) {
      expect(isAgentIconAdmission(admission({ ...upload, digest }), set)).toBe(false);
    }
  });

  it('keeps the outer admission closed and requires valid host credentials', () => {
    for (const patch of [{ operation: 'bad' }, { admission: 'bad' }, { extra: true }]) {
      expect(isAgentIconAdmission({ ...admission(upload), ...patch }, set)).toBe(false);
    }
  });
});

describe('icon receipts', () => {
  it('accepts pending, applied and refused operations in the icon error family', () => {
    expect(isAgentIconReceipt({ ...receipt, state: 'pending', applied: null }, target, operation)).toBe(true);
    expect(isAgentIconReceipt(receipt, { ...target }, operation)).toBe(true);
    expect(isAgentIconReceipt({ ...receipt, applied: false, error: 'agent_icon_changed' }, target, operation)).toBe(true);
  });

  it('rejects unrelated operations, foreign errors, malformed subjects and feature results', () => {
    for (const patch of [
      { operation: 'd'.repeat(36) }, { error: 'agent_folder_changed' }, { state: 'pending' },
      { subject: { ...target, path: 'icon.png' } }, { result: { saved: true } },
    ]) expect(isAgentIconReceipt({ ...receipt, ...patch }, target, operation), JSON.stringify(patch)).toBe(false);
  });
});
