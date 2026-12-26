import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, SessionInfo } from '../../shared/types';
import type { SessionCapable, TranscriptReadStats } from '../orchestrators/types';
import type { StreamJsonEvent } from './jsonl-parser';
import { card } from './remote-details-presentation';
import { readHistoricalSessionCard } from './remote-session-history';
import { SUMMARY_TRANSCRIPT_MAX_BYTES } from './session-reader';

const { getProvider, cached } = vi.hoisted(() => ({ getProvider: vi.fn(), cached: vi.fn() }));
vi.mock('../orchestrators', async () => ({
  getProvider, isSessionCapable: (await import('../orchestrators/types')).isSessionCapable,
}));
vi.mock('../util/shell', () => ({ isShellEnvironmentCached: cached }));

const cwd = '/project/selected';
const id = 'saved-session';
const startedAt = '2026-03-05T09:00:00Z';
const entry = (orchestrator?: string, sessionId = id): SessionInfo => ({
  sessionId, startedAt, lastActiveAt: startedAt, orchestrator,
});
const readSessionTranscript = vi.fn<SessionCapable['readSessionTranscript']>();
const provider = {
  id: 'claude-code', displayName: 'Claude Code',
  getCapabilities: () => ({ sessionResume: true }), listSessions: vi.fn(), readSessionTranscript,
};

beforeEach(() => {
  getProvider.mockReturnValue(provider);
  cached.mockReturnValue(true);
  readSessionTranscript.mockResolvedValue(null);
});

async function read(overrides: Partial<DurableAgentConfig> = {}) {
  const section = card('session', 'Session');
  await readHistoricalSessionCard(section, {
    id: 'agent', name: 'Scout', color: 'blue', createdAt: startedAt,
    orchestrator: 'codex-cli', lastSessionId: id, sessionHistory: [entry('claude-code')], ...overrides,
  }, cwd);
  return section;
}

async function transcript(raw: StreamJsonEvent[] | null, stats: TranscriptReadStats = {}) {
  readSessionTranscript.mockImplementationOnce(async (_id, _cwd, options) => {
    Object.assign(options.stats, stats);
    return raw;
  });
  return read();
}

describe('historical session identity', () => {
  it.each([undefined, ''])('keeps the recorded sleep details when the session id is %j', async lastSessionId => {
    const at = '2026-03-05T11:00:00Z';
    const section = await read({ lastSessionId, lastSleep: { at, reason: 'idle', idleMinutes: 120 } });
    expect(section.rows).toEqual([{ label: 'Ended', value: at }, { label: 'Why', value: 'slept after 2 h idle' }]);
    expect(section.notes).toEqual(['No earlier session recorded.']);
    expect(getProvider).not.toHaveBeenCalled();
  });

  it.each([
    ['overlong', 'x'.repeat(1025)], ['slash', 'a/b'], ['backslash', 'a\\b'],
    ['C0 control', 'a\u001fb'], ['leading dot', '.hidden'],
  ])('rejects unsafe session ids before provider lookup (%s)', async (_, lastSessionId) => {
    const section = await read({ lastSessionId, sessionHistory: [entry('claude-code', lastSessionId)] });
    expect(section.rows).toEqual([{ label: 'Last CLI', value: 'Historical session identity unavailable' }]);
    expect(section.notes).toEqual([expect.stringContaining('cannot be read safely')]);
    expect(getProvider).not.toHaveBeenCalled();
    expect(readSessionTranscript).not.toHaveBeenCalled();
  });

  it.each<[string, SessionInfo[] | undefined]>([
    ['absent', undefined], ['empty', []], ['a prefix match only', [entry('claude-code', id + '-other')]],
    ['unattributed', [entry()]], ['conflicting', [entry('claude-code'), entry('codex-cli')]],
  ])('does not infer the last CLI when history is %s', async (_, sessionHistory) => {
    const section = await read({ sessionHistory });
    expect(section.rows).toEqual([{ label: 'Last CLI', value: 'Not recorded unambiguously for this session' }]);
    expect(section.notes).toEqual([expect.stringContaining('next-start provider is not used')]);
    expect(getProvider).not.toHaveBeenCalled();
  });

  it('reads only the recorded provider once for repeated matching entries, at the id length limit', async () => {
    const sessionId = 's.'.padEnd(1024, 's');
    const match = entry('claude-code', sessionId);
    const section = await read({ lastSessionId: sessionId, sessionHistory: [entry('codex-cli'), match, match] });
    expect(getProvider).toHaveBeenCalledExactlyOnceWith('claude-code');
    expect(section.rows).toEqual([{ label: 'Last CLI', value: 'Claude Code' }]);
    expect(readSessionTranscript).toHaveBeenCalledExactlyOnceWith(sessionId, cwd, {
      maxBytes: SUMMARY_TRANSCRIPT_MAX_BYTES, stats: {}, passiveLookup: true,
    });
    expect(provider.listSessions).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', undefined],
    ['not session-capable', { ...provider, displayName: '', getCapabilities: () => ({ sessionResume: false }) }],
  ] as const)('shows the saved id when the provider is %s and has no display name', async (_, unavailable) => {
    getProvider.mockReturnValue(unavailable);
    const section = await read();
    expect(section.rows).toEqual([{ label: 'Last CLI', value: 'claude-code' }]);
    expect(section.notes).toEqual([expect.stringContaining('does not support reading')]);
    expect(readSessionTranscript).not.toHaveBeenCalled();
  });

  it.each(['antigravity-cli', 'unlisted-cli'])('requires explicit passive lookup support for %s', async providerId => {
    getProvider.mockReturnValue({ ...provider, id: providerId, displayName: providerId });
    const section = await read({ sessionHistory: [entry(providerId)] });
    expect(section.notes).toEqual([expect.stringContaining('Passive historical lookup has not been established')]);
    expect(cached).not.toHaveBeenCalled();
    expect(readSessionTranscript).not.toHaveBeenCalled();
  });

  it('stops at a cold launch environment without reading a transcript', async () => {
    cached.mockReturnValue(false);
    const section = await read();
    expect(section.notes).toEqual([expect.stringContaining('launch environment is not cached')]);
    expect(readSessionTranscript).not.toHaveBeenCalled();
  });
});

describe('passive transcript evidence', () => {
  const incomplete = 'The provider did not report whether this historical transcript read was complete.';
  const missing = 'The recorded provider did not return a readable historical transcript. Usage is unknown.';

  it('reports lookup limits separately and gives truncation priority over equal byte counts', async () => {
    const section = await transcript([], { lookupIncomplete: true, truncated: true, fileBytes: 10, bytesRead: 10 });
    expect(section.notes).toEqual([
      expect.stringContaining('lookup reached its bounded limit'),
      expect.stringContaining('transcript was truncated'), missing,
    ]);
    expect(section.rows.map(r => r.label)).toEqual(['Last CLI']);
  });

  it('can establish a complete zero-byte read even if there is no transcript', async () => {
    const section = await transcript(null, { fileBytes: 0, bytesRead: 0 });
    expect(section.notes).toEqual(['The provider read the complete file for this summary.', missing]);
  });

  it.each<[unknown, unknown]>([
    [undefined, undefined], [20, 10], [10, 20], [-1, -1], [NaN, NaN], [Infinity, Infinity], ['5', '5'],
  ])('keeps completeness unknown for fileBytes=%o, bytesRead=%o', async (fileBytes, bytesRead) => {
    const section = await transcript(null, { fileBytes, bytesRead } as TranscriptReadStats);
    expect(section.notes).toEqual([incomplete, missing]);
  });

  it('uses the latest parsed time but totals from the last result in transcript order', async () => {
    const section = await transcript([
      { type: 'result', timestamp: startedAt, duration_ms: 1, cost_usd: 99 },
      { type: 'user', timestamp: '2026-03-05T12:34:56.789Z' },
      { type: 'result', timestamp: '2026-03-05T10:00:00Z', duration_ms: 3_900_000, total_cost_usd: 1.236 },
      { type: 'system' },
      { type: 'unrecognized', timestamp: '2026-03-05T14:00:00Z' },
    ], { fileBytes: 180, bytesRead: 180 });
    expect(section.rows).toEqual([
      { label: 'Last CLI', value: 'Claude Code' },
      { label: 'Last activity', value: '2026-03-05T12:34:56.789Z' },
      { label: 'Duration', value: '1h 5m' },
      { label: 'Cost', value: '$1.24' },
    ]);
    expect(section.notes).toEqual([
      'The provider read the complete file for this summary.',
      expect.stringContaining('not a verified sleep or end time'),
      expect.stringContaining('last parsed provider result'),
    ]);
  });

  it.each<[string | number, string]>([
    [1, '1970-01-01T00:00:00.001Z'],
    [8.64e15, '+275760-09-13T00:00:00.000Z'],
    ['2026-03-05T12:00:00Z', '2026-03-05T12:00:00.000Z'],
    ['2026-03-05T12:00:00+02:30', '2026-03-05T09:30:00.000Z'],
    ['2026-03-05T12:00:00.1-04:00', '2026-03-05T16:00:00.100Z'],
  ])('formats explicit activity %s in UTC', async (timestamp, value) => {
    const section = await transcript([{ type: 'user', timestamp }]);
    expect(section.rows).toContainEqual({ label: 'Last activity', value });
  });

  it('never fabricates activity from missing, non-ISO, impossible or out-of-range timestamps', async () => {
    const timestamps = [
      0, -1, NaN, Infinity, 8.64e15 + 1, '2026-03-05', '2026-13-05T09:00:00Z',
      '2026-03-05T09:00:00', '2026-03-05 09:00:00Z', '2026-03-05T09:00:00+0230',
    ];
    const section = await transcript([{ type: 'user' }, ...timestamps.map(timestamp => ({ type: 'user', timestamp }))]);
    expect(section.rows).toEqual([
      { label: 'Last CLI', value: 'Claude Code' },
      { label: 'Duration', value: 'Not reported' }, { label: 'Cost', value: 'Not reported' },
    ]);
    expect(section.notes).toEqual([incomplete, expect.stringContaining('missing fields are not zero')]);
  });

  it.each<[StreamJsonEvent, string, string]>([
    [{ type: 'result', duration_ms: 0, cost_usd: 0 }, '0s', '$0.00'],
    [{ type: 'result', duration_ms: -1, cost_usd: NaN }, 'Not reported', 'Not reported'],
    [{ type: 'result', duration_ms: NaN, cost_usd: -1 }, 'Not reported', 'Not reported'],
    [{ type: 'result', cost_usd: 3 }, 'Not reported', '$3.00'],
    [{ type: 'result', duration_ms: 90_000 }, '2m', 'Not reported'],
  ])('reports duration and cost independently for duration_ms=$duration_ms and cost_usd=$cost_usd', async (result, duration, cost) => {
    const section = await transcript([{ type: 'result', duration_ms: 10_000, cost_usd: 20 }, result]);
    expect(section.rows.slice(1)).toEqual([{ label: 'Duration', value: duration }, { label: 'Cost', value: cost }]);
  });
});
