import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';

const SELF = Array(16).fill('aa').join(':');
const OTHER = Array(16).fill('bb').join(':');
const state = vi.hoisted(() => ({ base: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.base } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: Array(16).fill('AA').join(':') }) }));

import { freshSavedPairing } from './annex-pairing-incarnation';
import * as pairingBindings from './pairing-bindings';
import { _resetPairingBindingsForTesting, announceEndedPairings, configurePairingBindings, EVERY_PAIRING, PairingNotCurrentError, retireAllPairings, retireEndedPairings } from './pairing-bindings';
import {
  _resetProjectLinksStoreForTesting, changeProjectLinks, changeProjectLinksFromController, hydrateProjectLinks, inspectSharedHandoffProjectsLinked, projectLinksStore, sharedHandoffProjectsLinked,
} from './project-links-store';
import { resetAllSettingsStoresForTests } from './settings-store';
import { withSettingsSurface } from './settings-audit';
import { projectLinkPairKey, type ProjectLinkRecord } from '../../shared/project-links';

let peers: AnnexPeer[] = [];
let failWrites = false;
const studio = () => freshSavedPairing({ fingerprint: OTHER.toUpperCase(), publicKey: 'k', alias: 'Studio', pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 't' } as AnnexPeer);
const setPeers = (next: AnnexPeer[]) => { const ended = retireEndedPairings(peers, next); peers = next; announceEndedPairings(ended); };
const pairAgain = () => setPeers([studio()]);
const theirs = `remote||${OTHER}||app`;
const linkOp = { type: 'link', a: 'mine', b: theirs };

function configure(): void {
  configurePairingBindings({
    peer: (fingerprint) => peers.find((p) => p.fingerprint.toLowerCase() === fingerprint),
    approved: () => true,
    self: () => SELF,
    file: () => { if (failWrites) throw new Error('disk full'); return path.join(state.base, 'pairing-bindings.json'); },
  });
}

beforeEach(async () => {
  state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'project-links-bindings-'));
  resetAllSettingsStoresForTests();
  _resetProjectLinksStoreForTesting();
  peers = [studio()];
  failWrites = false;
  configure();
  await hydrateProjectLinks();
});
afterEach(() => {
  vi.restoreAllMocks();
  _resetPairingBindingsForTesting();
  removeTestTempDirSync(state.base);
});

const asPerson = (op: unknown) => withSettingsSurface('ui', undefined, () => changeProjectLinks(op));
const linkedHere = () => sharedHandoffProjectsLinked('mine', OTHER, 'app', false);

describe('project links made under a pairing that has since ended', () => {
  it('stop grouping, sharing and admitting handoffs, and stay saved and shown', async () => {
    await asPerson(linkOp);
    expect(linkedHere()).toBe(true);
    expect(projectLinksStore().groups()).toHaveLength(1);
    const saved = projectLinksStore().records();

    pairAgain();
    expect(linkedHere()).toBe(false);
    expect(inspectSharedHandoffProjectsLinked('mine', OTHER, 'app', false)).toBe(false);
    expect(projectLinksStore().groups()).toEqual([]);
    expect(projectLinksStore().publishable()).toEqual([]);
    expect(projectLinksStore().page()).toEqual({ records: [] });
    const view = projectLinksStore().view();
    expect(view.links).toEqual([]);
    expect(view.inactive).toEqual([['mine', theirs].sort()]);
    // Nothing deleted or rewritten.
    expect(projectLinksStore().records()).toEqual(saved);
  });

  it('a newer copy from the computer paired again merges but does not act; a link it makes new does', async () => {
    await asPerson(linkOp);
    pairAgain();
    const [record] = projectLinksStore().records();
    await projectLinksStore().merge([{ ...record, at: record.at + 10 }], OTHER);
    expect(projectLinksStore().records()[0].at).toBe(record.at + 10);
    expect(linkedHere()).toBe(false);

    const fresh: ProjectLinkRecord = { projects: [{ machine: SELF, projectId: 'other-mine' }, { machine: OTHER, projectId: 'other-app' }].sort((a, b) => a.machine < b.machine ? -1 : 1) as ProjectLinkRecord['projects'], linked: true, at: record.at + 20, by: OTHER };
    await projectLinksStore().merge([fresh], OTHER);
    expect(sharedHandoffProjectsLinked('other-mine', OTHER, 'other-app', false)).toBe(true);
  });

  it('only a person in this computer\'s window turns one back on, by linking again', async () => {
    await asPerson(linkOp);
    pairAgain();
    // An agent's link (the MCP path) never binds an old pair to the new pairing.
    await projectLinksStore().apply(linkOp, undefined, false);
    expect(linkedHere()).toBe(false);
    for (const [surface, actor] of [['mobile', 'phone'], ['annex_desktop', OTHER], ['dispatcher', undefined], ['system', undefined]] as const) {
      await expect(withSettingsSurface(surface, actor, () => changeProjectLinks(linkOp))).rejects.toThrow('Only the person');
    }
    expect(linkedHere()).toBe(false);
    await asPerson(linkOp);
    expect(linkedHere()).toBe(true);
    expect(projectLinksStore().view().inactive).toBeUndefined();
  });

  it('Keep separate from an ended pairing still keeps the pair apart', async () => {
    await asPerson({ type: 'keepSeparate', a: 'mine', b: theirs });
    pairAgain();
    expect(projectLinksStore().records().filter((r) => !r.linked)).toHaveLength(1);
    expect(projectLinksStore().publishable().filter((r) => !r.linked)).toHaveLength(1);
  });

  it('a link that cannot be bound is not saved', async () => {
    failWrites = true;
    await expect(asPerson(linkOp)).rejects.toThrow('disk full');
    expect(projectLinksStore().records()).toEqual([]);
  });

  it('pages past links it keeps to itself without ending early', async () => {
    const first: ProjectLinkRecord[] = [];
    for (let i = 0; i < 205; i++) first.push({ projects: [{ machine: SELF, projectId: `a${String(i).padStart(3, '0')}` }, { machine: OTHER, projectId: `b${String(i).padStart(3, '0')}` }].sort((a, b) => a.machine < b.machine ? -1 : 1) as ProjectLinkRecord['projects'], linked: true, at: 1, by: SELF });
    await projectLinksStore().merge(first, OTHER);
    pairAgain();
    const later: ProjectLinkRecord = { projects: [{ machine: SELF, projectId: 'z' }, { machine: OTHER, projectId: 'z' }].sort((a, b) => a.machine < b.machine ? -1 : 1) as ProjectLinkRecord['projects'], linked: true, at: 2, by: OTHER };
    await projectLinksStore().merge([later], OTHER);
    expect(projectLinksStore().page()).toEqual({ records: [later] });
    expect(projectLinkPairKey(...later.projects) > projectLinkPairKey(...first[204].projects)).toBe(true);
  });
});

describe('project links saved before bindings existed', () => {
  it('keep working until that pairing ends, and are never bound from the new one', async () => {
    _resetPairingBindingsForTesting();
    await asPerson(linkOp);
    configure();
    expect(linkedHere()).toBe(true);
    pairAgain();
    expect(linkedHere()).toBe(false);
  });
});

describe('when a pairing ends or is missing', () => {
  it('tells windows to read the links again, without changing any record', async () => {
    await asPerson(linkOp);
    const saved = projectLinksStore().records();
    const changes: unknown[] = [];
    const off = projectLinksStore().onChange((change) => changes.push(change));
    try {
      pairAgain();
      expect(changes).toEqual([{ recordsChanged: false }]);
      expect(projectLinksStore().records()).toEqual(saved);
    } finally { off(); }
  });

  it('tells windows to read the links again when every pairing ended without names (Reset Annex)', async () => {
    await asPerson(linkOp);
    const saved = projectLinksStore().records();
    const changes: unknown[] = [];
    const off = projectLinksStore().onChange((change) => changes.push(change));
    try {
      retireAllPairings(); peers = [];
      announceEndedPairings([EVERY_PAIRING]);
      expect(changes).toEqual([{ recordsChanged: false }]);
      expect(projectLinksStore().records()).toEqual(saved);
    } finally { off(); }
  });

  it('refuses Link again while the computer is not paired, and saves nothing', async () => {
    await asPerson(linkOp);
    setPeers([]);
    const saved = projectLinksStore().records();
    const ledger = fs.readFileSync(path.join(state.base, 'pairing-bindings.json'), 'utf8');
    await expect(asPerson(linkOp)).rejects.toThrow('isn’t paired now');
    expect(projectLinksStore().records()).toEqual(saved);
    _resetProjectLinksStoreForTesting();
    expect(projectLinksStore().records()).toEqual(saved);
    expect(fs.readFileSync(path.join(state.base, 'pairing-bindings.json'), 'utf8')).toBe(ledger);
  });
});

describe('classifying a refused relink without reading its wording (#4524)', () => {
  async function inactiveLink() {
    await asPerson(linkOp);
    pairAgain();
    const store = projectLinksStore();
    const records = store.records(), view = store.view();
    const files = ['pairing-bindings.json', 'network-project-links.json'].map((name) => path.join(state.base, name));
    const saved = files.map((file) => fs.readFileSync(file, 'utf8'));
    const changed = vi.fn();
    const off = store.onChange(changed);
    return {
      off,
      expectUnchanged: () => {
        expect(store.records()).toEqual(records);
        expect(store.view()).toEqual(view);
        expect(files.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(saved);
        expect(changed).not.toHaveBeenCalled();
        expect(linkedHere()).toBe(false);
        _resetProjectLinksStoreForTesting();
        expect(projectLinksStore().records()).toEqual(records);
      },
    };
  }

  it.each(['ui', 'annex_desktop', 'mobile'] as const)('keeps the exact public refusal for a reworded typed outcome on %s', async (surface) => {
    const f = await inactiveLink();
    const refusal = new PairingNotCurrentError('A reworded synthetic pairing refusal.');
    const rebind = vi.spyOn(pairingBindings, 'rebindRecord').mockImplementationOnce(() => { throw refusal; });
    try {
      const result = surface === 'ui' ? asPerson(linkOp)
        : withSettingsSurface(surface, OTHER, () => changeProjectLinksFromController(linkOp, () => true));
      await expect(result).rejects.toMatchObject({
        name: 'Error',
        message: 'A computer in this link isn’t paired now. Pair it again, then link these projects again.',
      });
      // The unchanged Annex reader maps this exact fixed message to 409 peer_not_paired.
      expect(rebind).toHaveBeenCalledExactlyOnceWith('project-link', expect.any(String), [OTHER]);
      f.expectUnchanged();
    } finally { f.off(); }
  });

  it.each([
    { label: 'ordinary same-text Error', error: new Error('pairing_not_current') },
    { label: 'unrelated disk Error', error: new Error('disk failed') },
    { label: 'forged Error name and code', error: Object.assign(new Error('pairing_not_current'), { name: 'PairingNotCurrentError', code: 'pairing_not_current' }) },
    { label: 'non-Error object', error: { name: 'PairingNotCurrentError', code: 'pairing_not_current', message: 'pairing_not_current' } },
    { label: 'non-Error string', error: 'pairing_not_current' },
  ])('propagates $label by identity without changing anything', async ({ error }) => {
    const f = await inactiveLink();
    const rebind = vi.spyOn(pairingBindings, 'rebindRecord').mockImplementationOnce(() => { throw error; });
    try {
      await expect(asPerson(linkOp)).rejects.toBe(error);
      expect(rebind).toHaveBeenCalledTimes(1);
      f.expectUnchanged();
    } finally { f.off(); }
  });
});

describe('linking a group again that mixes new and earlier pairs', () => {
  it('refuses before writing anything when a computer in an earlier pair is not paired now', async () => {
    await asPerson(linkOp);
    setPeers([]);
    // A local project joins "mine" after that computer was removed: its pair with "theirs" doesn't exist yet.
    await asPerson({ type: 'link', a: 'mine', b: 'third' });
    const saved = projectLinksStore().records();
    expect(saved.some((r) => r.projects.some((p) => p.projectId === 'third') && r.projects.some((p) => p.projectId === 'app'))).toBe(false);
    const ledger = fs.readFileSync(path.join(state.base, 'pairing-bindings.json'), 'utf8');
    // Linking "mine" to "theirs" again: mine–theirs again, third–theirs new.
    await expect(asPerson(linkOp)).rejects.toThrow('isn’t paired now');
    expect(projectLinksStore().records()).toEqual(saved);
    expect(fs.readFileSync(path.join(state.base, 'pairing-bindings.json'), 'utf8')).toBe(ledger);
  });
});

describe('remote controller project links apply (#4675)', () => {
  it('applies project links from a verified paired controller and aborts without writing when revoked before commit', async () => {
    const res = await withSettingsSurface('annex_desktop', OTHER, () => changeProjectLinksFromController(linkOp, () => true));
    expect(res.committed).toBe(true);
    expect(res.view.links).toEqual([['mine', theirs].sort()]);
    expect(linkedHere()).toBe(true);

    // Non-controller surfaces are refused.
    for (const [surface, actor] of [['ui', undefined], ['mcp', 'dispatcher'], ['system', undefined]] as const) {
      await expect(withSettingsSurface(surface, actor, () => changeProjectLinksFromController({ type: 'unlink', a: 'mine' }, () => true)))
        .rejects.toThrow('Only a paired controller');
    }

    // Revoked precondition before commit writes nothing.
    const before = projectLinksStore().records();
    await expect(withSettingsSurface('annex_desktop', OTHER, () => changeProjectLinksFromController({ type: 'unlink', a: 'mine' }, () => false)))
      .rejects.toThrow('Project link pairing changed.');
    expect(projectLinksStore().records()).toEqual(before);
  });
});
