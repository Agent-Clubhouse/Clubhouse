/** Messages for the lead written under a pairing that has since ended: kept and shown, never sent on their own. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';

const files = vi.hoisted(() => new Map<string, unknown>());
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-store', () => ({
  createSettingsStore: <T>(file: string, defaults: T) => ({
    get: () => (files.get(file) as T | undefined) ?? defaults,
    save: async (value: T) => { files.set(file, structuredClone(value)); },
  }),
}));

import { freshSavedPairing } from './annex-pairing-incarnation';
import { _resetPairingBindingsForTesting, configurePairingBindings, retireEndedPairings } from './pairing-bindings';
import { withSettingsSurface } from './settings-audit';
import {
  _resetLeadOutboxForTesting, discardHeldLeadMessage, flushLeadOutbox, leadOutboxState, onLeadOutboxChanged, queueForLead, sendHeldLeadMessage, startLeadOutbox,
} from './dispatcher-lead-outbox';

const SELF = Array(16).fill('aa').join(':');
const LEAD = Array(16).fill('bb').join(':');
const laptop = () => freshSavedPairing({ fingerprint: LEAD.toUpperCase(), publicKey: 'k', alias: 'Laptop', pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as AnnexPeer);
let peer: AnnexPeer | undefined;
let connected = false;
let failWrites = false;
const sent: unknown[] = [];
const readOutbox = () => (files.get('dispatcher-lead-outbox.json') ?? { items: [] }) as { items: Array<{ text: string; unsent?: boolean; attemptEpoch?: string }> };

const pairAgain = () => { const next = laptop(); retireEndedPairings(peer ? [peer] : [], [next]); peer = next; };
const asPerson = <T>(run: () => Promise<T>) => withSettingsSurface('ui', undefined, run);

beforeEach(() => {
  files.clear(); sent.length = 0; connected = false; failWrites = false;
  peer = laptop();
  configurePairingBindings({ peer: (fp) => fp === LEAD ? peer : undefined, approved: () => true, self: () => SELF, file: () => { if (failWrites) throw new Error('disk full'); return undefined; } });
  _resetLeadOutboxForTesting();
  startLeadOutbox({
    connected: () => connected,
    dispatcherAgentId: () => 'lead-chat',
    chatSession: async () => ({ sessionId: 'sess', live: true }),
    epoch: async () => 'epoch-1',
    receipt: async () => null,
    send: async (_machine, command) => { sent.push(command.text); return { status: 'completed', result: { delivery: 'prompt' } }; },
    wake: async () => ({ status: 'completed', result: { started: true } }),
    onConnected: () => () => {},
  });
});
afterEach(() => { _resetPairingBindingsForTesting(); });

describe('a message for the lead written before its computer was paired again', () => {
  it('is kept and shown as held, and not sent even while connected', async () => {
    await queueForLead(LEAD, 'old words');
    pairAgain();
    connected = true;
    await flushLeadOutbox(LEAD);
    expect(sent).toEqual([]);
    const state = leadOutboxState(LEAD);
    expect(state.waiting).toBe(0);
    expect(state.held).toEqual([expect.objectContaining({ machine: LEAD, text: 'old words' })]);
    // Held messages don't expire on their own.
    expect(leadOutboxState(LEAD, Date.now() + 30 * 86_400_000).held).toHaveLength(1);
  });

  it('newer messages still go; the held one stays', async () => {
    await queueForLead(LEAD, 'old words');
    pairAgain();
    connected = true;
    await queueForLead(LEAD, 'new words');
    await vi.waitFor(() => expect(sent).toEqual(['new words']));
    expect(leadOutboxState(LEAD).held).toHaveLength(1);
  });

  it('only the person sends or discards it', async () => {
    await queueForLead(LEAD, 'old words');
    const [{ id }] = (pairAgain(), leadOutboxState(LEAD).held!);
    for (const [surface, actor] of [['mcp', 'agent'], ['mobile', 'phone'], ['annex_desktop', LEAD], ['dispatcher', undefined], ['ui', 'agent'], ['system', undefined]] as const) {
      await expect(withSettingsSurface(surface, actor, () => sendHeldLeadMessage(id))).rejects.toThrow('Only the person');
      await expect(withSettingsSurface(surface, actor, () => discardHeldLeadMessage(id))).rejects.toThrow('Only the person');
    }
    connected = true;
    await asPerson(() => sendHeldLeadMessage(id));
    await vi.waitFor(() => expect(sent).toEqual(['old words']));
  });

  it('discarding removes only that held message', async () => {
    await queueForLead(LEAD, 'old words');
    pairAgain();
    const [{ id }] = leadOutboxState(LEAD).held!;
    await asPerson(() => discardHeldLeadMessage(id));
    expect(leadOutboxState(LEAD).held).toBeUndefined();
  });

  it('a waiting message cannot be discarded as held', async () => {
    const { id } = await queueForLead(LEAD, 'current words');
    await expect(asPerson(() => discardHeldLeadMessage(id))).rejects.toThrow('not held');
  });

  it('is not queued if it cannot be bound', async () => {
    failWrites = true;
    await expect(queueForLead(LEAD, 'words')).rejects.toThrow('disk full');
    expect(leadOutboxState(LEAD).waiting).toBe(0);
  });

  it('a pairing that ends while the lead is being asked sends nothing', async () => {
    _resetLeadOutboxForTesting();
    startLeadOutbox({
      connected: () => connected,
      dispatcherAgentId: () => 'lead-chat',
      chatSession: async () => { pairAgain(); return { sessionId: 'sess', live: true }; },
      epoch: async () => 'epoch-1',
      receipt: async () => null,
      send: async (_machine, command) => { sent.push(command.text); return { status: 'completed', result: { delivery: 'prompt' } }; },
      wake: async () => ({ status: 'completed', result: { started: true } }),
      onConnected: () => () => {},
    });
    await queueForLead(LEAD, 'words');
    connected = true;
    await flushLeadOutbox(LEAD);
    expect(sent).toEqual([]);
    expect(leadOutboxState(LEAD).held).toHaveLength(1);
  });

  it('a pairing that ends while the attempt is being saved sends nothing and leaves the message unsent', async () => {
    _resetLeadOutboxForTesting();
    const woken: string[] = [];
    startLeadOutbox({
      connected: () => connected,
      dispatcherAgentId: () => 'lead-chat',
      chatSession: async () => ({ sessionId: 'sess', live: true }),
      epoch: async () => 'epoch-1',
      receipt: async () => null,
      send: async (_machine, command) => { sent.push(command.text); return { status: 'completed', result: { delivery: 'prompt' } }; },
      wake: async (_machine, _agent, text) => { woken.push(text); return { status: 'completed', result: { started: true } }; },
      onConnected: () => () => {},
    });
    await queueForLead(LEAD, 'words');
    let retired = false;
    // Same epoch and service throughout: only the pairing ends, inside the attempt-marker save.
    const off = onLeadOutboxChanged(() => {
      if (!retired && readOutbox().items.some((i) => i.attemptEpoch === 'epoch-1')) { retired = true; pairAgain(); }
    });
    try {
      connected = true;
      await flushLeadOutbox(LEAD);
    } finally { off(); }
    expect(retired).toBe(true);
    expect(sent).toEqual([]);
    expect(woken).toEqual([]);
    expect(leadOutboxState(LEAD).held).toEqual([expect.objectContaining({ text: 'words' })]);
    expect(readOutbox().items).toEqual([expect.objectContaining({ text: 'words', unsent: true })]);
    expect(readOutbox().items[0].attemptEpoch).toBeUndefined();
  });
});
