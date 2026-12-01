import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import contract from '../../../test/fixtures/annex-mobile/client-info-v1.json';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/annex-mixed-version-test' } }));
vi.mock('ws', () => ({ WebSocket: { OPEN: 1, CLOSED: 3 }, WebSocketServer: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-tls', () => ({ extractPeerFingerprint: vi.fn(), extractPeerCertificateFingerprint: vi.fn() }));
vi.mock('./annex-device-signal', () => ({ devicesChanged: vi.fn() }));

import * as control from './annex-control';
import { CONTROL_FEATURES } from '../../shared/annex-control-protocol';

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<Record<string, unknown>> = [];
  send(data: string, callback?: () => void) { this.sent.push(JSON.parse(data)); callback?.(); }
  close() { this.readyState = 3; this.emit('close'); }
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
