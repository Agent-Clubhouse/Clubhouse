import { randomUUID } from 'node:crypto';
import { hasAsciiControl } from '../../shared/ascii-control';
import { MESSAGE_SOURCES, type PreservedQueuedMessage } from '../../shared/chat';
import type { SavedChatIntent, SavedChatOutcome } from './agent-runtime/saved-chat-admission';
import { isSafeAgentId } from './agent-owned-file';
import { MAX_PRESERVED_FILE_BYTES, validatePreservedQueue } from './provider-move-bootstrap';
import { sanitizeText } from './provider-move-handoff';

export interface InputOwner {
  projectId: string;
  agentId: string;
  incarnation: string;
}

interface Move {
  moveId: string;
  source: 'auto' | 'quota' | 'sleep' | 'restart' | 'manual';
  target: string;
}

type Messages = readonly PreservedQueuedMessage[];
interface Batch { move: Move; messages: Messages }
type Ready = Batch & ({ phase: 'saved' } | { phase: 'unsent'; intent: SavedChatIntent });
type State =
  | { phase: 'idle' }
  | { phase: 'legacy'; messages: Messages }
  | (Batch & { phase: 'staged'; prior: Ready | null })
  | Ready
  | (Batch & { phase: 'attempting' | 'uncertain' | 'confirmed'; intent: SavedChatIntent });

export interface InputRecord {
  version: 2;
  owner: InputOwner;
  generation: string;
  state: State;
}

/** Only the transition owner may attest transfer, live custody or a config commit. */
export type InputChange =
  | { type: 'stage'; move: Move; messages: Messages }
  | { type: 'promote'; moveId: string }
  | { type: 'rollback'; moveId: string; retains: () => boolean }
  | { type: 'attempt'; intent: SavedChatIntent }
  | { type: 'settle'; result: SavedChatOutcome }
  | { type: 'projected'; moveId: string };

// A staged record can contain two full v1 bodies plus the prior attempt's IDs.
// Reserve another full body for the longest next attempt, even for empty Auto.
export const RECORD_BYTES = 4 * MAX_PRESERVED_FILE_BYTES;

export function check(valid: unknown): asserts valid {
  if (!valid) throw new Error('Invalid saved input or transition.');
}

function fields(value: object, required: string[], optional: string[] = []) {
  check(value && typeof value === 'object' && !Array.isArray(value));
  const keys = Object.keys(value);
  check(required.every(key => keys.includes(key)) && keys.every(key => required.includes(key) || optional.includes(key)));
}

function id(value: string) {
  check(typeof value === 'string' && value.length && value.length <= 128 && !hasAsciiControl(value)
    && value.normalize() === value && sanitizeText(value, 128).text === value);
}

export function validateOwner(owner: InputOwner) {
  fields(owner, ['projectId', 'agentId', 'incarnation']);
  id(owner.projectId);
  id(owner.agentId);
  id(owner.incarnation);
  check(isSafeAgentId(owner.agentId));
}

function validateMessages(messages: Messages, legacy: boolean) {
  check(Array.isArray(messages));
  const seen = new Set<string>();
  for (const row of messages) {
    fields(row, ['messageId', 'source', 'text', 'queuedAt']);
    id(row.messageId);
    check(!seen.has(row.messageId) && MESSAGE_SOURCES.includes(row.source) && Number.isFinite(row.queuedAt));
    check(typeof row.text === 'string' && row.text.length && row.text.length <= 1000
      && sanitizeText(row.text, 1000).text === row.text);
    seen.add(row.messageId);
  }
  // Never require ambiguous v1 input to fit a wake to preserve it for review.
  if (!legacy) validatePreservedQueue(messages);
}

export function legacyState(raw: string): State {
  check(Buffer.byteLength(raw) <= MAX_PRESERVED_FILE_BYTES);
  const parsed = JSON.parse(raw);
  fields(parsed, ['version', 'messages']);
  check(parsed.version === 1);
  validateMessages(parsed.messages, true);
  return { phase: 'legacy', messages: parsed.messages };
}

function validateIntent(intent: SavedChatIntent, messages: Messages) {
  fields(intent, ['attemptId', 'kind', 'savedIds'], ['bootstrapId', 'missionId']);
  id(intent.attemptId);
  check(['fresh', 'resume', 'rollback'].includes(intent.kind));
  if (intent.bootstrapId !== undefined) id(intent.bootstrapId);
  if (intent.missionId !== undefined) id(intent.missionId);
  const ids = intent.savedIds;
  check(Array.isArray(ids));
  if (!ids.length) check(intent.bootstrapId || intent.missionId);
  else check(ids.length === messages.length && messages.every((m, i) => m.messageId === ids[i]));
}

function validateState(state: State) {
  const batch = ['phase', 'move', 'messages'];
  if (state.phase === 'idle') return fields(state, ['phase']);
  if (state.phase === 'legacy') {
    fields(state, ['phase', 'messages']);
    return validateMessages(state.messages, true);
  }
  const { move, messages } = state;
  fields(move, ['moveId', 'source', 'target']);
  id(move.moveId);
  id(move.target);
  check(['auto', 'quota', 'sleep', 'restart', 'manual'].includes(move.source));
  validateMessages(messages, false);
  if (state.phase === 'saved') return fields(state, batch);
  if (state.phase === 'staged') {
    fields(state, [...batch, 'prior']);
    const { prior } = state;
    if (prior !== null) {
      check(prior.phase === 'saved' || prior.phase === 'unsent');
      validateState(prior);
      check(prior.move.moveId !== move.moveId
        && JSON.stringify(messages.slice(0, prior.messages.length)) === JSON.stringify(prior.messages));
    }
    return;
  }
  fields(state, [...batch, 'intent']);
  check(['attempting', 'unsent', 'confirmed', 'uncertain'].includes(state.phase));
  validateIntent(state.intent, messages);
}

export function decodeRecord(raw: string, owner: InputOwner): InputRecord {
  check(Buffer.byteLength(raw) <= RECORD_BYTES);
  const record: InputRecord = JSON.parse(raw);
  fields(record, ['version', 'owner', 'generation', 'state']);
  check(record.version === 2);
  validateOwner(record.owner);
  check(record.owner.agentId === owner.agentId && record.owner.projectId === owner.projectId
    && record.owner.incarnation === owner.incarnation);
  check(typeof record.generation === 'string' && /^[a-f0-9-]{36}$/.test(record.generation));
  validateState(record.state);
  return record;
}

export function recordFor(owner: InputOwner, state: State): InputRecord {
  const record: InputRecord = { version: 2, generation: randomUUID(), owner, state };
  validateState(state);
  const size = Buffer.byteLength(JSON.stringify(record));
  check(size <= RECORD_BYTES);
  // Each repeated ID is a substring of the bounded v1 body. All other
  // attempt metadata is at most three 128-character IDs and fixed keys.
  if (state.phase === 'staged' || state.phase === 'saved' || state.phase === 'unsent') {
    check(size + MAX_PRESERVED_FILE_BYTES + 4096 <= RECORD_BYTES);
  }
  return record;
}

export function recovered(record: InputRecord) {
  const { phase } = record.state;
  const disposition = {
    idle: 'idle', staged: 'reconcile', saved: 'ready', unsent: 'ready',
    attempting: 'held', legacy: 'held', uncertain: 'held', confirmed: 'project',
  } as const;
  return { ...record, disposition: disposition[phase] };
}

export function transition(state: State, change: InputChange): State {
  switch (change.type) {
    case 'stage': {
      check(state.phase === 'idle' || state.phase === 'saved' || state.phase === 'unsent');
      const prior = state.phase === 'idle' ? null : state;
      return { phase: 'staged', prior, move: change.move, messages: [...(prior?.messages ?? []), ...change.messages] };
    }
    case 'promote':
      check(state.phase === 'staged' && change.moveId === state.move.moveId);
      return { phase: 'saved', move: state.move, messages: state.messages };
    case 'rollback':
      check(state.phase === 'staged' && change.moveId === state.move.moveId);
      return state.prior ?? { phase: 'idle' };
    case 'attempt':
      check(state.phase === 'saved' || state.phase === 'unsent');
      check(state.phase !== 'unsent' || state.intent.attemptId !== change.intent.attemptId);
      return { ...state, phase: 'attempting', intent: change.intent };
    case 'settle': {
      check(state.phase === 'attempting');
      const { intent } = state;
      const result = change.result;
      check(result.attemptId === intent.attemptId && result.kind === intent.kind
        && result.bootstrapId === intent.bootstrapId && result.missionId === intent.missionId
        && JSON.stringify(result.savedIds) === JSON.stringify(intent.savedIds));
      check(['unsent', 'confirmed', 'uncertain'].includes(result.status));
      return { ...state, phase: result.status };
    }
    case 'projected':
      // The confirmed intent is the durable config delta until the same
      // move and generation have committed. A bootstrap can precede the batch.
      check(state.phase === 'confirmed' && state.move.moveId === change.moveId);
      return !state.intent.savedIds.length && state.messages.length
        ? { phase: 'saved', move: state.move, messages: state.messages }
        : { phase: 'idle' };
  }
}
