import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fixtures from '../../../specs/fixtures/managed-agents-and-plugins.json';
import { PREPARE_HANDOFF_SKILL_ID } from '../../shared/managed-agents-types';
import type { ManagedAgentsService } from '../services/managed-agents/service';

const profile = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({ app: { getPath: () => profile.home } }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
vi.mock('../services/custom-marketplace-service', () => ({ listCustomMarketplaces: async () => [] }));

import { setGrantedSkills } from '../services/managed-agents/resolved-setup';
import { previewManagedSetup } from '../services/managed-agents/setup-preview';
import { _resetCache, installPlugin } from '../services/marketplace-service';
import { _resetState, checkForPluginUpdates, getPluginUpdatesStatus, updatePlugin } from '../services/plugin-update-service';

describe('Managed agent delivery', () => {
  it.each(fixtures.skillPreview)('$scenario (grant: $inputs.granted, folder: $inputs.selectedFolder)', async ({ inputs, expected }) => {
    const selectedId = 'review';
    const headContent: ManagedAgentsService['headContent'] = async (id) => {
      if (id !== selectedId && id !== PREPARE_HANDOFF_SKILL_ID) return null;
      const selected = id === selectedId;
      return {
        entry: {
          id, kind: 'skill', owner: { kind: 'library' }, name: selected ? 'Review' : 'Prepare handoff',
          headRevision: 1, source: selected ? { kind: 'user' } : { kind: 'builtin', builtinId: id },
          revisions: [], createdAt: '2026-12-28T00:00:00Z',
        },
        content: { kind: 'skill', skillName: selected ? inputs.selectedFolder : 'prepare-handoff', files: [] },
        droppedEnvValues: [],
      };
    };
    const stop = setGrantedSkills(() => inputs.granted ? [PREPARE_HANDOFF_SKILL_ID] : []);
    try {
      const preview = await previewManagedSetup({
        service: { headContent } as ManagedAgentsService,
        projectPath: '/spec-project',
        agent: { id: 'builder', name: 'Builder', color: 'blue', createdAt: '2026-12-28T00:00:00Z' },
        provider: undefined,
        setup: { version: 1, blocks: [], skills: [selectedId], mcps: [] },
      });
      expect(preview.skills.map((skill) => skill.name)).toEqual(expected.skillNames);
      expect(preview.grantedSkipped ?? []).toEqual(expected.skipped ? [expected.skipped] : []);
    } finally {
      stop();
    }
  });
});

describe('Plugin installation and updates', () => {
  beforeEach(() => {
    profile.home = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-plugin-spec-'));
    _resetCache();
    _resetState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(profile.home, { recursive: true, force: true });
  });

  const cases = [
    ...fixtures.pluginInstall.map((fixture) => ({ ...fixture, update: false })),
    ...fixtures.pluginUpdates.map((fixture) => ({ ...fixture, update: true })),
  ];

  it.each(cases)('$scenario', async ({ inputs, expected, update }) => {
    const pluginId = 'review-notes';
    const version = '2.0.0';
    const assetUrl = 'https://example.com/review-notes.zip';
    const manifest = {
      id: pluginId, name: 'Review notes', version: '1.0.0', engine: { api: 0.9 },
      scope: 'app', permissions: ['storage'], contributes: { help: {} },
    };
    const plugins = path.join(profile.home, '.clubhouse', 'plugins');
    const installed = path.join(plugins, pluginId, 'manifest.json');
    if (update) {
      fs.mkdirSync(path.dirname(installed), { recursive: true });
      fs.writeFileSync(installed, JSON.stringify(manifest));
    }

    const zip = new AdmZip();
    zip.addFile('manifest.json', Buffer.from(JSON.stringify({
      ...manifest, id: inputs.archiveId, version, permissions: inputs.archivePermissions,
    })));
    const archive = zip.toBuffer();
    const release = {
      api: manifest.engine.api, asset: assetUrl, size: archive.length,
      sha256: createHash('sha256').update(archive).digest('hex'),
      ...(inputs.listedPermissions !== null && { permissions: inputs.listedPermissions }),
    };
    const fetch = vi.fn(async (url: string) => {
      if (url === assetUrl) return { ok: true, arrayBuffer: async () => Uint8Array.from(archive).buffer };
      if (url.endsWith('/registry.json')) return {
        ok: true, status: 200, json: async () => ({
          version: 1, updated: '',
          plugins: [{ id: pluginId, name: manifest.name, latest: version, releases: { [version]: release } }],
        }),
      };
      return { ok: false, status: 404 };
    });
    vi.stubGlobal('fetch', fetch);

    if (update) {
      expect((await checkForPluginUpdates()).updates.map((offer) => offer.pluginId)).toEqual([pluginId]);
      expect(JSON.parse(fs.readFileSync(installed, 'utf8')).version).toBe(manifest.version);
    }
    const result = update ? await updatePlugin(pluginId) : await installPlugin({
      pluginId, version, assetUrl, sha256: release.sha256, api: release.api, permissions: inputs.listedPermissions ?? [],
    });
    if (!update) expect((await checkForPluginUpdates()).updates).toEqual([]);
    expect(result.success).toBe(expected.error === null);
    if (expected.error !== null) expect(result.error).toContain(expected.error);
    expect(fetch.mock.calls.some(([url]) => url === assetUrl)).toBe(expected.fetched);
    expect(JSON.parse(fs.readFileSync(installed, 'utf8')).version).toBe(expected.installedVersion);
    expect(getPluginUpdatesStatus().updates.some((update) => update.pluginId === pluginId)).toBe(expected.offered);
    if (inputs.archiveId !== pluginId) expect(fs.existsSync(path.join(plugins, inputs.archiveId))).toBe(false);
  });
});
