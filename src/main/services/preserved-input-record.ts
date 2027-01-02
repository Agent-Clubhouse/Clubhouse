import { randomUUID } from 'node:crypto';
import { visit } from 'jsonc-parser';
import { hasAsciiControl } from '../../shared/ascii-control';
import { MESSAGE_SOURCES, type PreservedQueuedMessage } from '../../shared/chat';
import { sha256Hex } from '../util/hash';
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
interface Pending { bootstrapId?: string; missionId?: string }
interface Batch {
  move: Move;
  messages: Messages;
  pending: Pending;
  // Config may still point to an earlier move. Only projected advances
  // committed, even across multiple replacements before acknowledgement.
  projection: { pending: boolean; reference: string; committed: string | null };
}
interface Outcome { intent: SavedChatIntent; outcomeOf: string }
type Ready = Batch & ({ phase: 'saved' } | ({ phase: 'unsent' } & Outcome));
type State =
  | { phase: 'idle' }
  | { phase: 'legacy'; messages: Messages; quarantineDigest: string }
  | (Batch & { phase: 'staged'; prior: Ready | null })
  | Ready
  | (Batch & { phase: 'attempting'; intent: SavedChatIntent })
  | (Batch & Outcome & { phase: 'uncertain' | 'confirmed' });

export interface InputRecord {
  version: 2;
  owner: InputOwner;
  generation: string;
  state: State;
}

/** Only the transition owner may attest transfer, live custody or a config commit. */
export type InputChange =
  | { type: 'stage'; move: Move; messages: Messages; pending?: Pending }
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

function parseUnique(raw: string) {
  // JSON.parse validates strict JSON syntax. Visit decoded property names before
  // accepting the result, since JSON.parse silently discards earlier values.
  const parsed = JSON.parse(raw);
  const stack: Set<string>[] = [];
  visit(raw, {
    onObjectBegin: () => { stack.push(new Set()); },
    onObjectProperty: key => {
      const keys = stack[stack.length - 1];
      check(!keys.has(key));
      keys.add(key);
    },
    onObjectEnd: () => { stack.pop(); },
    onError: () => check(false),
  });
  return parsed;
}

export function digest(raw: string): string {
  return sha256Hex(raw);
}

function generation(value: string) {
  check(typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value));
}

export function legacyState(raw: string): State {
  check(Buffer.byteLength(raw) <= MAX_PRESERVED_FILE_BYTES);
  const parsed = parseUnique(raw);
  fields(parsed, ['version', 'messages']);
  check(parsed.version === 1);
  validateMessages(parsed.messages, true);
  return { phase: 'legacy', messages: parsed.messages, quarantineDigest: digest(raw) };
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
  const batch = ['phase', 'move', 'messages', 'pending', 'projection'];
  if (state.phase === 'idle') return fields(state, ['phase']);
  if (state.phase === 'legacy') {
    fields(state, ['phase', 'messages', 'quarantineDigest']);
    check(typeof state.quarantineDigest === 'string' && /^[a-f0-9]{64}$/.test(state.quarantineDigest));
    return validateMessages(state.messages, true);
  }
  const { move, messages, pending, projection } = state;
  fields(projection, ['pending', 'reference', 'committed']);
  check(typeof projection.pending === 'boolean');
  generation(projection.reference);
  if (projection.committed !== null) generation(projection.committed);
  if (!projection.pending) check(projection.committed === projection.reference);
  fields(pending, [], ['bootstrapId', 'missionId']);
  if (pending.bootstrapId !== undefined) id(pending.bootstrapId);
  if (pending.missionId !== undefined) id(pending.missionId);
  fields(move, ['moveId', 'source', 'target']);
  id(move.moveId);
  id(move.target);
  check(['auto', 'quota', 'sleep', 'restart', 'manual'].includes(move.source));
  validateMessages(messages, false);
  if (state.phase === 'saved') return fields(state, batch);
  if (state.phase === 'staged') {
    fields(state, [...batch, 'prior']);
    check(projection.pending);
    const { prior } = state;
    check(projection.committed === (prior?.projection.committed ?? null));
    if (prior !== null) {
      check(prior.phase === 'saved' || prior.phase === 'unsent');
      validateState(prior);
      containsParts(pending, prior.pending);
      check(prior.move.moveId !== move.moveId
        && JSON.stringify(messages.slice(0, prior.messages.length)) === JSON.stringify(prior.messages));
    }
    return;
  }
  if (state.phase === 'attempting') fields(state, [...batch, 'intent']);
  else {
    fields(state, [...batch, 'intent', 'outcomeOf']);
    generation(state.outcomeOf);
    if (state.phase === 'confirmed') check(projection.pending);
  }
  check(['attempting', 'unsent', 'confirmed', 'uncertain'].includes(state.phase));
  validateIntent(state.intent, messages);
  containsParts(pending, state.intent);
}

export function decodeRecord(raw: string, owner: InputOwner): InputRecord {
  check(Buffer.byteLength(raw) <= RECORD_BYTES);
  const record: InputRecord = parseUnique(raw);
  fields(record, ['version', 'owner', 'generation', 'state']);
  check(record.version === 2);
  validateOwner(record.owner);
  check(record.owner.agentId === owner.agentId && record.owner.projectId === owner.projectId
    && record.owner.incarnation === owner.incarnation);
  generation(record.generation);
  validateState(record.state);
  if (record.state.phase === 'staged') check(record.state.projection.reference === record.generation);
  return record;
}

export function recordFor(owner: InputOwner, state: State, revision: string = randomUUID()): InputRecord {
  const record: InputRecord = { version: 2, generation: revision, owner, state };
  validateState(state);
  const size = Buffer.byteLength(JSON.stringify(record));
  check(size <= RECORD_BYTES);
  // Each repeated ID is a substring of the bounded v1 body. All other
  // attempt metadata fits five 128-character IDs, a UUID and fixed keys.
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

function containsParts(pending: Pending, parts: Pending) {
  if (parts.bootstrapId !== undefined) check(pending.bootstrapId === parts.bootstrapId);
  if (parts.missionId !== undefined) check(pending.missionId === parts.missionId);
}

function mergeParts(previous: Pending, parts: Pending): Pending {
  const pending = { ...previous };
  if (parts.bootstrapId !== undefined) pending.bootstrapId = parts.bootstrapId;
  if (parts.missionId !== undefined) pending.missionId = parts.missionId;
  containsParts(pending, previous);
  return pending;
}

/** Recovery can follow a config reference over an attempt and its outcome.
 * Only the latest journal generation ever authorizes a write. */
export function references(record: InputRecord, expected: string): boolean {
  generation(expected);
  const { state } = record;
  if (record.generation === expected) return true;
  if (!('projection' in state)) return false;
  if (state.projection.committed === expected || state.projection.reference === expected) return true;
  if ('outcomeOf' in state && state.projection.pending && state.outcomeOf === expected) return true;
  if (state.phase !== 'staged' || !state.prior) return false;
  const { prior } = state;
  return prior.projection.reference === expected
    || (prior.phase === 'unsent' && prior.projection.pending && prior.outcomeOf === expected);
}

export function validateSettlement(intent: SavedChatIntent, result: SavedChatOutcome) {
  check(result.attemptId === intent.attemptId && result.kind === intent.kind
    && result.bootstrapId === intent.bootstrapId && result.missionId === intent.missionId
    && JSON.stringify(result.savedIds) === JSON.stringify(intent.savedIds));
  check(['unsent', 'confirmed', 'uncertain'].includes(result.status));
  check(['chat', 'failed', 'cancelled'].includes(result.start));
}

function transition(state: State, change: InputChange, previous: string, revision: string): State {
  switch (change.type) {
    case 'stage': {
      check(state.phase === 'idle' || state.phase === 'saved' || state.phase === 'unsent');
      const prior = state.phase === 'idle' ? null : state;
      if (change.pending !== undefined) fields(change.pending, [], ['bootstrapId', 'missionId']);
      return {
        phase: 'staged', prior, move: change.move, messages: [...(prior?.messages ?? []), ...change.messages],
        pending: mergeParts(prior?.pending ?? {}, change.pending ?? {}),
        projection: { pending: true, reference: revision, committed: prior?.projection.committed ?? null },
      };
    }
    case 'promote':
      check(state.phase === 'staged' && change.moveId === state.move.moveId);
      return { phase: 'saved', move: state.move, messages: state.messages, pending: state.pending, projection: state.projection };
    case 'rollback':
      check(state.phase === 'staged' && change.moveId === state.move.moveId);
      return state.prior ?? { phase: 'idle' };
    case 'attempt':
      check(state.phase === 'saved' || state.phase === 'unsent');
      check(state.phase !== 'unsent' || state.intent.attemptId !== change.intent.attemptId);
      return {
        phase: 'attempting', move: state.move, messages: state.messages, projection: state.projection,
        pending: mergeParts(state.pending, change.intent), intent: change.intent,
      };
    case 'settle': {
      check(state.phase === 'attempting');
      const { result } = change;
      validateSettlement(state.intent, result);
      return { ...state, phase: result.status, outcomeOf: previous, projection: { ...state.projection, pending: true } };
    }
    case 'projected': {
      check(state.phase === 'saved' || state.phase === 'unsent' || state.phase === 'confirmed' || state.phase === 'uncertain');
      check(state.move.moveId === change.moveId && state.projection.pending);
      const projection = { reference: previous, pending: false, committed: previous };
      if (state.phase === 'unsent' || state.phase === 'uncertain') return { ...state, projection };
      const pending = { ...state.pending };
      let messages = state.messages;
      if (state.phase === 'confirmed') {
        if (state.intent.savedIds.length) messages = [];
        if (state.intent.bootstrapId) delete pending.bootstrapId;
        if (state.intent.missionId) delete pending.missionId;
      }
      if (!messages.length && !pending.bootstrapId && !pending.missionId) return { phase: 'idle' };
      return { phase: 'saved', move: state.move, messages, pending, projection };
    }
  }
}

export function nextRecord(owner: InputOwner, current: InputRecord | null, change: InputChange) {
  const revision = randomUUID();
  const state = transition(current?.state ?? { phase: 'idle' }, change, current?.generation, revision);
  return recordFor(owner, state, revision);
}
