/**
 * The lead record and its outbox against the real settings store: a write that
 * fails is rolled back, so doing it again writes it (#5063).
 */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'DESK' }) }));
vi.mock('./annex-settings', () => ({ getSettings: () => ({ alias: 'Desk' }) }));
vi.mock('./annex-peers', () => ({ listPeers: () => [{ fingerprint: 'LAPTOP', alias: 'Laptop', role: 'member', kind: 'desktop' }], peerNeedsPairing: () => false }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: () => undefined }));
vi.mock('./dispatcher/dispatcher-service', () => ({ isDispatcherEnabled: () => true, onDispatcherChanged: () => () => {} }));
vi.mock('./annex-device-signal', () => ({ onDevicesChanged: () => () => {}, onDevicePresenceChanged: () => () => {} }));
vi.mock('./annex-network-membership', () => ({ currentView: () => ({ members: [], removals: [] }), ownPairing: () => undefined, onMembershipChanged: () => () => {} }));
vi.mock('./pairing-bindings', () => ({
  bindCreatedRecords: () => {}, capturePairing: () => () => true, rebindRecord: () => {}, recordActive: () => true, remotePeers: () => [],
}));

import { appLog } from './log-service';
import { resetAllSettingsStoresForTests } from './settings-store';
import { chooseLead, followLeadAgain, takeBackFromLead } from './dispatcher-federation-lead';
import { leadOutboxState, queueForLead } from './dispatcher-lead-outbox';

const file = (name: string) => path.join(app.getPath('userData'), name);
const LEAD = 'dispatcher-lead.json';
const OUTBOX = 'dispatcher-lead-outbox.json';
const saved = (name: string) => JSON.parse(fs.readFileSync(file(name), 'utf-8'));

/** The next write of this file fails as a full disk would. */
function failNextWrite(name: string): void {
  const rename = fs.promises.rename.bind(fs.promises);
  const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
    if (path.basename(String(to)) !== name) return rename(from, to);
    spy.mockRestore();
    throw Object.assign(new Error(`ENOSPC: no space left, rename '${String(to)}'`), { code: 'ENOSPC' });
  });
}

const forget = () => {
  resetAllSettingsStoresForTests();
  for (const name of [LEAD, OUTBOX]) fs.rmSync(file(name), { force: true });
};

beforeEach(() => {
  vi.mocked(appLog).mockClear();
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  forget();
});
afterEach(() => {
  vi.restoreAllMocks();
  forget();
});

describe('a failed save of the lead Dispatcher (#5063)', () => {
  it('writes a lead choice when it is made again', async () => {
    failNextWrite(LEAD);
    await expect(chooseLead('laptop')).rejects.toThrow('ENOSPC');
    await chooseLead('laptop');
    expect(saved(LEAD).record).toMatchObject({ lead: 'laptop', rev: 1 });
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'warn', 'Could not save the lead Dispatcher', { meta: { operation: 'choose', code: 'ENOSPC' } });
  });

  it('writes Follow again when it is asked again', async () => {
    await chooseLead('laptop');
    await takeBackFromLead();
    failNextWrite(LEAD);
    await expect(followLeadAgain()).rejects.toThrow('ENOSPC');
    expect(saved(LEAD).tookBack).toBeDefined();
    await followLeadAgain();
    expect(saved(LEAD).tookBack).toBeUndefined();
  });

  it('says when a choice or Follow again changes nothing', async () => {
    await chooseLead('laptop');
    await chooseLead('laptop');
    await followLeadAgain();
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'debug', 'Lead Dispatcher choice unchanged', { meta: { rev: 1 } });
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'debug', 'Follow again unchanged: not taken back', { meta: { rev: 1 } });
  });

  it('keeps one message when Send later fails and is pressed again', async () => {
    failNextWrite(OUTBOX);
    await expect(queueForLead('laptop', 'private words')).rejects.toThrow('ENOSPC');
    expect(leadOutboxState('laptop').waiting).toBe(0);
    const { id } = await queueForLead('laptop', 'private words');
    expect(saved(OUTBOX).items).toEqual([expect.objectContaining({ id, text: 'private words' })]);
    expect(leadOutboxState('laptop').waiting).toBe(1);
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'warn', 'Could not save the lead Dispatcher outbox',
      { meta: { operation: 'queue', code: 'ENOSPC', ids: [expect.any(String)] } });
    expect(appLog).toHaveBeenCalledWith('core:dispatcher', 'info', 'Message kept for the lead Dispatcher', { meta: { id } });
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).not.toContain('private words');
  });
});
