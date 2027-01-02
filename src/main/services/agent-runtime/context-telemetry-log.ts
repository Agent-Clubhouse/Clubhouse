import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChatEvent, TokenUsage } from '../../../shared/chat';
import { COMPACTION_STARTED } from '../../../shared/chat/events';
import type { ContextAgentRole, ContextEventKind, ContextTelemetryRecord } from '../../../shared/context-telemetry';
import { isBuiltinProviderId } from '../../../shared/providers/descriptors';
import { recordContextSnapshot, setManualCompactionObserver } from '../../telemetry/context-telemetry';
import { redactSecretValues } from '../../telemetry/diag-redaction';
import { hashId, isValidIdentity } from '../../telemetry/ids';
import { getLogDir, localRecordSalt } from '../../telemetry/local-control';
import { localSalt, peekLocalSalt } from '../../telemetry/local-salt';
import { createScrubber, thisComputer } from '../../telemetry/scrubber';
import { getTelemetrySettings } from '../../telemetry/settings';
import { knownAgent } from '../app-event-sources';
import { isDispatcherAgentId, isDispatcherChatAgentId } from '../dispatcher/dispatcher-service';
import { logFailure } from '../log-failure';
import { getSettings as getLoggingSettings } from '../log-settings';
import { peekListedProject } from '../project-store';
import { every } from '../timing';
import { openPlainFile, removePlainFile, requirePlainDir } from '../usage-store-files.mjs';
import { subscribeRunUsage, type RunUsageEvent } from './run-usage-meter';

const DEFAULT_INTERVAL_MS = 5 * 60_000;
const ARCHIVE_NAME = /^context-telemetry-([1-9]\d*)\.jsonl$/;
const DAY_MS = 24 * 60 * 60_000;
const POSIX = process.platform !== 'win32';
const MODEL_TOKEN = /^[A-Za-z0-9][\w.:+()[\]-]*$/;
const MODEL_VENDORS = new Set([
  'amazon', 'anthropic', 'azure', 'bedrock', 'cohere', 'copilot', 'deepseek', 'github-copilot', 'google',
  'meta-llama', 'mistralai', 'openai', 'openrouter', 'qwen', 'vertex', 'x-ai',
]);

interface Options {
  dir?: string;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
  maxAgeDays?: number;
  intervalMs?: number;
}

function createLog(dir: string, {
  maxFileBytes = 2 * 1024 * 1024, maxRotatedFiles = 4, maxAgeDays = 14,
}: Options) {
  const active = path.join(dir, 'context-telemetry.jsonl');
  const archive = (index: number) => path.join(dir, `context-telemetry-${index}.jsonl`);

  function prune(now: number): void {
    requirePlainDir(dir);
    for (const name of fs.readdirSync(dir)) {
      const match = ARCHIVE_NAME.exec(name);
      if (!match) continue;
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1) continue;
      if (Number(match[1]) > maxRotatedFiles || stat.size > maxFileBytes || stat.mtimeMs < now - maxAgeDays * DAY_MS) {
        removePlainFile(file);
      }
    }
  }

  function makePrivateDir(): void {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = requirePlainDir(dir);
    if (!POSIX || (stat.mode & 0o777) === 0o700) return;
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      const opened = fs.fstatSync(fd);
      if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('Log folder changed');
      fs.fchmodSync(fd, 0o700);
    } finally {
      fs.closeSync(fd);
    }
  }

  function openPrivate(file: string, flags?: number): number {
    const fd = openPlainFile(file, { flags, mode: 0o600 });
    try {
      if (POSIX && (fs.fstatSync(fd).mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
      return fd;
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  function rotate(stat: fs.Stats): void {
    const now = Date.now();
    prune(now);
    if (maxRotatedFiles === 0 || stat.size > maxFileBytes || stat.mtimeMs < now - maxAgeDays * DAY_MS) {
      removePlainFile(active);
      return;
    }
    // Check every source and destination before shifting the archives.
    for (let index = 1; index <= maxRotatedFiles; index++) {
      const file = archive(index);
      if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.closeSync(openPrivate(file));
    }
    const oldest = archive(maxRotatedFiles);
    if (fs.lstatSync(oldest, { throwIfNoEntry: false })) removePlainFile(oldest);
    for (let index = maxRotatedFiles - 1; index >= 1; index--) {
      const file = archive(index);
      if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.renameSync(file, archive(index + 1));
    }
    fs.renameSync(active, archive(1));
  }

  return {
    pruneOnStart(): void {
      try { prune(Date.now()); } catch { /* telemetry-exempt: unavailable local log */ }
    },
    append(record: ContextTelemetryRecord): void {
      try {
        const line = Buffer.from(`${JSON.stringify(record)}\n`);
        if (line.length > maxFileBytes) return;
        makePrivateDir();
        const flags = fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT;
        const fd = openPrivate(active, flags);
        let stat: fs.Stats;
        try {
          stat = fs.fstatSync(fd);
          const { size } = stat;
          const last = Buffer.alloc(1);
          const torn = size > 0 && (fs.readSync(fd, last, 0, 1, size - 1) !== 1 || last[0] !== 0x0a);
          if (size + line.length + Number(torn) <= maxFileBytes) {
            fs.writeFileSync(fd, torn ? Buffer.concat([Buffer.from('\n'), line]) : line);
            return;
          }
        } finally {
          fs.closeSync(fd);
        }
        rotate(stat);
        const next = openPrivate(active, flags | fs.constants.O_EXCL);
        try { fs.writeFileSync(next, line); } finally { fs.closeSync(next); }
      } catch (err) {
        // telemetry-exempt: local I/O must not interrupt a session
        logFailure('core:telemetry', 'Failed to append context telemetry record', err);
      }
    },
  };
}

type Session = Pick<ContextTelemetryRecord, 'provider' | 'model' | 'state' | 'contextWindowTokens' | 'usedTokens' | 'compactAtTokens'> & {
  sessionId: string;
  startedAt: number;
  manualRequest?: symbol;
  manualCommand?: boolean;
  compactionStarted?: { beforeTokens: number | null; request?: symbol; command?: boolean };
};

function agentInfo(agentId: string): { role: ContextAgentRole; projectId?: string } {
  if (isDispatcherChatAgentId(agentId)) return { role: 'dispatcher' };
  if (isDispatcherAgentId(agentId)) return { role: 'controller' };
  const known = knownAgent(agentId);
  if (!known) return { role: 'unknown' };
  const role = known.quick ? 'quick' : known.parentAgentId || known.controllerHelper ? 'helper'
    : known.orchestrates ? 'orchestrator' : 'durable';
  return { role, projectId: peekListedProject(known.targetProjectPath ?? known.projectPath)?.id };
}

function tokenCount(value: number | undefined | null, min = 0): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : null;
}

function newSession(sessionId: string, startedAt: number, provider: Session['provider']): Session {
  return {
    sessionId, startedAt, provider, model: null, state: 'idle',
    contextWindowTokens: null, usedTokens: null, compactAtTokens: null,
  };
}

function resetCompaction(s: Session): void {
  s.manualRequest = undefined;
  s.manualCommand = undefined;
  s.compactionStarted = undefined;
}

const sessions = new Map<string, Session>();
let stop: (() => void) | undefined;

/** Mark only an admitted direct compact() call. A refused call releases its own marker. */
function markManualCompaction(agentId: string, sessionId: string): (() => void) | undefined {
  const session = sessions.get(agentId);
  if (session?.sessionId !== sessionId) return;
  const request = Symbol();
  session.manualRequest = request;
  return () => {
    if (session.manualRequest === request) session.manualRequest = undefined;
  };
}

export function startContextTelemetryLog(options: Options = {}): void {
  if (stop) return;
  const log = createLog(options.dir ?? getLogDir(), options);
  log.pruneOnStart();

  const scrub = createScrubber(thisComputer());
  function safeModel(model: string | null | undefined): string | null {
    if (typeof model !== 'string' || model.length > 128) return null;
    const slash = model.indexOf('/');
    const token = slash > 0 && MODEL_VENDORS.has(model.slice(0, slash).toLowerCase()) ? model.slice(slash + 1) : model;
    return MODEL_TOKEN.test(token) && !token.includes('..') && !/^[A-Za-z]:/.test(token)
      && redactSecretValues(model) === model && scrub(model) === model ? model : null;
  }

  // Retain a fallback for this process if the existing local salt cannot be saved.
  let fallbackSalt: Buffer | undefined;
  function hashSalt(): Buffer {
    const salt = localRecordSalt();
    if (salt) {
      fallbackSalt = undefined;
      return salt;
    }
    try {
      const settings = getTelemetrySettings();
      if (isValidIdentity(settings)) {
        fallbackSalt = undefined;
        return Buffer.from(settings.hashSalt, 'base64');
      }
    } catch { /* telemetry-exempt: an unreadable export setting cannot disable the standalone log */ }
    const fresh = localSalt();
    if (peekLocalSalt()) {
      // The on-disk salt is the source of truth and may be deleted between events.
      fallbackSalt = undefined;
      return fresh;
    }
    return fallbackSalt ??= fresh;
  }

  function emit(agentId: string, s: Session, eventKind: ContextEventKind, ts: number, figures?: TokenUsage): void {
    try {
      if (getLoggingSettings().enabled === false) return;
      const salt = hashSalt();
      const { role, projectId } = agentInfo(agentId);
      const { sessionId, model, provider, state, contextWindowTokens, usedTokens, compactAtTokens } = s;
      const compaction = eventKind === 'compaction';
      const started = s.compactionStarted;
      const manual = started
        ? started.command || (started.request && started.request === s.manualRequest)
        : s.manualCommand || s.manualRequest;
      const record: ContextTelemetryRecord = {
        schemaVersion: 1,
        timestamp: new Date(ts).toISOString(),
        eventKind, role,
        agentIdHash: hashId(salt, agentId),
        projectIdHash: projectId ? hashId(salt, projectId) : null,
        sessionIdHash: sessionId ? hashId(salt, sessionId) : null,
        provider, model,
        sessionAgeMs: tokenCount(Math.max(0, ts - s.startedAt)),
        state, contextWindowTokens, usedTokens,
        fillRatio: usedTokens === null || contextWindowTokens === null ? null
          : Math.round(Math.min(1, usedTokens / contextWindowTokens) * 10_000) / 10_000,
        inputTokens: tokenCount(figures?.input),
        cachedInputTokens: tokenCount(figures?.cachedInput),
        outputTokens: tokenCount(figures?.output),
        cacheWriteTokens: tokenCount(figures?.cacheWrite),
        compactAtTokens,
        compactionTrigger: compaction && manual ? 'manual' : null,
        compactionBeforeTokens: compaction ? (started ? started.beforeTokens : usedTokens) : null,
        // Current normalized completion notices do not carry a post-compaction measurement.
        compactionAfterTokens: null,
      };
      log.append(record);
      recordContextSnapshot(record, { agentId, projectId, sessionId });
    } catch { /* telemetry-exempt: drops a reading without interrupting the session */ }
  }

  function observeNotice(s: Session, event: Extract<ChatEvent, { type: 'notice' }>): void {
    switch (event.data.code) {
      case COMPACTION_STARTED:
        s.compactionStarted ??= { beforeTokens: s.usedTokens, request: s.manualRequest, command: s.manualCommand };
        return;
      case 'compacted':
      case 'context_compacted':
      case 'compaction_completed':
        emit(event.agentId, s, 'compaction', event.ts);
        s.usedTokens = null;
        resetCompaction(s);
        return;
      case 'compaction_failed':
      case 'compaction_cancelled':
        resetCompaction(s);
        return;
      case 'conversation_reset':
        s.startedAt = event.ts;
        s.usedTokens = null;
        resetCompaction(s);
        emit(event.agentId, s, 'clear', event.ts);
        return;
    }
  }

  function observe({ event, samples }: RunUsageEvent): void {
    const { agentId, sessionId, ts } = event;
    const s = sessions.get(agentId);
    if (event.type === 'session_started') {
      const session = newSession(sessionId, ts, isBuiltinProviderId(event.data.provider) ? event.data.provider : null);
      session.model = safeModel(event.data.model);
      sessions.set(agentId, session);
      emit(agentId, session, event.data.resumed === true ? 'snapshot' : 'fresh_start', ts);
      return;
    }
    if (event.type === 'notice' && event.data.code === 'context_cleared') {
      // Runtime Clear emits the notice under the replacement id before session_started.
      sessions.delete(agentId);
      emit(agentId, newSession(sessionId, ts, s?.provider ?? null), 'clear', ts);
      return;
    }
    if (!s || s.sessionId !== sessionId) return;
    switch (event.type) {
      case 'session_info': {
        const { model, contextLimits } = event.data;
        if (model !== undefined) s.model = safeModel(model);
        if (contextLimits) {
          s.contextWindowTokens = tokenCount(contextLimits.effectiveTokens, 1);
          s.compactAtTokens = tokenCount(contextLimits.compactAtTokens, 1);
        }
        return;
      }
      case 'model_changed':
        s.model = safeModel(event.data.modelId);
        return;
      case 'usage':
        if (event.data.subagentId === undefined && event.data.context) {
          s.contextWindowTokens = tokenCount(event.data.context.size, 1);
          s.usedTokens = tokenCount(event.data.context.used);
        }
        return;
      case 'user_message': {
        // Check only the exact command on a delivered prompt. Never retain its content.
        if (event.data.delivery === 'prompt') {
          const [block] = event.data.content;
          s.manualCommand = event.data.content.length === 1 && block?.type === 'text' && block.text === '/compact';
          // Codex also labels a direct compaction's turn as a prompt, but it has no user message.
          if (!s.manualCommand && s.compactionStarted?.request !== s.manualRequest) s.manualRequest = undefined;
        }
        return;
      }
      case 'turn_started':
        s.state = 'running';
        return;
      case 'turn_ended': {
        const [sample] = samples;
        // Without a sampled turn, use the event's figures only for a live busy-to-idle boundary.
        if (!sample && (event.turnId !== undefined || s.state !== 'running')) return;
        s.state = 'idle';
        resetCompaction(s);
        emit(agentId, s, 'turn', ts, sample?.figures ?? event.data.usage);
        return;
      }
      case 'session_state':
        switch (event.data.state) {
          case 'running':
          case 'waiting_permission':
          case 'waiting_input':
            s.state = 'running';
            break;
          case 'idle': {
            const wasRunning = s.state === 'running';
            s.state = 'idle';
            if (wasRunning) emit(agentId, s, 'snapshot', ts);
            break;
          }
        }
        return;
      case 'notice':
        observeNotice(s, event);
        return;
      case 'session_ended':
        sessions.delete(agentId);
        if (event.data.reason !== 'fallback') {
          s.state = 'sleeping';
          emit(agentId, s, 'snapshot', ts);
        }
        return;
    }
  }

  const interval = every(() => {
    const now = Date.now();
    for (const [agentId, session] of sessions) emit(agentId, session, 'snapshot', now);
  }, options.intervalMs ?? DEFAULT_INTERVAL_MS);
  const unsubscribe = subscribeRunUsage(observe);
  setManualCompactionObserver(markManualCompaction);
  interval.start();
  stop = () => {
    interval.stop();
    unsubscribe();
    setManualCompactionObserver();
    sessions.clear();
  };
}

export function stopContextTelemetryLog(): void {
  stop?.();
  stop = undefined;
}
