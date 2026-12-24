import { describe, expect, it, vi } from 'vitest';
import type { AnnexNetworkMemberListing, AnnexSettings } from '../../shared/types';
import {
  createAnnexSettingsParityHost,
  MAX_NETWORK_MEMBERS_PARITY,
  type AnnexSettingsParityDeps,
} from './annex-settings-parity';

function makeDeps(overrides: Partial<AnnexSettingsParityDeps> = {}): AnnexSettingsParityDeps {
  return {
    getSettings: vi.fn<() => AnnexSettings>(() => ({
      enableServer: true,
      enableClient: true,
      loopbackOnly: false,
      deviceName: 'Studio Mac',
      alias: 'Studio',
      icon: 'computer',
      color: 'indigo',
      autoReconnect: true,
      reachableAs: 'studio.tailnet.ts.net',
      networkEnabled: true,
      acceptHandoffs: true,
      statusDebug: false,
    })),
    listNetworkMembers: vi.fn<() => AnnexNetworkMemberListing[]>(() => [
      {
        fingerprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
        name: 'Laptop',
        kind: 'desktop',
        connected: true,
        memberCount: 2,
        lastHeard: '2026-12-06T00:00:00.000Z',
      },
    ]),
    assertPairingStoreWritable: vi.fn(),
    renameMember: vi.fn(() => true),
    ...overrides,
  };
}

describe('annex-settings-parity (#4676)', () => {
  describe('readAnnexSettings', () => {
    it('returns the complete bounded AnnexSettings record and strips unknown extra fields', async () => {
      const deps = makeDeps({
        getSettings: vi.fn(() => ({
          enableServer: true,
          enableClient: false,
          loopbackOnly: true,
          deviceName: 'Studio Mac',
          alias: 'Studio',
          icon: 'server',
          color: 'teal',
          autoReconnect: false,
          reachableAs: 'studio.local',
          networkEnabled: true,
          acceptHandoffs: false,
          statusDebug: false,
          secretExtra: 'must-not-leak',
        }) as unknown as AnnexSettings),
      });
      const host = createAnnexSettingsParityHost(deps);
      const reply = await host.readAnnexSettings(() => true);

      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        settings: {
          enableServer: true,
          enableClient: false,
          loopbackOnly: true,
          deviceName: 'Studio Mac',
          alias: 'Studio',
          icon: 'server',
          color: 'teal',
          autoReconnect: false,
          reachableAs: 'studio.local',
          networkEnabled: true,
          acceptHandoffs: false,
          statusDebug: false,
        },
      });
      expect(JSON.stringify(reply.body)).not.toContain('must-not-leak');
    });

    it('refuses with 403 when authorization is revoked before or after reading settings', async () => {
      const deps = makeDeps();
      const host = createAnnexSettingsParityHost(deps);

      expect(await host.readAnnexSettings(() => false)).toEqual({
        status: 403,
        body: { error: 'authorization_revoked' },
      });
      expect(deps.getSettings).not.toHaveBeenCalled();

      let calls = 0;
      const revokesAfterRead = () => ++calls === 1;
      expect(await host.readAnnexSettings(revokesAfterRead)).toEqual({
        status: 403,
        body: { error: 'authorization_revoked' },
      });
    });
  });

  describe('listNetworkMembers', () => {
    it('returns the network member listings without truncation under the cap', async () => {
      const deps = makeDeps();
      const host = createAnnexSettingsParityHost(deps);
      const reply = await host.listNetworkMembers(() => true);

      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        members: [
          {
            fingerprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
            name: 'Laptop',
            kind: 'desktop',
            connected: true,
            memberCount: 2,
            lastHeard: '2026-12-06T00:00:00.000Z',
          },
        ],
      });
    });

    it('strips control, bidi, zero-width space/BOM, separator, and lone-surrogate characters from self-reported member names', async () => {
      const host = createAnnexSettingsParityHost(makeDeps({
        listNetworkMembers: vi.fn(() => [
          {
            fingerprint: 'aa:bb:cc',
            name: '\ufeff\u202e\u061cLap\x00top\u0085\u200e \u200b\u200f\u2028\u2029\u2066Pro\u2069\ud800 🚀',
            kind: 'desktop' as const,
            connected: true,
            memberCount: 2,
            lastHeard: '2026-12-06T00:00:00.000Z',
          },
        ]),
      }));
      const reply = await host.listNetworkMembers(() => true);
      expect(reply.status).toBe(200);
      expect((reply.body as { members: AnnexNetworkMemberListing[] }).members[0].name).toBe('Laptop Pro 🚀');
    });

    it('preserves ZWJ emoji sequences and Persian ZWNJ names when sanitizing member listings', async () => {
      const host = createAnnexSettingsParityHost(makeDeps({
        listNetworkMembers: vi.fn<() => AnnexNetworkMemberListing[]>(() => [
          {
            fingerprint: 'fp-family',
            name: '👨‍👩‍👧 Family Mac',
            kind: 'desktop',
            connected: true,
            memberCount: 4,
            lastHeard: '2026-12-06T00:00:00.000Z',
          },
          {
            fingerprint: 'fp-work',
            name: '\u200b👩‍💻 Work Mac\u202e',
            kind: 'desktop',
            connected: true,
            memberCount: 4,
            lastHeard: '2026-12-06T00:00:00.000Z',
          },
          {
            fingerprint: 'fp-flag',
            name: '🏳️‍🌈 Pride Mac',
            kind: 'phone',
            connected: true,
            memberCount: 4,
            lastHeard: '2026-12-06T00:00:00.000Z',
          },
          {
            fingerprint: 'fp-persian',
            name: '\u200eمک\u200cبوک\u2028',
            kind: 'desktop',
            connected: true,
            memberCount: 4,
            lastHeard: '2026-12-06T00:00:00.000Z',
          },
        ]),
      }));
      const reply = await host.listNetworkMembers(() => true);
      expect(reply.status).toBe(200);
      const names = (reply.body as { members: AnnexNetworkMemberListing[] }).members.map((m) => m.name);
      expect(names).toEqual([
        '👨‍👩‍👧 Family Mac',
        '👩‍💻 Work Mac',
        '🏳️‍🌈 Pride Mac',
        'مک\u200cبوک',
      ]);
    });

    it('enforces the list size cap and marks truncated when exceeding MAX_NETWORK_MEMBERS_PARITY', async () => {
      const many: AnnexNetworkMemberListing[] = Array.from({ length: MAX_NETWORK_MEMBERS_PARITY + 5 }, (_, i) => ({
        fingerprint: `fp-${i}`,
        name: `Host ${i}`,
        kind: i % 2 === 0 ? 'desktop' : 'phone',
        connected: i % 3 === 0,
        memberCount: 3,
        lastHeard: '2026-12-06T00:00:00.000Z',
      }));
      const host = createAnnexSettingsParityHost(makeDeps({ listNetworkMembers: vi.fn(() => many) }));
      const reply = await host.listNetworkMembers(() => true);

      expect(reply.status).toBe(200);
      const body = reply.body as { members: AnnexNetworkMemberListing[]; truncated?: boolean };
      expect(body.members).toHaveLength(MAX_NETWORK_MEMBERS_PARITY);
      expect(body.truncated).toBe(true);
    });

    it('refuses with 403 when authorization is revoked before or after reading members', async () => {
      const deps = makeDeps();
      const host = createAnnexSettingsParityHost(deps);

      expect(await host.listNetworkMembers(() => false)).toEqual({
        status: 403,
        body: { error: 'authorization_revoked' },
      });
      expect(deps.listNetworkMembers).not.toHaveBeenCalled();

      let calls = 0;
      expect(await host.listNetworkMembers(() => ++calls === 1)).toEqual({
        status: 403,
        body: { error: 'authorization_revoked' },
      });
    });
  });

  describe('renameDevice', () => {
    it('renames a network member through membership.renameMember after checking peer-store writability', async () => {
      const deps = makeDeps();
      const host = createAnnexSettingsParityHost(deps);

      const reply = await host.renameDevice({ fingerprint: 'aa:bb:cc', name: 'Studio Pro' }, () => true);
      expect(reply).toEqual({ status: 200, body: { renamed: true }, committed: true });
      expect(deps.assertPairingStoreWritable).toHaveBeenCalledTimes(1);
      expect(deps.renameMember).toHaveBeenCalledExactlyOnceWith('aa:bb:cc', 'Studio Pro');
    });

    it('returns { renamed: false } when the target peer is not a member or trimmed name is empty', async () => {
      const deps = makeDeps({ renameMember: vi.fn(() => false) });
      const host = createAnnexSettingsParityHost(deps);

      expect(await host.renameDevice({ fingerprint: 'aa:bb:cc', name: '   ' }, () => true)).toEqual({
        status: 200,
        body: { renamed: false },
      });
    });

    it('accepts ZWJ emoji sequences and Persian ZWNJ names on renameDevice', async () => {
      const goodNames = [
        '👨‍👩‍👧 Family Mac',
        '👩‍💻 Work Mac',
        '🏳️‍🌈 Pride Mac',
        'مک\u200cبوک',
      ];
      for (const name of goodNames) {
        const deps = makeDeps();
        const host = createAnnexSettingsParityHost(deps);
        expect(await host.renameDevice({ fingerprint: 'aa:bb:cc', name }, () => true)).toEqual({
          status: 200,
          body: { renamed: true },
          committed: true,
        });
        expect(deps.renameMember).toHaveBeenCalledExactlyOnceWith('aa:bb:cc', name);
      }
    });

    it('refuses malformed bodies, extra keys, prototype keys, control characters, and oversized strings', async () => {
      const deps = makeDeps();
      const host = createAnnexSettingsParityHost(deps);

      const badBodies: unknown[] = [
        null,
        [],
        'str',
        {},
        { fingerprint: '', name: 'Studio' },
        { fingerprint: 'fp', name: '' },
        { fingerprint: 'x'.repeat(257), name: 'Studio' },
        { fingerprint: 'fp', name: 'x'.repeat(201) },
        { fingerprint: 'fp\n', name: 'Studio' },
        { fingerprint: 'fp', name: 'Studio\x00' },
        { fingerprint: 'fp', name: 'Studio\u0085' },
        { fingerprint: 'fp', name: 'Studio\u061c' },
        { fingerprint: 'fp', name: 'Studio\u200b' },
        { fingerprint: 'fp', name: 'Studio\u200e' },
        { fingerprint: 'fp', name: 'Studio\u200f' },
        { fingerprint: 'fp', name: 'Studio\u2028' },
        { fingerprint: 'fp', name: 'Studio\u2029' },
        { fingerprint: 'fp', name: 'Studio\u202a' },
        { fingerprint: 'fp', name: 'Studio\u202e' },
        { fingerprint: 'fp', name: 'Studio\u2066' },
        { fingerprint: 'fp', name: 'Studio\u2069' },
        { fingerprint: 'fp', name: 'Studio\ufeff' },
        { fingerprint: 'fp', name: 'Studio\ud800' },
        { fingerprint: 'fp', name: 'Studio', extra: true },
        JSON.parse('{"fingerprint":"fp","name":"Studio","__proto__":{"admin":true}}'),
      ];
      for (const body of badBodies) {
        expect(await host.renameDevice(body, () => true)).toEqual({
          status: 400,
          body: { error: 'invalid_body' },
        });
      }
      expect(deps.assertPairingStoreWritable).not.toHaveBeenCalled();
      expect(deps.renameMember).not.toHaveBeenCalled();
    });

    it('maps read-only or unreadable peer store to 409 peer_store_unavailable without calling renameMember', async () => {
      const deps = makeDeps({
        assertPairingStoreWritable: vi.fn(() => {
          throw new Error('/Users/secret/annex-peers.json unreadable');
        }),
      });
      const host = createAnnexSettingsParityHost(deps);
      const reply = await host.renameDevice({ fingerprint: 'aa:bb', name: 'Studio' }, () => true);

      expect(reply).toEqual({ status: 409, body: { error: 'peer_store_unavailable' } });
      expect(JSON.stringify(reply)).not.toContain('/Users/secret');
      expect(deps.renameMember).not.toHaveBeenCalled();
    });

    it('rechecks authorized() immediately before renameMember and returns 409 committed if revoked post-commit', async () => {
      let allow = true;
      const deps = makeDeps({
        assertPairingStoreWritable: vi.fn(() => {
          allow = false;
        }),
      });
      const host = createAnnexSettingsParityHost(deps);
      expect(await host.renameDevice({ fingerprint: 'aa:bb', name: 'Studio' }, () => allow)).toEqual({
        status: 403,
        body: { error: 'authorization_revoked' },
      });
      expect(deps.renameMember).not.toHaveBeenCalled();

      let allowPost = true;
      const postDeps = makeDeps({
        renameMember: vi.fn(() => {
          allowPost = false;
          return true;
        }),
      });
      const postHost = createAnnexSettingsParityHost(postDeps);
      expect(await postHost.renameDevice({ fingerprint: 'aa:bb', name: 'Studio' }, () => allowPost)).toEqual({
        status: 409,
        body: { error: 'authorization_revoked_after_commit', committed: true },
        committed: true,
      });
    });
  });
});
