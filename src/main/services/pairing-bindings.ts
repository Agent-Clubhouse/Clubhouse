/**
 * Which saved pairing a grant-bearing record was made under (local only).
 *
 * Records that give another computer authority here (connection directions,
 * project links, queued work) are bound to the saved pairing with that computer
 * when they're first created: its private incarnation (annex-pairing-incarnation).
 * The binding lives in this side file, never in the records themselves, so no
 * record serializer and no share between computers can carry it.
 *
 * When a pairing ends (removed, or paired again with a new incarnation) the
 * incarnation is retired here before the peer file changes. A record then has
 * authority only while:
 * - it was bound, and its peer's current saved pairing has that same incarnation; or
 * - it was never bound (made before this file existed), its peer is paired now,
 *   and no pairing with that peer has ended since this file began.
 * Nothing here deletes or rewrites a record. An inactive record keeps its contents
 * and comes back only when the person turns it back on, which binds it to the
 * pairing as it is then.
 */
import * as path from 'path';
import { app } from 'electron';
import type { AnnexPeer } from '../../shared/types';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import * as fs from 'fs';
import { createHash } from 'crypto';
import { replaceFileSync } from './settings-store';
import { appLog } from './log-service';

/** Main-only refusal; preserve the legacy message and Error name for other callers. */
export class PairingNotCurrentError extends Error {
  constructor(message = 'pairing_not_current') {
    super(message);
  }
}

export const PAIRING_BINDINGS_FILE = 'pairing-bindings.json';
/** A record made after this file began, while its computer had no saved pairing. */
const UNBOUND = '-';
const RETIRED_PER_PEER = 64;
/** About 250k bindings. Past it the ledger reads as unreadable: everything bound stays off, nothing is deleted. */
let MAX_BYTES = 32 * 1024 * 1024;
/** A retirement for every peer (the peer file was reset while unreadable). */
const ALL = '*';
const valid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

export type BindingStore = 'connection' | 'project-link' | 'lead-outbox' | 'delivery' | 'handoff' | 'federation' | 'group-member' | 'group-copy' | 'group-write';

interface Ledger {
  version: 1;
  /** sha256 of `${store}\0${key}\0${peer}` → incarnation, or {@link UNBOUND}. */
  bindings: Record<string, string>;
  /** Peer fingerprint (lower case) → incarnations whose pairing ended, most recent last. An empty string: one with none. */
  retired: Record<string, string[]>;
  /**
   * Peer → the one incarnation that may still act, once that peer's retired list
   * outgrew {@link RETIRED_PER_PEER}. Older retirements are no longer listed, so
   * every other incarnation counts as ended: a forgotten one can't come back. '' is none.
   */
  sealed?: Record<string, string>;
}

export interface PairingBindingHost {
  /** The peer's saved row, or undefined. Lower-case fingerprint. */
  peer(fingerprint: string): AnnexPeer | undefined;
  /** Whether that row is an approved saved pairing now (not pending, not needing pairing). */
  approved(peer: AnnexPeer): boolean;
  /** This computer's own fingerprint, lower case. */
  self(): string | undefined;
  /** Undefined keeps the ledger in memory (an ephemeral profile, or tests). */
  file(): string | undefined;
}

let host: PairingBindingHost | undefined;
let ledger: Ledger | 'unreadable' | undefined;
const listeners = new Set<(ended: EndedPairing) => void>();

const empty = (): Ledger => ({ version: 1, bindings: {}, retired: {} });
const lower = (value: string) => value.toLowerCase();
/** Hashed, so the ledger's size never grows with what a record holds. */
const entryKey = (store: BindingStore, key: string, peer: string) => createHash('sha256').update(`${store}\u0000${key}\u0000${lower(peer)}`).digest('hex');

export function configurePairingBindings(next: PairingBindingHost | undefined): void {
  host = next; ledger = undefined;
}

function parse(raw: Record<string, unknown>): Ledger {
  if (raw.version !== 1 || !raw.bindings || typeof raw.bindings !== 'object' || Array.isArray(raw.bindings)
    || !raw.retired || typeof raw.retired !== 'object' || Array.isArray(raw.retired)) throw new Error('pairing_bindings_invalid');
  const bindings: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.bindings as Record<string, unknown>)) {
    if (!/^[a-f0-9]{64}$/.test(key) || !(value === UNBOUND || valid(value))) throw new Error('pairing_bindings_invalid');
    bindings[key] = value;
  }
  const retired: Record<string, string[]> = {};
  for (const [peer, list] of Object.entries(raw.retired as Record<string, unknown>)) {
    if (!Array.isArray(list) || !list.every((value) => value === '' || valid(value))) throw new Error('pairing_bindings_invalid');
    retired[lower(peer)] = list as string[];
  }
  const sealed: Record<string, string> = {};
  if (raw.sealed !== undefined) {
    if (!raw.sealed || typeof raw.sealed !== 'object' || Array.isArray(raw.sealed)) throw new Error('pairing_bindings_invalid');
    for (const [peer, value] of Object.entries(raw.sealed as Record<string, unknown>)) {
      if (!(value === '' || valid(value))) throw new Error('pairing_bindings_invalid');
      sealed[lower(peer)] = value as string;
    }
  }
  return { version: 1, bindings, retired, ...(Object.keys(sealed).length > 0 && { sealed }) };
}

/**
 * Retirements recorded while the ledger itself couldn't be read: a small side
 * file, merged into every read. If it can't be read, nothing bound acts.
 */
const endedFile = (file: string) => `${file}.ended`;

function readFile(file: string): unknown {
  if (fs.statSync(file).size > MAX_BYTES) throw new Error('pairing_bindings_too_large');
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('pairing_bindings_invalid');
  return parsed;
}

/** ENOENT is none; anything else throws. */
function readOptional<T>(file: string, parseValue: (raw: Record<string, unknown>) => T): T | undefined {
  try { return parseValue(readFile(file) as Record<string, unknown>); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

function parseEnded(raw: Record<string, unknown>): Record<string, string[]> {
  if (raw.version !== 1) throw new Error('pairing_bindings_invalid');
  return parse({ version: 1, bindings: {}, retired: raw.retired }).retired;
}

function read(): Ledger | 'unreadable' {
  if (ledger) return ledger;
  const file = host?.file();
  if (!file) return ledger = empty();
  try {
    const base = readOptional(file, parse) ?? empty();
    const ended = readOptional(endedFile(file), parseEnded) ?? {};
    const retired = { ...base.retired };
    for (const [peer, list] of Object.entries(ended)) retired[peer] = [...new Set([...(retired[peer] ?? []), ...list])];
    return ledger = { ...base, retired };
  } catch {
    // telemetry-exempt: fail closed and leave the files for repair; the log names the file only
    appLog('core:annex', 'error', 'Pairing bindings could not be read; connections to other computers stay off until it is repaired');
    return ledger = 'unreadable';
  }
}

/**
 * The ledger can't be read, but a pairing is ending: record it in the side file
 * before the peer file changes. Throws (so the peer file is not changed) if
 * that can't be written either.
 */
function recordEndedAside(ended: ReadonlyArray<{ peer: string; incarnation: string }>): void {
  const file = host?.file();
  if (!file || ended.length === 0) return;
  const retired = readOptional(endedFile(file), parseEnded) ?? {};
  for (const { peer, incarnation } of ended) retired[peer] = [...new Set([...(retired[peer] ?? []), incarnation])];
  const text = JSON.stringify({ version: 1, retired }, null, 2);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('pairing_bindings_full');
  replaceFileSync(endedFile(file), text, 0o600);
}

/** For a change that must be recorded: a cached unreadable result is tried again once, as the cause may have passed. */
function readForRetirement(): Ledger | 'unreadable' {
  if (ledger === 'unreadable') ledger = undefined;
  return read();
}

/** Written whole, or not at all: past the size cap, or on a failed write, the saved ledger and its cache stay as they were. */
function write(next: Ledger): void {
  const text = JSON.stringify(next, null, 2);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('pairing_bindings_full');
  const file = host?.file();
  if (file) replaceFileSync(file, text, 0o600);
  ledger = next;
}

function writable(): Ledger {
  const current = read();
  if (current === 'unreadable') throw new Error('pairing_bindings_unreadable');
  return current;
}

/** The incarnation of the peer's approved saved pairing now, if it has one. */
function currentIncarnation(peer: string): string | undefined {
  const row = host?.peer(lower(peer));
  if (!row || !host!.approved(row)) return undefined;
  const value = savedPairingIncarnation(row);
  return value && valid(value) ? value : undefined;
}

function retiredFor(current: Ledger, peer: string): string[] {
  return [...(current.retired[ALL] ?? []), ...(current.retired[lower(peer)] ?? [])];
}

/** Whether that incarnation of the peer's pairing has ended, as far as the ledger can tell. Bounded history fails closed. */
function incarnationEnded(current: Ledger, peer: string, incarnation: string): boolean {
  const sealed = current.sealed?.[lower(peer)];
  return sealed !== undefined && sealed !== incarnation || retiredFor(current, peer).includes(incarnation);
}

/** Every peer named by a record, other than this computer. */
export function remotePeers(machines: Iterable<string | undefined>): string[] {
  const self = host?.self();
  return [...new Set([...machines].filter((m): m is string => !!m).map(lower))].filter((m) => m !== self);
}

/**
 * Bind records made just now to their peers' current pairings. Called inside the
 * record store's own update, before it saves: if this can't be written, the
 * update fails and the record is not created.
 */
export function bindCreatedRecords(store: BindingStore, created: ReadonlyArray<{ key: string; peers: readonly string[] }>, options: { keepExisting?: boolean } = {}): void {
  if (!host || created.length === 0 || created.every((record) => record.peers.length === 0)) return;
  const current = writable();
  const bindings = { ...current.bindings };
  let changed = false;
  for (const record of created) for (const peer of record.peers) {
    const value = currentIncarnation(peer) ?? UNBOUND;
    const key = entryKey(store, record.key, peer);
    // `keepExisting`: a record added again keeps the binding it had, so re-adding never turns it back on.
    if (bindings[key] === value || options.keepExisting && bindings[key] !== undefined) continue;
    bindings[key] = value; changed = true;
  }
  if (changed) write({ ...current, bindings });
}

export type BindingState = 'active' | 'inactive';

/** Whether the ledger holds a binding for the record with every named peer, active or not. Unreadable reads as bound. */
export function recordBound(store: BindingStore, key: string, peers: readonly string[]): boolean {
  if (!host) return false;
  const current = read();
  return current === 'unreadable' || peers.every((peer) => current.bindings[entryKey(store, key, peer)] !== undefined);
}

/** Whether a record may act for that peer now. */
export function bindingState(store: BindingStore, key: string, peer: string): BindingState {
  if (!host) return 'active';
  const current = read();
  if (current === 'unreadable') return 'inactive';
  const now = currentIncarnation(peer);
  if (!now) return 'inactive';
  // A restored backup can bring back an ended pairing: nothing acts under it.
  if (incarnationEnded(current, peer, now)) return 'inactive';
  const bound = current.bindings[entryKey(store, key, peer)];
  if (bound !== undefined) return bound === now ? 'active' : 'inactive';
  return retiredFor(current, peer).length === 0 && current.sealed?.[lower(peer)] === undefined ? 'active' : 'inactive';
}

/** Every named peer active. A record naming no other computer is always active. */
export function recordActive(store: BindingStore, key: string, peers: readonly string[]): boolean {
  return peers.every((peer) => bindingState(store, key, peer) === 'active');
}

/**
 * Captures the pairing with a computer as it is now, for admitted work that
 * awaits: `current()` is false once that pairing ends or is replaced, even if
 * a new one with the same computer is approved meanwhile. This computer, and
 * an unconfigured ledger, always read as current.
 */
export function capturePairing(peer: string): () => boolean {
  if (!host || lower(peer) === host.self()) return () => true;
  const at = currentIncarnation(peer);
  return () => {
    if (!at || currentIncarnation(peer) !== at) return false;
    const current = read();
    return current !== 'unreadable' && !incarnationEnded(current, peer, at);
  };
}

/**
 * The person turned an inactive record back on: bind it to each peer's pairing
 * as it is now. Refused when a peer has no approved saved pairing.
 * Callers must have checked that a person in a local window asked.
 */
export function rebindRecord(store: BindingStore, key: string, peers: readonly string[], options: { wherePaired?: boolean } = {}): void {
  if (!host) return;
  const current = writable();
  const bindings = { ...current.bindings };
  for (const peer of peers) {
    const value = currentIncarnation(peer);
    if (!value || incarnationEnded(current, peer, value)) {
      // `wherePaired`: a computer not paired now keeps its old binding, so that half stays off.
      if (options.wherePaired) continue;
      throw new PairingNotCurrentError();
    }
    bindings[entryKey(store, key, peer)] = value;
  }
  write({ ...current, bindings });
}

/**
 * Switch records off without deleting them, for a computer that left in a way that
 * doesn't end the pairing (it left the network but stays paired). Only a person's
 * {@link rebindRecord} turns them on again.
 */
export function switchOffRecords(store: BindingStore, records: ReadonlyArray<{ key: string; peers: readonly string[] }>, options: { keepExisting?: boolean } = {}): void {
  if (!host || records.length === 0) return;
  const current = writable();
  const bindings = { ...current.bindings };
  let changed = false;
  for (const record of records) for (const peer of record.peers) {
    const key = entryKey(store, record.key, peer);
    // `keepExisting`: an existing binding is evidence of the pairing it was made under; keep it.
    if (bindings[key] === UNBOUND || options.keepExisting && bindings[key] !== undefined) continue;
    bindings[key] = UNBOUND; changed = true;
  }
  if (changed) write({ ...current, bindings });
}

export interface EndedPairing { fingerprint: string; incarnation: string }

/**
 * The peer file is about to change. Every saved pairing that ends (its row goes,
 * or its incarnation changes) is written to the ledger first. If that can't be
 * written, this throws and the caller must not change the peer file: an ended
 * pairing is never only remembered in memory. While the ledger can't be read
 * (tried again first), the ending is written to a small side file merged into
 * every later read; if that fails too, this throws. Returns what ended, for
 * {@link announceEndedPairings} once the peer file has changed.
 */
export function retireEndedPairings(before: readonly AnnexPeer[], after: readonly AnnexPeer[]): EndedPairing[] {
  if (!host) return [];
  const fingerprints = (rows: readonly AnnexPeer[]) => new Map(rows.filter((p) => typeof p.fingerprint === 'string').map((p) => [lower(p.fingerprint), savedPairingIncarnation(p) ?? '']));
  const prior = fingerprints(before), next = fingerprints(after);
  const ended: EndedPairing[] = [];
  for (const peer of before) {
    if (typeof peer.fingerprint !== 'string') continue;
    const incarnation = savedPairingIncarnation(peer) ?? '';
    if (next.get(lower(peer.fingerprint)) !== incarnation) ended.push({ fingerprint: peer.fingerprint, incarnation });
  }
  const current = readForRetirement();
  if (current === 'unreadable') {
    // Recorded aside, so a later readable ledger can't bring back what was bound to these pairings.
    try { recordEndedAside(ended.map(({ fingerprint, incarnation }) => ({ peer: lower(fingerprint), incarnation }))); }
    catch (error) {
      // telemetry-exempt: rethrown, so the peer file keeps the pairing; the log says why
      appLog('core:annex', 'error', 'An ended pairing could not be recorded, so the computer list was not changed');
      throw error;
    }
    return ended;
  }
  const retired = { ...current.retired };
  const sealed = { ...current.sealed };
  for (const { fingerprint, incarnation } of ended) {
    const fp = lower(fingerprint);
    const list = [...new Set([...(retired[fp] ?? []), incarnation])];
    if (list.length > RETIRED_PER_PEER) sealed[fp] = next.get(fp) ?? '';
    retired[fp] = list.slice(-RETIRED_PER_PEER);
  }
  // A sealed peer paired anew: that pairing is the one that may act.
  for (const [fp, incarnation] of next) if (sealed[fp] !== undefined && prior.get(fp) !== incarnation) sealed[fp] = incarnation;
  const changed = ended.length > 0 || JSON.stringify(sealed) !== JSON.stringify(current.sealed ?? {});
  if (!changed) return ended;
  try {
    write({ ...current, retired, ...(Object.keys(sealed).length > 0 && { sealed }) });
  } catch (error) {
    // telemetry-exempt: rethrown, so the peer file keeps the pairing; the log says why
    appLog('core:annex', 'error', 'An ended pairing could not be recorded, so the computer list was not changed');
    throw error;
  }
  return ended;
}

/** After the peer file changed: tell listeners which pairings ended, so they cut what was admitted under them. */
export function announceEndedPairings(ended: readonly EndedPairing[]): void {
  for (const pairing of ended) for (const listener of [...listeners]) {
    try { listener(pairing); }
    catch { /* telemetry-exempt: one listener failing must not stop the others */ }
  }
}

/**
 * What listeners are told after the peer file was reset without a readable copy: every
 * pairing before then ended, and none can be named. Only Reset Annex sends it, once, after
 * the peer file was replaced.
 *
 * Any listener that reads the payload must handle it, by identity (`ended === EVERY_PAIRING`):
 * - it is not a computer or any network identity: never look it up, connect to it or end
 *   sockets, shells or calls by its fingerprint;
 * - it is not a wildcard: it never stands for "each peer" in a match;
 * - it is never serialised, stored or sent to another computer;
 * - it grants and proves nothing: no authority is ever read from it.
 * Its fingerprint is {@link ALL}, the key the ledger already reserves for "every peer". Match it
 * by identity only, never by that string: a named ending always carries a saved row's own
 * fingerprint, so even a row saved with that string is a named ending and is handled as one.
 */
export const EVERY_PAIRING: EndedPairing = Object.freeze({ fingerprint: ALL, incarnation: '' });

/** The peer file is about to be reset without a readable copy: every pairing before now has ended. Throws, like {@link retireEndedPairings}, if that can't be written. */
export function retireAllPairings(): void {
  if (!host) return;
  const current = readForRetirement();
  if (current === 'unreadable') { recordEndedAside([{ peer: ALL, incarnation: '' }]); return; }
  write({ ...current, retired: { ...current.retired, [ALL]: [''] } });
}

/** Told after a saved pairing ended and the peer file changed, with the incarnation that ended. */
export function onPairingRetired(listener: (ended: EndedPairing) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Production wiring: the saved peer file and this computer's identity. */
export function defaultPairingBindingHost(deps: { listPeers(): AnnexPeer[]; approved(peer: AnnexPeer): boolean; self(): string | undefined; ephemeral(): boolean }): PairingBindingHost {
  return {
    peer: (fingerprint) => deps.listPeers().find((p) => typeof p.fingerprint === 'string' && lower(p.fingerprint) === fingerprint),
    approved: deps.approved,
    self: () => { const value = deps.self(); return value ? lower(value) : undefined; },
    file: () => deps.ephemeral() ? undefined : path.join(app.getPath('userData'), PAIRING_BINDINGS_FILE),
  };
}

export function _resetPairingBindingsForTesting(): void { host = undefined; ledger = undefined; listeners.clear(); MAX_BYTES = 32 * 1024 * 1024; }
export function _setPairingBindingsLimitForTesting(bytes: number): void { MAX_BYTES = bytes; }
