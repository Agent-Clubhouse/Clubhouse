import { describe, expect, it } from 'vitest';
import {
  MANAGED_MCP_CONTROL_BYTES, MANAGED_MCPS_PREFIX, cleanedManagedMcpDraft,
  isLocalManagedMcpAdmission, isLocalManagedMcpChange, isManagedMcpAdmission, isManagedMcpChange,
  isManagedMcpDraft, isManagedMcpHeader, isManagedMcpReceipt, isManagedMcpView,
} from './remote-managed-mcps';

const revision = 'a'.repeat(64);
const readProof = 'b'.repeat(64);
const digest = 'c'.repeat(64);
const session = '11111111-1111-1111-1111-111111111111';
const operation = '22222222-2222-2222-2222-222222222222';
const agent = { projectId: 'project', agentId: 'agent' };
const target = { ...agent, partId: 'tools' };
const content = { serverKey: ' key ', transport: 'http' as const };
const draft = { name: '  Tools ', description: ' Help\n', content };
const part = { id: target.partId, revision: 2, builtin: false, name: 'Tools', description: 'Help' };
const view = {
  version: 1, target, revision, selected: true, templates: ['basic'],
  consumers: [{ name: 'Worker', project: 'Workspace', running: true }],
};
const change = { target, revision, action: 'update' as const };
const staged = { ...change, stage: { session, digest } };
const local = { ...change, readProof, draft };
const summaryFields = { ...content, name: 'Tools', description: 'Help', payloadHash: revision };
const summary = { ...summaryFields, action: 'update', shared: true, stageDigest: digest };
const review = { operation, admission: 'd'.repeat(64), summary };

describe('managed MCP wire format', () => {
  it('uses the MCP error family and 512 KiB control budget', () => {
    expect(MANAGED_MCPS_PREFIX).toBe('managed_mcps');
    expect(MANAGED_MCP_CONTROL_BYTES).toBe(512 * 1024);
  });

  it.each(['http', 'stdio', 'sse'])('accepts %s with and without literal optional fields', transport => {
    expect(isManagedMcpDraft({ ...draft, content: { ...content, transport } })).toBe(true);
    expect(isManagedMcpDraft({
      ...draft, content: { ...content, transport, command: '', url: ' url ', args: [' --arg '], envVars: ['A=B'] },
    })).toBe(true);
  });

  it('leaves byte limits to staging, even for commands larger than the control frame', () => {
    const command = 'x'.repeat(MANAGED_MCP_CONTROL_BYTES + 1);
    expect(isManagedMcpDraft({ ...draft, content: { ...content, transport: 'stdio', command } })).toBe(true);
  });

  it.each([
    { transport: 'ws' }, { serverKey: 1 }, { command: false }, { url: 4 }, { args: ['ok', 2] },
    { envVars: [false] }, { args: 'flag' }, { envVars: {} }, { unknown: true },
  ])('rejects malformed content %j', fields => {
    expect(isManagedMcpDraft({ ...draft, content: { ...content, ...fields } })).toBe(false);
  });

  it('requires a closed draft with words, content and a server key', () => {
    expect(isManagedMcpDraft({ ...draft, extra: true })).toBe(false);
    expect(isManagedMcpDraft({ ...draft, name: 'x'.repeat(201) })).toBe(false);
    expect(isManagedMcpDraft({ name: 'Tools', content })).toBe(false);
    expect(isManagedMcpDraft({ ...draft, content: { transport: 'http' } })).toBe(false);
    expect(isManagedMcpDraft({ ...draft, content: null })).toBe(false);
  });

  it('binds a validated view to the requested agent and part, with null only for creation', () => {
    const full = { ...view, part: { ...part, content } };
    expect(isManagedMcpView(full, target)).toBe(true);
    expect(isManagedMcpView({ ...view, target: agent, part: null }, agent)).toBe(true);
    expect(isManagedMcpView({ ...view, part: null }, target)).toBe(false);
    expect(isManagedMcpView({ ...full, target: agent }, agent)).toBe(false);
    expect(isManagedMcpView(full, { ...target, agentId: 'other' })).toBe(false);
    expect(isManagedMcpView({ ...full, part: { ...part, content, id: 'other' } }, target)).toBe(false);
    expect(isManagedMcpView({ ...full, part: { ...part, content: {} } }, target)).toBe(false);
  });

  it('requires a sealed read payload on an existing part header and none on creation', () => {
    const payload = { session, digest, bytes: 12, offset: 0, expiresInMs: 1000, state: 'sealed', mode: 'read' };
    const header = { ...view, part, payload };
    expect(isManagedMcpHeader(header, target)).toBe(true);
    expect(isManagedMcpHeader({ ...header, payload: null }, target)).toBe(false);
    expect(isManagedMcpHeader({ ...header, target: agent, part: null }, agent)).toBe(false);
    expect(isManagedMcpHeader({ ...header, payload: { ...payload, mode: 'write' } }, target)).toBe(false);
    expect(isManagedMcpHeader({ ...header, payload: { ...payload, state: 'receiving' } }, target)).toBe(false);
    expect(isManagedMcpHeader({ ...view, target: agent, part: null, payload: null }, agent)).toBe(true);
  });

  it('accepts staged writes and unstaged forks on the wire, never inline drafts', () => {
    expect(isManagedMcpChange(staged)).toBe(true);
    expect(isManagedMcpChange({ ...staged, target: agent, action: 'create' })).toBe(true);
    expect(isManagedMcpChange({ ...change, action: 'fork' })).toBe(true);
    expect(isManagedMcpChange({ ...staged, action: 'fork' })).toBe(false);
    expect(isManagedMcpChange({ ...change, stage: { session, digest: 'bad' } })).toBe(false);
    expect(isManagedMcpChange(change)).toBe(false);
    expect(isManagedMcpChange(local)).toBe(false);
  });

  it('binds local drafts to the action, target and read proof', () => {
    expect(isLocalManagedMcpChange(local)).toBe(true);
    expect(isLocalManagedMcpChange({ ...local, action: 'create', target: agent })).toBe(true);
    expect(isLocalManagedMcpChange({ ...local, action: 'create' })).toBe(false);
    expect(isLocalManagedMcpChange({ ...change, action: 'back_to_shared', readProof })).toBe(true);
    expect(isLocalManagedMcpChange({ ...local, action: 'fork' })).toBe(false);
    expect(isLocalManagedMcpChange({ ...change, readProof })).toBe(false);
    expect(isLocalManagedMcpChange({ ...change, draft })).toBe(false);
    expect(isLocalManagedMcpChange({ ...local, readProof: 'bad' })).toBe(false);
    expect(isLocalManagedMcpChange({ ...local, draft: {} })).toBe(false);
    expect(isLocalManagedMcpChange({ ...local, stage: staged.stage })).toBe(false);
  });
});

describe('MCP normalization and review', () => {
  it('trims only the display words and returns independent literal lists', () => {
    const fields = { ...content, command: ' run ', url: ' url ', args: [' x ', ''], envVars: [' A=B '] };
    const input = { ...draft, content: fields };
    const original = structuredClone(input);
    const cleaned = cleanedManagedMcpDraft(input);
    expect(cleaned).toStrictEqual({ ...original, name: 'Tools', description: 'Help' });
    expect(cleaned.content.args).not.toBe(fields.args);
    expect(cleaned.content.envVars).not.toBe(fields.envVars);
    expect(input).toStrictEqual(original);
  });

  it('omits absent fields and empty arrays but retains empty strings', () => {
    expect(cleanedManagedMcpDraft(draft).content).toStrictEqual(content);
    expect(cleanedManagedMcpDraft({
      ...draft, content: { ...content, command: '', url: '', args: [], envVars: [] },
    }).content).toStrictEqual({ ...content, command: '', url: '' });
  });

  it('ties remote admission to the stage digest and the requested action', () => {
    expect(isManagedMcpAdmission(review, staged)).toBe(true);
    expect(isManagedMcpAdmission(review, { ...change, stage: { session, digest: revision } })).toBe(false);
    expect(isManagedMcpAdmission({ ...review, summary: { ...summary, shared: false } }, staged)).toBe(false);
    expect(isManagedMcpAdmission({ ...review, admission: 'bad' }, staged)).toBe(false);
  });

  it('requires the summary to carry a server key and a recognized transport', () => {
    const { serverKey, ...withoutKey } = summary;
    expect(isManagedMcpAdmission({ ...review, summary: withoutKey }, staged)).toBe(false);
    const invalid = { ...withoutKey, serverKey, transport: 'ws' };
    expect(isManagedMcpAdmission({ ...review, summary: invalid }, staged)).toBe(false);
  });

  it('checks each normalized display field and literal server identity on local admission', () => {
    expect(isLocalManagedMcpAdmission(review, local)).toBe(true);
    for (const mismatch of [
      { name: draft.name }, { description: draft.description }, { serverKey: 'key' }, { transport: 'sse' },
      { action: 'create' }, { shared: false }, { payloadHash: 'bad' },
    ]) {
      expect(isLocalManagedMcpAdmission({ ...review, summary: { ...summary, ...mismatch } }, local)).toBe(false);
    }
  });

  it('admits a fork without a draft or stage, still checking its summary', () => {
    const fork = { ...change, action: 'fork' as const };
    const admission = { ...review, summary: { ...summaryFields, action: 'fork', shared: false } };
    expect(isManagedMcpAdmission(admission, fork)).toBe(true);
    expect(isLocalManagedMcpAdmission(admission, { ...fork, readProof })).toBe(true);
    expect(isLocalManagedMcpAdmission(review, { ...fork, readProof })).toBe(false);
  });

  it('scopes receipts to their operation, subject, error family and result state', () => {
    const refused = { operation, subject: target, state: 'settled', applied: false, error: 'managed_mcps_stale' };
    expect(isManagedMcpReceipt(refused, target, operation)).toBe(true);
    expect(isManagedMcpReceipt({ operation, subject: target, state: 'pending', applied: null }, target, operation)).toBe(true);
    expect(isManagedMcpReceipt({ ...refused, state: 'pending' }, target, operation)).toBe(false);
    expect(isManagedMcpReceipt({ ...refused, error: 'managed_parts_stale' }, target, operation)).toBe(false);
    expect(isManagedMcpReceipt(refused, target, session)).toBe(false);
    expect(isManagedMcpReceipt(refused, agent, operation)).toBe(false);
    const applied = { operation, subject: target, state: 'settled', applied: true };
    const result = { partId: target.partId, complete: true, catalog: 'committed', metadata: 'saved', selection: 'observed' };
    expect(isManagedMcpReceipt({ ...applied, result }, target, operation)).toBe(true);
    expect(isManagedMcpReceipt({ ...refused, result }, target, operation)).toBe(false);
    expect(isManagedMcpReceipt(applied, target, operation)).toBe(false);
    expect(isManagedMcpReceipt({ ...applied, result: { ...result, catalog: 'unknown' } }, target, operation)).toBe(false);
  });
});
