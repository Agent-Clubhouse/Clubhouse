import { describe, expect, it, vi } from 'vitest';
import { projectRestartStatus, readRestartStatus, type RestartStatusReader } from './restart-status';
const receipt = { agentId: 'a', fresh: false, outcome: 'failed', requestedAt: '2026-12-02T20:00:00Z', finishedAt: '2026-12-02T20:01:00Z' };
function fixture(running = true): RestartStatusReader {
  const runtime = {};
  return {
    observe: vi.fn(() => ({ running, runtime, sessionId: 'original' })),
    activation: vi.fn(async () => ({ agentId: 'a', desired: {}, configured: { managed: true }, materialized: { status: 'recorded', matchesDesired: false }, running: { status: running ? 'running' : 'stopped', matchesDesired: running ? false : null }, providerConfirmedLoaded: { skills: 'confirmed', mcpTools: 'confirmed' } })),
    status: vi.fn(async () => ({ managed: true, running, waiting: true, changes: ['Access changed', 'The model changed'] })),
    receipt: vi.fn(async () => receipt),
  };
}
describe('content-free restart inspection', () => {
  it.each([['before stop', true], ['after stop', false]] as const)('separates the latest failed receipt from runtime state %s', async (_stage, running) => {
    const value = await readRestartStatus('/fixture', 'a', fixture(running));
    expect(value).toMatchObject({ observation: 'current', running, saved: true, materialized: 'different', receipt: { outcome: 'failed', requestedAt: '2026-12-02T20:00:00.000Z' }, waiting: { access: true, model: true, context: null }, provider: { skills: 'not_confirmed', mcpTools: 'not_confirmed' } });
  });
  it('retains host state and the receipt when provider lookup/start evidence is unavailable', async () => {
    const deps = fixture(false); deps.activation = vi.fn().mockRejectedValue(new Error('/private/provider/start SECRET'));
    const value = await readRestartStatus('/fixture', 'a', deps);
    expect(value).toMatchObject({ observation: 'unavailable', running: false, saved: null, receipt: { outcome: 'failed' } });
    expect(JSON.stringify(value)).not.toMatch(/private|SECRET/);
  });
  it('retires an observation when the runtime or its chat session changes during the read', async () => {
    const deps = fixture(); const original = { running: true, runtime: {}, sessionId: 'original' };
    vi.mocked(deps.observe).mockReturnValueOnce(original).mockReturnValueOnce({ ...original, sessionId: 'replacement' });
    expect(await readRestartStatus('/fixture', 'a', deps)).toMatchObject({ observation: 'changed', running: null, runningMatchesDesired: null, provider: { skills: 'not_confirmed' } });
  });
  it('does not treat a failed receipt read as absence or authorize recovery', async () => {
    const deps = fixture(); deps.receipt = vi.fn().mockRejectedValue(new Error('receipt read/write failed'));
    expect(await readRestartStatus('/fixture', 'a', deps)).toMatchObject({ receiptAvailable: false, receipt: null });
  });
  it('preserves an unresolved requested receipt across app reopen', async () => {
    const deps = fixture(false); deps.receipt = vi.fn(async () => ({ ...receipt, outcome: 'requested', finishedAt: undefined }));
    expect(await readRestartStatus('/fixture', 'a', deps)).toMatchObject({ running: false, receiptAvailable: true, receipt: { outcome: 'requested' } });
  });
  it('keeps a completed restart separate from provider loading confirmation', async () => {
    const deps = fixture(); deps.receipt = vi.fn(async () => ({ ...receipt, outcome: 'completed' }));
    deps.activation = vi.fn(async () => ({ agentId: 'a', desired: {}, running: { status: 'running', matchesDesired: true }, materialized: { status: 'recorded', matchesDesired: true }, providerConfirmedLoaded: { skills: 'not_confirmed', mcpTools: 'not_confirmed', instructions: 'confirmed' } }));
    expect(await readRestartStatus('/fixture', 'a', deps)).toMatchObject({ receipt: { outcome: 'completed' }, materialized: 'matches', provider: { skills: 'not_confirmed', mcpTools: 'not_confirmed', instructions: 'not_confirmed' } });
  });
  it('reconstructs the allowlist without paths, names, parts, prompts, credentials, native IDs or provider errors', () => {
    const secret = 'REVIEW_PRIVATE_SENTINEL';
    const value = projectRestartStatus('a', { agentId: 'a', desired: { fingerprint: secret, parts: [secret] }, configured: { managed: true, content: secret }, running: { status: 'running', matchesDesired: true, sessionId: secret }, materialized: { status: 'recorded', matchesDesired: true, provider: secret }, providerConfirmedLoaded: { skills: 'confirmed', mcpTools: 'confirmed', instructions: secret, parts: [secret], nativeSessionId: secret }, diagnostics: [secret], error: secret }, { managed: true, waiting: true, changes: [secret], deliveryFailed: secret }, { ...receipt, actorId: secret, requestedParts: [secret], error: secret, path: secret }, true);
    expect(JSON.stringify(value)).not.toContain(secret);
    expect(value.provider).toEqual({ skills: 'confirmed', mcpTools: 'confirmed', instructions: 'not_confirmed' });
    expect(Object.keys(value.receipt!)).toEqual(['outcome', 'requestedAt', 'fresh', 'finishedAt']);
  });
  it('refuses malformed or cross-target receipt and activation evidence', () => {
    const value = projectRestartStatus('a', { agentId: 'other', desired: {}, running: { status: 'running', matchesDesired: true } }, {}, { ...receipt, agentId: 'other' }, true);
    expect(value).toMatchObject({ observation: 'unavailable', running: null, saved: null, receiptAvailable: false, receipt: null });
  });
});
