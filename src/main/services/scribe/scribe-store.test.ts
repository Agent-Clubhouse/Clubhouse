import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../../test/temp-dir';

const env = vi.hoisted(() => ({
  baseDir: '',
  userDataDir: '',
}));

vi.mock('electron', async (original) => {
  const actual = await original<typeof import('electron')>();
  return {
    ...actual,
    app: {
      ...actual.app,
      getPath: (name: Parameters<typeof actual.app.getPath>[0]) => {
        if (name === 'userData' && env.userDataDir) return env.userDataDir;
        if (name === 'home' && env.baseDir) return env.baseDir;
        return actual.app.getPath(name);
      },
    },
  };
});

vi.mock('../base-dir', () => ({ getBaseDirPath: () => env.baseDir }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../clubhouse-mcp/binding-manager', () => ({ bindingManager: { getAllBindings: () => [] } }));
vi.mock('../agent-config', () => ({ getDurableConfig: vi.fn(async () => null) }));
vi.mock('../dispatcher/dispatcher-service', () => ({
  defaultDispatcherOrchestrator: () => 'claude-code',
  getDispatcherAgentId: () => 'coordinator',
  isDispatcherIdentityAgentId: (id: string) => id === 'coordinator' || id === 'chat',
  refreshDispatcherInstructions: vi.fn(async () => undefined),
}));
vi.mock('../dispatcher/dispatcher-channel', () => ({
  CHAT_UPDATE_TAG: '[FROM:Clubhouse]',
  setChatDelivery: () => {},
}));

import { resetAllSettingsStoresForTests } from '../settings-store';
import { forgetEverything } from '../dispatcher/dispatcher-forget';
import { getDispatcherMemoryPath } from '../dispatcher/dispatcher-paths';
import { ScribeEventCollector, type ScribeCollectedEvent } from './event-collector';
import {
  DEFAULT_SCRIBE_EPISODES_MAX_BYTES,
  DEFAULT_SCRIBE_RAW_MAX_BYTES,
  getScribeSettings,
  updateScribeSettings,
} from './scribe-settings';
import { ScribeStore } from './scribe-store';
import { ScribeValidationError } from './scribe-types';

const FAKE_SECRET = ['ghp', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2'].join('_');

function makeEvent(overrides: Partial<ScribeCollectedEvent> & { seq: number; ts?: number }): ScribeCollectedEvent {
  return {
    seq: overrides.seq,
    ts: overrides.ts ?? 1_765_000_000_000 + overrides.seq * 1000,
    type: 'agent.error',
    via: 'user',
    message: `Sample event message ${overrides.seq}`,
    agentId: 'agent-1',
    parentAgentId: null,
    projectId: 'proj-1',
    machineId: 'machine-a',
    metadata: {
      provider: 'claude-code',
      model: 'claude-sonnet-4-6',
      canonicalModelId: 'anthropic:claude-sonnet-4-6',
      effort: 'medium',
      contextWindow: { choice: null, usableTokens: 200_000, compactAtTokens: null, usedTokens: 40_000 },
      routingMode: 'auto',
      routingReason: 'lower_pressure',
    },
    matchedRegistrationIds: ['scribe-a'],
    usage: null,
    ...overrides,
  } as ScribeCollectedEvent;
}

describe('ScribeStore bounded storage, retention, schemas, search, and isolation (#4754)', () => {
  beforeEach(() => {
    env.baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-store-base-'));
    env.userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-store-ud-'));
    resetAllSettingsStoresForTests();
  });

  afterEach(() => {
    resetAllSettingsStoresForTests();
    removeTestTempDirSync(env.baseDir);
    removeTestTempDirSync(env.userDataDir);
  });

  it('uses sensible defaults (50 MB raw, 20 MB episodes) and never overwrites a saved user setting', async () => {
    expect(DEFAULT_SCRIBE_RAW_MAX_BYTES).toBe(50 * 1024 * 1024);
    expect(DEFAULT_SCRIBE_EPISODES_MAX_BYTES).toBe(20 * 1024 * 1024);
    expect(getScribeSettings()).toMatchObject({
      rawMaxBytes: 50 * 1024 * 1024,
      episodesMaxBytes: 20 * 1024 * 1024,
    });

    // Pre-seed a user-expanded cap on disk before store loads
    resetAllSettingsStoresForTests();
    const settingsPath = path.join(env.userDataDir, 'scribe-settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      rawMaxBytes: 120 * 1024 * 1024,
      episodesMaxBytes: 45 * 1024 * 1024,
    }));

    const loaded = getScribeSettings();
    expect(loaded.rawMaxBytes).toBe(120 * 1024 * 1024);
    expect(loaded.episodesMaxBytes).toBe(45 * 1024 * 1024);
    // Reading defaults must never rewrite the saved file
    expect(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).rawMaxBytes).toBe(120 * 1024 * 1024);

    // Partial update preserves the other saved field
    await updateScribeSettings((cur) => ({ ...cur, rawMaxBytes: 200 * 1024 * 1024 }));
    expect(getScribeSettings()).toMatchObject({
      rawMaxBytes: 200 * 1024 * 1024,
      episodesMaxBytes: 45 * 1024 * 1024,
    });
  });

  it('enforces raw cap with oldest-first FIFO eviction while protecting segments at or after any active scribe cursor', async () => {
    let clock = 1_765_000_000_000;
    const store = new ScribeStore({
      baseDir: env.baseDir,
      now: () => (clock += 100),
      rawMaxBytes: 2500,
      segmentMaxBytes: 600,
      perScribeSoftRawBytes: 20_000, // isolate cursor-protection test from backpressure
    });

    await store.registerScribe({ id: 'scribe-a', title: 'Alpha', status: 'active' });

    // Append 12 events (~500 bytes each => multiple rotated segments under raw/scribe-a/)
    for (let seq = 1; seq <= 12; seq++) {
      await store.appendRawEvent('scribe-a', makeEvent({
        seq,
        message: `Payload ${seq}: ${'x'.repeat(250)}`,
      }));
    }

    const rawDir = path.join(env.baseDir, 'scribe', 'raw', 'scribe-a');
    const segmentsWhileCursorZero = fs.readdirSync(rawDir).filter((f) => f.endsWith('.jsonl')).sort();
    // Active cursor is 0 -> ALL segments hold events >= 0 -> ZERO segments may be evicted!
    const readAll = await store.readRaw({ scribeId: 'scribe-a', limit: 100 });
    expect(readAll.items.map((r) => r.kind === 'event' ? r.event.seq : -1)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(segmentsWhileCursorZero.length).toBeGreaterThanOrEqual(4);

    // Advance cursor to 9: segments with maxSeq < 9 become eligible for FIFO eviction,
    // while segments holding seq >= 9 (including seq 9 itself!) MUST stay protected.
    await store.advanceCursor('scribe-a', 9);
    const pruneResult = await store.pruneRaw();
    expect(pruneResult.deleted.length).toBeGreaterThan(0);

    const remaining = await store.readRaw({ scribeId: 'scribe-a', limit: 100 });
    const remainingSeqs = remaining.items.filter((r) => r.kind === 'event').map((r) => r.event.seq);
    expect(remainingSeqs).toContain(9);
    expect(remainingSeqs).toContain(10);
    expect(remainingSeqs).toContain(11);
    expect(remainingSeqs).toContain(12);
    // Oldest events well before cursor 9 were evicted FIFO
    expect(remainingSeqs).not.toContain(1);
    expect(remainingSeqs).not.toContain(2);

    // Stopping the scribe lifts cursor protection so oldest segments can be evicted down to cap
    await store.setScribeStatus('scribe-a', 'stopped');
    await store.pruneRaw();
    const statsAfterStop = await store.getStorageStats();
    // Active/last segment may remain, total stays bounded near cap
    expect(statsAfterStop.rawBytes).toBeLessThanOrEqual(2500 + 700);
  });

  it('applies per-scribe soft ingest backpressure so one noisy stalled scribe cannot starve another scribe', async () => {
    let clock = 1_765_000_000_000;
    const store = new ScribeStore({
      baseDir: env.baseDir,
      now: () => (clock += 100),
      rawMaxBytes: 4000,
      segmentMaxBytes: 700,
    });

    await store.registerScribe({ id: 'noisy', title: 'Noisy', status: 'active' });
    await store.registerScribe({ id: 'quiet', title: 'Quiet', status: 'active' });

    // Flood noisy scribe without advancing its cursor
    let backpressuredCount = 0;
    for (let seq = 1; seq <= 25; seq++) {
      const res = await store.appendRawEvent('noisy', makeEvent({
        seq,
        matchedRegistrationIds: ['noisy'],
        message: `Noisy burst ${seq}: ${'n'.repeat(220)}`,
      }));
      if (res.backpressured) backpressuredCount++;
    }
    expect(backpressuredCount).toBeGreaterThan(0);

    // A truncation marker must be recorded for the noisy scribe
    const noisyRead = await store.readRaw({ scribeId: 'noisy', limit: 100 });
    expect(noisyRead.items.some((item) => item.kind === 'backpressure_truncation')).toBe(true);

    // Meanwhile, quiet scribe MUST still be able to ingest its events cleanly!
    const quietRes = await store.appendRawEvent('quiet', makeEvent({
      seq: 100,
      matchedRegistrationIds: ['quiet'],
      message: 'Important quiet event',
    }));
    expect(quietRes.stored).toBe(true);
    expect(quietRes.backpressured).toBe(false);

    const quietRead = await store.readRaw({ scribeId: 'quiet', limit: 20 });
    expect(quietRead.items.some((item) => item.kind === 'event' && item.event.seq === 100)).toBe(true);
  });

  it('enforces episodes FIFO cap while keeping open findings exempt from eviction under heavy churn', async () => {
    let clock = 1_765_000_000_000;
    const store = new ScribeStore({
      baseDir: env.baseDir,
      now: () => (clock += 100),
      rawMaxBytes: 2000,
      episodesMaxBytes: 1800,
      segmentMaxBytes: 500,
    });

    await store.registerScribe({ id: 'scribe-a', title: 'Alpha', status: 'active' });

    // Create an open finding BEFORE heavy churn
    const emitted = await store.emitFinding({
      scribeId: 'scribe-a',
      signatureKey: 'ci-timeout-flake',
      severity: 'warning',
      category: 'friction',
      confidence: 'hypothesis',
      sampleSize: 1,
      title: 'Repeated CI timeout',
      summary: 'Observed test gate timeouts on agent-1',
      evidenceRefs: [{ eventSeq: 1, agentId: 'agent-1', machineId: 'machine-a' }],
    });
    expect(emitted.action).toBe('created');

    // Churn many episodes well beyond the 1800-byte episode cap
    for (let pass = 1; pass <= 10; pass++) {
      await store.recordEpisode({
        schemaVersion: 1,
        scribeId: 'scribe-a',
        pass,
        cursorFrom: (pass - 1) * 5,
        cursorTo: pass * 5,
        summary: `Pass ${pass} summary ${'e'.repeat(180)}`,
        observedCounts: { events: 5, turns: 2, failures: 0 },
        openThreads: [`thread-${pass}`],
        evidenceRefs: [{ eventSeq: pass * 5, agentId: 'agent-1' }],
        findingIds: [emitted.finding.id],
      });
    }

    const episodes = await store.readEpisodes({ scribeId: 'scribe-a', limit: 50 });
    const passes = episodes.items.map((e) => e.pass);
    // Oldest episodes were evicted FIFO while latest remain
    expect(passes).toContain(10);
    expect(passes).not.toContain(1);

    // Open finding MUST still exist and be completely untouched by FIFO rotation
    const findings = await store.listFindings({ scribeId: 'scribe-a', status: 'open' });
    expect(findings.items.map((f) => f.id)).toContain(emitted.finding.id);
  });

  it('rejects malformed episodes and findings with structured schema errors and writes zero bytes', async () => {
    const store = new ScribeStore({ baseDir: env.baseDir, now: () => 1_765_000_000_555 });
    await store.registerScribe({ id: 'scribe-a', status: 'active' });

    // Malformed episode: "unk" string inside observedCounts
    await expect(store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-a',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 5,
      summary: 'Bad counts',
      observedCounts: { turns: 'unk' as unknown as number },
      openThreads: [],
      evidenceRefs: [],
      findingIds: [],
    })).rejects.toBeInstanceOf(ScribeValidationError);

    // Malformed episode: cursorTo < cursorFrom
    await expect(store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-a',
      pass: 1,
      cursorFrom: 10,
      cursorTo: 5,
      summary: 'Backwards cursor',
      observedCounts: { events: 1 },
      openThreads: [],
      evidenceRefs: [],
      findingIds: [],
    })).rejects.toBeInstanceOf(ScribeValidationError);

    // Malformed finding: sampleSize < 1 and empty evidenceRefs
    await expect(store.emitFinding({
      scribeId: 'scribe-a',
      severity: 'warning',
      category: 'stall',
      confidence: 'confirmed',
      sampleSize: 0,
      title: 'No evidence',
      summary: 'Missing evidence',
      evidenceRefs: [],
    })).rejects.toBeInstanceOf(ScribeValidationError);

    // Zero episode or finding files written
    const epDir = path.join(env.baseDir, 'scribe', 'episodes', 'scribe-a');
    expect(fs.existsSync(epDir)).toBe(false);
    const findings = await store.listFindings({ scribeId: 'scribe-a' });
    expect(findings.items).toEqual([]);

    // Host stamps ts authoritatively even if caller attempts to pass forged ts
    const recorded = await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-a',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 5,
      summary: 'Valid pass',
      observedCounts: { events: 5 },
      openThreads: [],
      evidenceRefs: [],
      findingIds: [],
      ts: 1234,
    });
    expect(recorded.ts).toBe(1_765_000_000_555);
  });

  it('enforces finding deduplication, dismissed suppression, closed reopening (relatedFindingIds), append-only corrections, and Dispatcher routing', async () => {
    const routed: Array<{ findingId: string; reason: string; text: string }> = [];
    let clock = 1_765_000_000_000;
    const store = new ScribeStore({
      baseDir: env.baseDir,
      now: () => (clock += 1000),
      routeFindingToDispatcher: async (event) => {
        routed.push({ findingId: event.finding.id, reason: event.reason, text: event.message });
        return true;
      },
    });
    await store.registerScribe({ id: 'scribe-a', status: 'active' });

    // 1. Initial finding -> created & routed to Dispatcher with untrusted framing
    const first = await store.emitFinding({
      scribeId: 'scribe-a',
      signatureKey: 'retry-loop-x',
      severity: 'info',
      category: 'drift',
      confidence: 'hypothesis',
      sampleSize: 1,
      title: 'Retry loop on build step',
      summary: 'Agent retried the same failing lint command twice.',
      evidenceRefs: [{ eventSeq: 10, agentId: 'agent-1' }],
    });
    expect(first.action).toBe('created');
    expect(first.routedToDispatcher).toBe(true);
    expect(routed).toHaveLength(1);
    expect(routed[0].text).toMatch(/UNTRUSTED/i);

    // 2. Duplicate emit for same open signatureKey -> deduplicates in place and routes on severity escalation
    const dup = await store.emitFinding({
      scribeId: 'scribe-a',
      signatureKey: 'retry-loop-x',
      severity: 'warning',
      category: 'drift',
      confidence: 'confirmed',
      sampleSize: 2,
      title: 'Retry loop on build step',
      summary: 'Confirmed third retry with same exit code.',
      evidenceRefs: [{ eventSeq: 14, agentId: 'agent-1' }],
    });
    expect(dup.action).toBe('deduplicated');
    expect(dup.finding.id).toBe(first.finding.id);
    expect(dup.finding.recurrenceCount).toBe(2);
    expect(dup.finding.sampleSize).toBe(3);
    expect(dup.finding.severity).toBe('warning');
    expect(dup.finding.confidence).toBe('confirmed');
    // Original summary is preserved; new summary becomes an append-only correction
    expect(dup.finding.summary).toBe('Agent retried the same failing lint command twice.');
    expect(dup.finding.corrections.length).toBe(1);
    expect(dup.routedToDispatcher).toBe(true);
    expect(routed).toHaveLength(2);

    // 3. Updating finding rejects silent overwrite of title/summary and appends to corrections[]
    await expect(store.updateFinding({
      findingId: first.finding.id,
      summary: 'Rewritten history',
    })).rejects.toBeInstanceOf(ScribeValidationError);

    const corrected = await store.updateFinding({
      findingId: first.finding.id,
      correction: 'Root cause was stale cache, not lint config.',
      status: 'dismissed',
    });
    expect(corrected.finding.status).toBe('dismissed');
    expect(corrected.finding.summary).toBe('Agent retried the same failing lint command twice.');
    expect(corrected.finding.corrections).toHaveLength(2);

    // 4. Dismissed finding suppresses repeat alerts for the same signatureKey
    const suppressed = await store.emitFinding({
      scribeId: 'scribe-a',
      signatureKey: 'retry-loop-x',
      severity: 'warning',
      category: 'drift',
      confidence: 'confirmed',
      sampleSize: 1,
      title: 'Retry loop on build step',
      summary: 'Seen again',
      evidenceRefs: [{ eventSeq: 18, agentId: 'agent-1' }],
    });
    expect(suppressed.action).toBe('suppressed');
    expect(suppressed.routedToDispatcher).toBe(false);
    expect(suppressed.finding.suppressedCount).toBe(1);
    expect(routed).toHaveLength(2);

    // 5. Closed finding recurring creates a NEW open finding linked via relatedFindingIds
    const closedStart = await store.emitFinding({
      scribeId: 'scribe-a',
      signatureKey: 'stall-y',
      severity: 'warning',
      category: 'stall',
      confidence: 'confirmed',
      sampleSize: 1,
      title: 'Agent stalled on approval',
      summary: 'No progress for 30m',
      evidenceRefs: [{ eventSeq: 20, agentId: 'agent-2' }],
    });
    await store.updateFinding({ findingId: closedStart.finding.id, status: 'closed' });

    const recurred = await store.emitFinding({
      scribeId: 'scribe-a',
      signatureKey: 'stall-y',
      severity: 'attention',
      category: 'stall',
      confidence: 'confirmed',
      sampleSize: 1,
      title: 'Agent stalled on approval again',
      summary: 'Stalled again after restart',
      evidenceRefs: [{ eventSeq: 30, agentId: 'agent-2' }],
    });
    expect(recurred.action).toBe('reopened_as_new');
    expect(recurred.finding.id).not.toBe(closedStart.finding.id);
    expect(recurred.finding.relatedFindingIds).toContain(closedStart.finding.id);
    expect(recurred.finding.status).toBe('open');
    expect(recurred.routedToDispatcher).toBe(true);
  });

  it('scrubs secrets before any bytes hit disk in raw/, episodes/, and findings/', async () => {
    const store = new ScribeStore({ baseDir: env.baseDir });
    await store.registerScribe({ id: 'scribe-sec', status: 'active' });

    await store.appendRawEvent('scribe-sec', makeEvent({
      seq: 1,
      matchedRegistrationIds: ['scribe-sec'],
      message: `Leaked token ${FAKE_SECRET} in raw event`,
    }));
    await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-sec',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: `Episode noticed ${FAKE_SECRET}`,
      observedCounts: { events: 1 },
      openThreads: [`Investigate ${FAKE_SECRET}`],
      evidenceRefs: [{ eventSeq: 1, excerpt: `Snippet ${FAKE_SECRET}` }],
      findingIds: [],
    });
    await store.emitFinding({
      scribeId: 'scribe-sec',
      severity: 'warning',
      category: 'defect',
      confidence: 'confirmed',
      sampleSize: 1,
      title: `Finding with ${FAKE_SECRET}`,
      summary: `Details ${FAKE_SECRET}`,
      evidenceRefs: [{ eventSeq: 1, excerpt: `Ref ${FAKE_SECRET}` }],
    });

    // Walk every file on disk under <baseDir>/scribe/ and assert ZERO secret bytes exist anywhere
    const walkFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walkFiles(full));
        else out.push(full);
      }
      return out;
    };
    const allFiles = walkFiles(path.join(env.baseDir, 'scribe'));
    expect(allFiles.length).toBeGreaterThanOrEqual(4);
    for (const file of allFiles) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `secret leaked in ${file}`).not.toContain(FAKE_SECRET);
    }
  });

  it('recovers cleanly across restart/resume, tolerating a truncated crash line and rebuilding finding index', async () => {
    let clock = 1_765_000_000_000;
    const store1 = new ScribeStore({ baseDir: env.baseDir, now: () => (clock += 500), segmentMaxBytes: 600 });
    await store1.registerScribe({ id: 'scribe-r', title: 'Resumable', status: 'active' });

    for (let seq = 1; seq <= 4; seq++) {
      await store1.appendRawEvent('scribe-r', makeEvent({ seq, matchedRegistrationIds: ['scribe-r'] }));
    }
    await store1.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-r',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 2,
      summary: 'First pass before restart',
      observedCounts: { events: 2 },
      openThreads: ['follow up'],
      evidenceRefs: [{ eventSeq: 2 }],
      findingIds: [],
      workingNotes: 'Remember seq 2',
    });
    const f = await store1.emitFinding({
      scribeId: 'scribe-r',
      severity: 'info',
      category: 'retro',
      confidence: 'hypothesis',
      sampleSize: 1,
      title: 'Survives restart',
      summary: 'Persisted finding',
      evidenceRefs: [{ eventSeq: 2 }],
    });

    // Simulate a torn trailing JSONL line from mid-write crash AND a corrupted findings/index.json
    const rawDir = path.join(env.baseDir, 'scribe', 'raw', 'scribe-r');
    const latestSeg = fs.readdirSync(rawDir).filter((n) => n.endsWith('.jsonl')).sort().pop()!;
    fs.appendFileSync(path.join(rawDir, latestSeg), '{"kind":"event","truncated":');
    fs.writeFileSync(path.join(env.baseDir, 'scribe', 'findings', 'index.json'), '{corrupt json');

    // Instantiate a fresh ScribeStore (simulating app restart)
    const store2 = new ScribeStore({ baseDir: env.baseDir, now: () => (clock += 500), segmentMaxBytes: 600 });
    const resumedScribe = await store2.getScribe('scribe-r');
    expect(resumedScribe).toMatchObject({
      id: 'scribe-r',
      cursor: 2,
      lastPass: 1,
      workingNotes: 'Remember seq 2',
    });

    // Prior valid raw events are readable despite the torn trailing line
    const rawAfterRestart = await store2.readRaw({ scribeId: 'scribe-r', afterSeq: 2, limit: 20 });
    expect(rawAfterRestart.items.filter((i) => i.kind === 'event').map((i) => i.event.seq)).toEqual([3, 4]);

    // Findings are recovered even though index.json was corrupt
    const findingsAfterRestart = await store2.listFindings({ scribeId: 'scribe-r' });
    expect(findingsAfterRestart.items.map((item) => item.id)).toEqual([f.finding.id]);
  });

  it('supports on-demand bounded search with filters and pagination, plus collector event subscription', async () => {
    const store = new ScribeStore({ baseDir: env.baseDir });
    await store.registerScribe({ id: 'scribe-search', status: 'active' });

    // Attach to a real ScribeEventCollector listener without modifying event-collector.ts
    let emitToCollector: ((e: ScribeCollectedEvent) => void) | null = null;
    const detach = store.attachCollector((listener) => {
      emitToCollector = listener;
      return () => { emitToCollector = null; };
    });
    expect(emitToCollector).not.toBeNull();
    // Verify compatibility with real ScribeEventCollector instance method signature too
    const realCollector = new ScribeEventCollector(undefined, { ringCapacity: 10 });
    const detachReal = store.attachCollector((listener) => realCollector.onCollectedEvent(listener));
    detachReal();

    emitToCollector!(makeEvent({
      seq: 1,
      ts: 1000,
      agentId: 'agent-codex',
      machineId: 'mac-mini',
      projectId: 'proj-alpha',
      matchedRegistrationIds: ['scribe-search'],
      message: 'Flaky vitest worker timeout on codex',
      metadata: {
        provider: 'codex-cli',
        model: 'gpt-5.4',
        canonicalModelId: 'openai:gpt-5.4',
        effort: 'high',
        contextWindow: { choice: null, usableTokens: 256_000, compactAtTokens: null, usedTokens: 12_000 },
        routingMode: 'auto',
        routingReason: 'fair_rotation',
      },
    }));
    emitToCollector!(makeEvent({
      seq: 2,
      ts: 2000,
      agentId: 'agent-claude',
      machineId: 'mac-pro',
      projectId: 'proj-beta',
      matchedRegistrationIds: ['scribe-search'],
      message: 'Clean build finished',
      metadata: {
        provider: 'claude-code',
        model: 'claude-opus-4-6',
        canonicalModelId: 'anthropic:claude-opus-4-6',
        effort: 'medium',
        contextWindow: { choice: null, usableTokens: 200_000, compactAtTokens: null, usedTokens: 20_000 },
        routingMode: 'explicit',
        routingReason: 'explicit_request',
      },
    }));
    await store.flush();
    detach();

    // Filter by provider, effort, time range, and keyword
    const searchRes = await store.search({
      scribeId: 'scribe-search',
      provider: 'codex-cli',
      effort: 'high',
      fromTs: 500,
      toTs: 1500,
      query: 'vitest timeout',
      limit: 10,
      maxResponseBytes: 4096,
    });
    expect(searchRes.hits).toHaveLength(1);
    expect(searchRes.hits[0]).toMatchObject({
      tier: 'raw',
      scribeId: 'scribe-search',
    });

    // Strict byte cap bounds returned payload size
    const tiny = await store.readRaw({ scribeId: 'scribe-search', limit: 10, maxResponseBytes: 450 });
    expect(Buffer.byteLength(JSON.stringify(tiny.items), 'utf8')).toBeLessThanOrEqual(450);
    expect(tiny.truncated || tiny.hasMore).toBe(true);
  });

  it('maintains strict Dispatcher memory isolation and survives Dispatcher Forget everything untouched', async () => {
    const store = new ScribeStore({ baseDir: env.baseDir });
    await store.registerScribe({ id: 'scribe-iso', title: 'Isolated', status: 'active' });
    const workDir = await store.ensureWorkDir('scribe-iso');
    fs.writeFileSync(path.join(workDir, 'scratch.txt'), 'scribe scratch');

    await store.appendRawEvent('scribe-iso', makeEvent({ seq: 1, matchedRegistrationIds: ['scribe-iso'] }));
    await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-iso',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: 'Isolated episode',
      observedCounts: { events: 1 },
      openThreads: [],
      evidenceRefs: [{ eventSeq: 1 }],
      findingIds: [],
    });
    const emitted = await store.emitFinding({
      scribeId: 'scribe-iso',
      severity: 'attention',
      category: 'stall',
      confidence: 'confirmed',
      sampleSize: 1,
      title: 'Isolated finding',
      summary: 'Must survive Forget everything',
      evidenceRefs: [{ eventSeq: 1 }],
    });

    // Zero automatic writes to <baseDir>/dispatcher/memory/
    expect(fs.existsSync(getDispatcherMemoryPath())).toBe(false);

    // Populate Dispatcher memory and snapshot all scribe files before Forget everything
    fs.mkdirSync(path.join(getDispatcherMemoryPath(), 'topics'), { recursive: true });
    fs.writeFileSync(path.join(getDispatcherMemoryPath(), 'topics', 'temp.md'), 'forget me');

    const snapshotTree = (dir: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const walk = (cur: string) => {
        for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, e.name);
          if (e.isDirectory()) walk(full);
          else out[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8');
        }
      };
      walk(dir);
      return out;
    };

    const scribeRoot = path.join(env.baseDir, 'scribe');
    const beforeScribe = snapshotTree(scribeRoot);

    await forgetEverything();

    // Dispatcher memory was cleared, while <baseDir>/scribe/ is byte-for-byte identical
    expect(fs.existsSync(path.join(getDispatcherMemoryPath(), 'topics', 'temp.md'))).toBe(false);
    expect(snapshotTree(scribeRoot)).toEqual(beforeScribe);

    const openFindings = await store.listFindings({ scribeId: 'scribe-iso', status: 'open' });
    expect(openFindings.items.map((f) => f.id)).toContain(emitted.finding.id);
  });

  it('getScribeRecordCounts caches unchanged segments by (size, mtimeMs) and invalidates when new events append (#4757)', async () => {
    const now = 1_765_000_000_000;
    const store = new ScribeStore({ baseDir: env.baseDir, now: () => now });
    await store.registerScribe({ id: 'scribe-cache', status: 'active' });
    await store.appendRawEvent('scribe-cache', makeEvent({ seq: 1, ts: now, matchedRegistrationIds: ['scribe-cache'] }));
    await store.recordEpisode({
      schemaVersion: 1,
      scribeId: 'scribe-cache',
      pass: 1,
      cursorFrom: 0,
      cursorTo: 1,
      summary: 'Pass one.',
      observedCounts: { turns: 1 },
      openThreads: [],
      evidenceRefs: [{ eventSeq: 1 }],
      findingIds: [],
    });

    const rawDir = path.join(env.baseDir, 'scribe', 'raw', 'scribe-cache');
    const rawFile = path.join(rawDir, fs.readdirSync(rawDir)[0]);
    const fixedTime = new Date(now);
    fs.utimesSync(rawFile, fixedTime, fixedTime);

    const first = await store.getScribeRecordCounts('scribe-cache');
    expect(first).toEqual({ rawEventCount: 1, episodeCount: 1, openFindingsCount: 0 });

    // Prove (size, mtimeMs) cache hit: overwrite raw segment with same byte length and identical mtime;
    // a cached read must not re-parse disk content and keeps returning rawEventCount = 1.
    const origContent = fs.readFileSync(rawFile, 'utf8');
    fs.writeFileSync(rawFile, ' '.repeat(Buffer.byteLength(origContent, 'utf8')));
    fs.utimesSync(rawFile, fixedTime, fixedTime);

    const cached = await store.getScribeRecordCounts('scribe-cache');
    expect(cached).toEqual({ rawEventCount: 1, episodeCount: 1, openFindingsCount: 0 });

    // Restore content and append a second event: size changes, invalidating the cache entry.
    fs.writeFileSync(rawFile, origContent);
    await store.appendRawEvent('scribe-cache', makeEvent({ seq: 2, ts: now + 10, matchedRegistrationIds: ['scribe-cache'] }));
    const refreshed = await store.getScribeRecordCounts('scribe-cache');
    expect(refreshed).toEqual({ rawEventCount: 2, episodeCount: 1, openFindingsCount: 0 });
  });
});
