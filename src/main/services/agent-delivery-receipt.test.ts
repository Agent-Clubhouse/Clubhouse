import { describe, expect, it } from 'vitest';
import type { ChatSendReceipt } from '../../shared/chat';
import type { AnnexDeliveryReceipt } from '../../shared/annex-delivery';
import { fromChatSendReceipt, toChatSendReceipt, fromAnnexDeliveryReceipt,
  toAnnexDeliveryReceipt, toActionDelivery, toCardDelivery, toHelperDelivery } from './agent-delivery-receipt';

describe('delivery boundary shapes', () => {
  for (const delivery of ['prompt', 'steer', 'queued'] as const) {
    for (const extra of [{}, { nativeTurn: undefined }, { nativeTurn: { id: 'turn', completed: false } }, { nativeTurn: { id: 'turn', completed: true } }]) {
      it(`preserves chat ${delivery} optional evidence`, () => {
        const wire: ChatSendReceipt = { delivery, ...extra };
        expect(toChatSendReceipt(fromChatSendReceipt(wire))).toStrictEqual(wire);
      });
    }
  }
  for (const state of ['delivered', 'refused', 'retry_later', 'indeterminate'] as const) {
    for (const extra of [{}, { reason: undefined, receiptAt: undefined },
      { reason: 'failed' }, { reason: 'offline', receiptAt: '2026-12-21T00:00:00Z' }, { reason: 'busy' }]) {
      it(`preserves Annex ${state} optional diagnostics`, () => {
        const wire: AnnexDeliveryReceipt = { callId: 'call', state, ...extra };
        expect(toAnnexDeliveryReceipt(fromAnnexDeliveryReceipt(wire))).toStrictEqual(wire);
      });
    }
  }
  for (const status of ['delivered', 'not_running', 'stopping'] as const) {
    it(`preserves local ${status}`, () => {
      const receipt = { boundary: 'local', status } as const;
      expect(toHelperDelivery(receipt)).toBe(status);
      expect(toCardDelivery(receipt)).toBe(status);
      expect(toActionDelivery(receipt)).toBe(status);
    });
  }
  it('preserves action queue ownership', () => {
    expect(toActionDelivery({ boundary: 'local', status: 'queued' })).toBe('queued');
  });
});
