import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import contract from '../../../test/fixtures/annex-mobile/client-info-v1.json';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/annex-mixed-version-test' } }));
vi.mock('ws', () => ({ WebSocket: { OPEN: 1, CLOSED: 3 }, WebSocketServer: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-tls', () => ({ extractPeerFingerprint: vi.fn(), extractPeerCertificateFingerprint: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));

import * as control from './annex-control';
import { CONTROL_CLOSE_VERSION, CONTROL_FEATURES } from '../../shared/annex-control-protocol';

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  send(data: string, callback?: () => void) { this.sent.push(JSON.parse(data)); callback?.(); }
  closeCode?: number;
  close(code?: number) { this.closeCode = code; this.readyState = 3; this.emit('close'); }
  terminate() { this.close(); }
  ping() {}
  deliver(frame: unknown) { this.emit('message', Buffer.from(JSON.stringify(frame)), false); }
}

afterEach(() => control.resetControlForTests());

// These are synthetic feature profiles, not an old desktop binary. The fixture's
// desktop build is metadata only; the control envelope stays v1 in every row.
describe('#4012 hello intersection with legacy and current feature profiles', () => {
  const legacy = ['request', 'subscribe', 'ws-control', 'bulk'];
  for (const direction of ['in', 'out'] as const) {
    it.each([
      { name: 'legacy remote', local: [...CONTROL_FEATURES], remote: legacy },
      { name: 'legacy local', local: legacy, remote: [...CONTROL_FEATURES] },
      { name: 'current both', local: [...CONTROL_FEATURES], remote: [...CONTROL_FEATURES] },
    ])(`${direction}: $name sends snapshot ranges only after mutual feature agreement`, ({ local, remote }) => {
      const ws = new Socket();
      const fingerprint = 'aa:bb:cc:dd';
      control.setInboundAuthority({ accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }), stillAllowed: () => true });
      control._setAcceptedFeaturesForTesting(local);
      control._attachForTesting(ws as never, fingerprint, 'AA:BB:CC:DD', direction);
      const intersection = remote.filter((feature) => local.includes(feature));
      if (direction === 'out') control._sendHelloForTesting(fingerprint, local);
      else expect(ws.sent).toEqual([]);
      ws.deliver({ v: 1, type: 'hello', features: direction === 'in' ? [...remote, 'unknown-future-feature'] : intersection,
        client: contract.json.capabilities.client });
      const hello = ws.sent.find((frame) => frame.type === 'hello');
      expect(hello).toMatchObject({ v: 1, features: direction === 'in' ? intersection : local });
      expect(control.getLiveStatusLinks()[0].negotiatedFeatures).toEqual(intersection);
      if (direction === 'in') {
        const sub = control.subscribe(fingerprint, { onFrame: vi.fn(), onEnd: vi.fn() }, { min: 2, max: 2 });
        const frame = ws.sent.find((item) => item.type === 'subscribe');
        expect(frame).toMatchObject({ v: 1, type: 'subscribe', id: sub.id });
        if (intersection.includes('snapshot-versions')) expect(frame?.snapshotVersions).toEqual({ min: 2, max: 2 });
        else expect(frame).not.toHaveProperty('snapshotVersions');
        sub.close();
      }
      expect(ws.readyState).toBe(1);
    });
  }
});

describe('#5526 capability features follow the current connection', () => {
  const features = ['replicated-sets-v1', 'group-remote-create-v1'] as const;
  const older = CONTROL_FEATURES.filter((feature) => !features.some((added) => added === feature));
  const fingerprint = 'aa:bb:cc:dd';
  const agreed = () => features.map((feature) => control.peerAgreedFeature(fingerprint, feature));
  for (const direction of ['in', 'out'] as const) {
    it.each([
      { name: 'downgrade', first: [...CONTROL_FEATURES], second: older },
      { name: 'upgrade', first: older, second: [...CONTROL_FEATURES] },
    ])(`${direction}: a reconnect after a peer $name uses only the new hello`, ({ first, second }) => {
      const connect = (offered: string[]) => {
        const ws = new Socket();
        control._attachForTesting(ws as never, fingerprint, 'PIN', direction);
        expect(agreed()).toEqual([false, false]);
        if (direction === 'out') control._sendHelloForTesting(fingerprint);
        ws.deliver({ v: 1, type: 'hello', features: offered });
        expect(ws.readyState).toBe(1);
        return ws;
      };
      const has = (offered: string[]) => features.map((feature) => offered.includes(feature));
      control.setInboundAuthority({ accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }), stillAllowed: () => true });
      const ws = connect(first);
      expect(agreed()).toEqual(has(first));
      ws.close();
      expect(agreed()).toEqual([false, false]);
      connect(second);
      expect(agreed()).toEqual(has(second));
    });
  }
});

describe.each(['group-change-events-v1', 'import-change-events-v1'] as const)('#5470 %s follows the current connection', (feature) => {
  const older = CONTROL_FEATURES.filter((name) => name !== feature);
  const fingerprint = 'aa:bb:cc:dd';
  for (const direction of ['in', 'out'] as const) {
    it(`${direction}: an older peer connects as before and never agrees; the same peer, updated, does`, () => {
      control.setInboundAuthority({ accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }), stillAllowed: () => true });
      const connect = (offered: string[]) => {
        const ws = new Socket();
        control._attachForTesting(ws as never, fingerprint, 'PIN', direction);
        if (direction === 'out') control._sendHelloForTesting(fingerprint);
        ws.deliver({ v: 1, type: 'hello', features: offered });
        expect(ws.readyState).toBe(1);
        return ws;
      };
      const ws = connect(older);
      expect(control.peerAgreedFeature(fingerprint, feature)).toBe(false);
      expect(control.getLiveStatusLinks()[0].negotiatedFeatures).toEqual(older);
      ws.close();
      const updated = connect([...CONTROL_FEATURES]);
      expect(control.peerAgreedFeature(fingerprint, feature)).toBe(true);
      updated.close();
      expect(control.peerAgreedFeature(fingerprint, feature)).toBe(false);
    });
  }
});

// Range profiles are synthetic; all frames still use control transport v1.
describe('#5475 contract-range overlap and legacy fallback', () => {
  beforeEach(() => control.setInboundAuthority({
    accept: () => ({ ok: false, status: 401, error: 'unauthorized', message: '' }),
    stillAllowed: () => true,
  }));
  for (const direction of ['in', 'out'] as const) {
    it.each([
      { name: 'current to legacy', local: { min: 1, max: 1 }, remote: undefined, expected: null },
      { name: 'equal current', local: { min: 1, max: 1 }, remote: { min: 1, max: 1 }, expected: 1 },
      { name: 'previous range', local: { min: 1, max: 2 }, remote: { min: 1, max: 1 }, expected: 1 },
      { name: 'previous range reversed', local: { min: 1, max: 1 }, remote: { min: 1, max: 2 }, expected: 1 },
      { name: 'next range', local: { min: 1, max: 2 }, remote: { min: 2, max: 3 }, expected: 2 },
      { name: 'next range reversed', local: { min: 2, max: 3 }, remote: { min: 1, max: 2 }, expected: 2 },
    ])(`${direction}: $name connects and preserves legacy features`, ({ local, remote, expected }) => {
      const ws = new Socket(), fingerprint = 'range-peer';
      control._setContractRangeForTesting(local);
      control._attachForTesting(ws as never, fingerprint, 'PIN', direction);
      expect(control.getNegotiatedContractVersion(fingerprint)).toBeNull();
      if (direction === 'out') control._sendHelloForTesting(fingerprint);
      ws.deliver({ v: 1, type: 'hello', features: ['request', 'subscribe'], ...(remote && { contractRange: remote }) });
      expect(ws.readyState).toBe(1);
      expect(control.getNegotiatedContractVersion(fingerprint)).toBe(expected);
      expect(control.getLiveStatusLinks()[0]).toMatchObject({
        controlReady: true, negotiatedFeatures: ['request', 'subscribe'], negotiatedContractVersion: expected,
      });
      expect(control.peerAgreedFeature(fingerprint, 'request')).toBe(true);
      expect(ws.sent.find(frame => frame.type === 'hello')).toMatchObject({ v: 1, contractRange: local });
      ws.close();
      expect(control.getNegotiatedContractVersion(fingerprint)).toBeNull();
      expect(control.getLiveStatusLinks()).toEqual([]);
    });
    it.each([
      { local: { min: 1, max: 1 }, remote: { min: 3, max: 3 } },
      { local: { min: 3, max: 3 }, remote: { min: 1, max: 1 } },
    ])(`${direction}: closes disjoint ranges with 4426`, ({ local, remote }) => {
      const ws = new Socket(), fingerprint = 'disjoint-peer';
      control._setContractRangeForTesting(local);
      control._attachForTesting(ws as never, fingerprint, 'PIN', direction);
      if (direction === 'out') control._sendHelloForTesting(fingerprint);
      ws.deliver({ v: 1, type: 'hello', features: ['request'], contractRange: remote });
      expect(ws.closeCode).toBe(CONTROL_CLOSE_VERSION);
      expect(ws.closeCode).toBe(4426);
      expect(control.getNegotiatedContractVersion(fingerprint)).toBeNull();
      expect(control.getLiveStatusLinks()).toEqual([]);
    });
    it(`${direction}: a reconnect to legacy forgets the previous range`, () => {
      const ws = new Socket(), fingerprint = 'reconnect-peer';
      control._attachForTesting(ws as never, fingerprint, 'PIN', direction);
      if (direction === 'out') control._sendHelloForTesting(fingerprint);
      ws.deliver({ v: 1, type: 'hello', features: ['request'], contractRange: { min: 1, max: 1 } });
      expect(control.getNegotiatedContractVersion(fingerprint)).toBe(1);
      ws.close();
      const legacy = new Socket();
      control._attachForTesting(legacy as never, fingerprint, 'PIN', direction);
      if (direction === 'out') control._sendHelloForTesting(fingerprint);
      legacy.deliver({ v: 1, type: 'hello', features: ['request'] });
      expect(legacy.readyState).toBe(1);
      expect(control.getNegotiatedContractVersion(fingerprint)).toBeNull();
    });
  }
});
