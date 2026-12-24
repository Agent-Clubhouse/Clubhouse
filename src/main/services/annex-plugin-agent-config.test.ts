import * as fs from 'node:fs/promises';
import * as fsp from 'fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const lstatState = vi.hoisted(() => ({
  real: null as unknown as typeof import('fs/promises').lstat,
}));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  lstatState.real = actual.lstat;
  return {
    ...actual,
    lstat: vi.fn((...args: Parameters<typeof actual.lstat>) => actual.lstat(...args)),
  };
});
import { REDACTED } from '../telemetry/diag-redaction';
import {
  deleteSourceAgentTemplateForRemote,
  deleteSourceSkillForRemote,
  readPluginManagedPartsForRemote,
  setPluginManagedPartsForRemote,
  updatePluginAgentDefaultsForRemote,
  writeSourceAgentTemplateForRemote,
  writeSourceSkillForRemote,
  type PluginAgentConfigHostDeps,
} from './annex-plugin-agent-config';
import { AgentConfigParityError } from './annex-agent-config-parity';
import {
  deleteSourceAgentTemplate,
  deleteSourceSkill,
  readProjectAgentDefaults,
  updateProjectAgentDefaults,
  writeSourceAgentTemplateContent,
  writeSourceSkillContent,
} from './agent-settings-service';

const demoPlugin = async () => [{ id: 'demo', permissions: ['agent-config' as const] }];

describe('annex plugin agentConfig host service (#4667 PR 3)', () => {
  it('updates plugin agent defaults with host validation and refuses invalid pluginId or parts', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-plugin-defaults-'));
    try {
      const deps: Partial<PluginAgentConfigHostDeps> = {
        getPluginManifest: vi.fn(async (id: string) => (
          id === 'my-plugin' ? { id, permissions: ['agent-config', 'agent-config.permissions', 'agent-config.mcp'] } as never : undefined
        )),
        updateProjectAgentDefaults,
      };
      await updatePluginAgentDefaultsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'my-plugin', {
        instructions: 'Plugin guidance',
        allow: ['Read(**)'],
      });
      const saved = await readProjectAgentDefaults(root);
      expect(saved.instructions).toContain('<!-- plugin:my-plugin:start -->');
      expect(saved.permissions?.allow).toEqual(['Read(**) /* plugin:my-plugin */']);

      for (const badPlugin of ['../evil', 'a/b', '', 'BAD_UPPER']) {
        await expect(updatePluginAgentDefaultsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, badPlugin, { instructions: 'x' }))
          .rejects.toThrow(AgentConfigParityError);
      }
      await expect(updatePluginAgentDefaultsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'my-plugin', { unknownField: 1 }))
        .rejects.toThrow(AgentConfigParityError);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('sets and reads plugin managed parts, refusing permission rules on set and redacting secrets on read', async () => {
    const deps: Partial<PluginAgentConfigHostDeps> = {
      getPluginManifest: vi.fn(async (id: string) => (
        id === 'my-plugin' ? { id, permissions: ['agent-config', 'agent-config.mcp'] } as never : undefined
      )),
      setPluginManagedParts: vi.fn(async () => ({ notes: ['ok'] })),
      readPluginManagedParts: vi.fn(async () => ({
        instructions: 'Use token sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA here.',
        mcpServers: ['srv-1'],
      })),
    };

    const setRes = await setPluginManagedPartsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: '/proj' }, 'my-plugin', {
      instructions: 'Be helpful',
    });
    expect(deps.setPluginManagedParts).toHaveBeenCalledWith('/proj', 'my-plugin', { instructions: 'Be helpful' });
    expect(setRes).toEqual({ version: 1, projectId: 'p1', pluginId: 'my-plugin', result: { notes: ['ok'] } });

    await expect(setPluginManagedPartsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: '/proj' }, 'my-plugin', { allow: ['Read'] }))
      .rejects.toThrow(AgentConfigParityError);

    const readRes = await readPluginManagedPartsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: '/proj' }, 'my-plugin');
    expect(readRes.parts.instructions).toBe(`Use token ${REDACTED} here.`);
    expect(readRes.parts.mcpServers).toEqual(['srv-1']);
    expect(JSON.stringify(readRes)).not.toContain('sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA');
  });

  it('writes and deletes source skills while refusing traversal names and symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-source-skills-'));
    const skillsDir = path.join(root, '.clubhouse', 'skills');
    const outsideDir = path.join(root, 'outside');
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'keep', 'utf8');
    await fs.symlink(outsideDir, path.join(skillsDir, 'plugin-demo-link'));

    const deps: Partial<PluginAgentConfigHostDeps> = {
      listPluginManifests: demoPlugin,
      writeSourceSkillContent,
      deleteSourceSkill,
    };

    try {
      for (const bad of ['../outside', '..\\outside', 'a/b', '.', '..', 'bad.', '']) {
        await expect(writeSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, bad, '# nope'))
          .rejects.toThrow(AgentConfigParityError);
        await expect(deleteSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, bad))
          .rejects.toThrow(AgentConfigParityError);
      }

      // Symlink refused on both write and delete; outside dir untouched.
      await expect(writeSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-link', '# overwrite'))
        .rejects.toThrow(AgentConfigParityError);
      await expect(deleteSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-link'))
        .rejects.toThrow(AgentConfigParityError);
      expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('keep');

      // Valid source skill write + delete works.
      await writeSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-lint', '# Lint skill');
      expect(await fs.readFile(path.join(skillsDir, 'plugin-demo-lint', 'SKILL.md'), 'utf8')).toBe('# Lint skill');
      await deleteSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-lint');
      await expect(fs.stat(path.join(skillsDir, 'plugin-demo-lint'))).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('writes and deletes source agent templates while refusing traversal names and symlinks', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-source-templates-'));
    const templatesDir = path.join(root, '.clubhouse', 'agent-templates');
    const outsideDir = path.join(root, 'outside');
    await fs.mkdir(templatesDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'keep', 'utf8');
    await fs.symlink(outsideDir, path.join(templatesDir, 'plugin-demo-link'));

    const deps: Partial<PluginAgentConfigHostDeps> = {
      listPluginManifests: demoPlugin,
      writeSourceAgentTemplateContent,
      deleteSourceAgentTemplate,
    };

    try {
      for (const bad of ['../outside', '..\\outside', 'a/b', '.', '..', 'bad.', '']) {
        await expect(writeSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, bad, '# nope'))
          .rejects.toThrow(AgentConfigParityError);
        await expect(deleteSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, bad))
          .rejects.toThrow(AgentConfigParityError);
      }

      // Symlink refused on both write and delete.
      await expect(writeSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-link', '# overwrite'))
        .rejects.toThrow(AgentConfigParityError);
      await expect(deleteSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-link'))
        .rejects.toThrow(AgentConfigParityError);
      expect(await fs.readFile(path.join(outsideDir, 'keep.txt'), 'utf8')).toBe('keep');

      // Valid source template write + delete works.
      await writeSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-bot', '# Bot template');
      expect(await fs.readFile(path.join(templatesDir, 'plugin-demo-bot', 'README.md'), 'utf8')).toBe('# Bot template');
      await deleteSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-bot');
      await expect(fs.stat(path.join(templatesDir, 'plugin-demo-bot'))).rejects.toThrow();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('verifies host plugin installation and manifest permissions before plugin defaults or managed parts operations (#4862 finding 3)', async () => {
    const updateProjectAgentDefaultsMock = vi.fn(async () => ({}));
    const setPluginManagedPartsMock = vi.fn(async () => ({ notes: [] }));
    const readPluginManagedPartsMock = vi.fn(async () => ({ instructions: null, mcpServers: [] }));

    const manifests = new Map<string, { id: string; permissions?: string[] }>([
      ['basic-plugin', { id: 'basic-plugin', permissions: ['agent-config'] }],
      ['no-perm-plugin', { id: 'no-perm-plugin', permissions: ['storage'] }],
    ]);
    const deps: Partial<PluginAgentConfigHostDeps> = {
      getPluginManifest: vi.fn(async (id: string) => manifests.get(id) as never),
      updateProjectAgentDefaults: updateProjectAgentDefaultsMock,
      setPluginManagedParts: setPluginManagedPartsMock,
      readPluginManagedParts: readPluginManagedPartsMock,
    };

    // Uninstalled plugin is refused with 403.
    await expect(
      readPluginManagedPartsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: '/proj' }, 'missing-plugin'),
    ).rejects.toMatchObject({ code: 'plugin_not_authorized', statusCode: 403 });

    // Plugin without agent-config is refused with 403.
    await expect(
      setPluginManagedPartsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: '/proj' }, 'no-perm-plugin', { instructions: 'hi' }),
    ).rejects.toMatchObject({ code: 'plugin_not_authorized', statusCode: 403 });

    // Plugin without agent-config.mcp cannot set mcpServers.
    await expect(
      setPluginManagedPartsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: '/proj' }, 'basic-plugin', { mcpServers: { s: { command: 'x' } } }),
    ).rejects.toMatchObject({ code: 'plugin_not_authorized', statusCode: 403 });

    // Plugin without agent-config.permissions cannot modify allow/deny rules.
    await expect(
      updatePluginAgentDefaultsForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: '/proj' }, 'basic-plugin', { allow: ['Read(**)'] }),
    ).rejects.toMatchObject({ code: 'plugin_not_authorized', statusCode: 403 });

    expect(updateProjectAgentDefaultsMock).not.toHaveBeenCalled();
    expect(setPluginManagedPartsMock).not.toHaveBeenCalled();
    expect(readPluginManagedPartsMock).not.toHaveBeenCalled();
  });

  it('checks the plugin a source skill or template belongs to, as the other plugin routes do', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-source-plugin-'));
    const change = vi.fn(async () => undefined);
    const deps = {
      listPluginManifests: async () => [
        { id: 'basic-plugin', permissions: ['agent-config'] }, { id: 'no-perm', permissions: ['storage'] }, { id: 'old' },
      ],
      writeSourceSkillContent: change, deleteSourceSkill: change, writeSourceAgentTemplateContent: change, deleteSourceAgentTemplate: change,
    } as unknown as PluginAgentConfigHostDeps;
    const project = { id: 'p1', path: root };
    const calls = [
      (name: string) => writeSourceSkillForRemote(deps, project, name, '# text'),
      (name: string) => deleteSourceSkillForRemote(deps, project, name),
      (name: string) => writeSourceAgentTemplateForRemote(deps, project, name, '# text'),
      (name: string) => deleteSourceAgentTemplateForRemote(deps, project, name),
    ];
    try {
      for (const call of calls) {
        // Not installed, no agent-config permission, no permissions at all, no name after the plugin, and no plugin.
        for (const name of ['plugin-missing-lint', 'plugin-no-perm-lint', 'plugin-old-lint', 'plugin-basic-plugin', 'basic-plugin-lint', 'lint', 'plugin']) {
          await expect(call(name)).rejects.toMatchObject({ code: 'plugin_not_authorized', statusCode: 403 });
        }
      }
      expect(change).not.toHaveBeenCalled();

      // Dashes in the plugin id, in the name, or in both.
      for (const call of calls) for (const name of ['plugin-basic-plugin-lint', 'plugin-basic-plugin-lint-all-files']) await call(name);
      expect(change).toHaveBeenCalledTimes(8);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([['a', 'a-b'], ['a-b', 'a']])('allows a source skill name that fits two plugins when only %s may change it', async (allowed, other) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-source-two-plugins-'));
    const write = vi.fn(async () => undefined);
    const deps = {
      listPluginManifests: async () => [{ id: other, permissions: ['storage'] }, { id: allowed, permissions: ['agent-config'] }],
      writeSourceSkillContent: write,
    } as unknown as PluginAgentConfigHostDeps;
    try {
      await writeSourceSkillForRemote(deps, { id: 'p1', path: root }, 'plugin-a-b-lint', '# text');
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('follows settings.json.bak fallback when resolving project skill subdir for symlink checks (#4862 finding 4)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-bak-subdir-'));
    const clubhouseDir = path.join(root, '.clubhouse');
    const customSkillsDir = path.join(clubhouseDir, 'custom-skills');
    const outsideDir = path.join(root, 'outside');
    await fs.mkdir(customSkillsDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'keep.txt'), 'keep', 'utf8');
    await fs.writeFile(path.join(clubhouseDir, 'settings.json'), '{not valid json', 'utf8');
    await fs.writeFile(path.join(clubhouseDir, 'settings.json.bak'), JSON.stringify({ defaultSkillsPath: 'custom-skills' }), 'utf8');
    await fs.symlink(outsideDir, path.join(customSkillsDir, 'plugin-demo-link'));

    const writeMock = vi.fn(async () => undefined);
    const deps: Partial<PluginAgentConfigHostDeps> = {
      writeSourceSkillContent: writeMock,
    };
    try {
      await expect(
        writeSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-link', '# nope'),
      ).rejects.toMatchObject({ code: 'invalid_skill_name', statusCode: 400 });
      expect(writeMock).not.toHaveBeenCalled();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('propagates EACCES errors from assertSafeSourceEntry instead of returning 400 invalid_skill_name / invalid_template_name', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-plugin-eacces-'));
    const skillsDir = path.join(root, '.clubhouse', 'skills');
    const templatesDir = path.join(root, '.clubhouse', 'agent-templates');
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.mkdir(templatesDir, { recursive: true });

    const writeSkillMock = vi.fn(async () => undefined);
    const deleteSkillMock = vi.fn(async () => undefined);
    const writeTemplateMock = vi.fn(async () => undefined);
    const deleteTemplateMock = vi.fn(async () => undefined);
    const deps: Partial<PluginAgentConfigHostDeps> = {
      writeSourceSkillContent: writeSkillMock,
      deleteSourceSkill: deleteSkillMock,
      writeSourceAgentTemplateContent: writeTemplateMock,
      deleteSourceAgentTemplate: deleteTemplateMock,
    };

    const eaccesTargets = new Set([
      path.join(await fs.realpath(skillsDir), 'plugin-demo-lint'),
      path.join(await fs.realpath(templatesDir), 'plugin-demo-bot'),
    ]);
    const lstatMock = vi.mocked(fsp.lstat);
    lstatMock.mockImplementation((async (p: Parameters<typeof fsp.lstat>[0], opts?: Parameters<typeof fsp.lstat>[1]) => {
      if (eaccesTargets.has(String(p))) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return lstatState.real(p, opts as never);
    }) as typeof fsp.lstat);

    try {
      for (const op of [
        () => writeSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-lint', '# skill'),
        () => deleteSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-lint'),
        () => writeSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-bot', '# bot'),
        () => deleteSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-bot'),
      ]) {
        const err = await op().catch((e: unknown) => e);
        expect(err).not.toBeInstanceOf(AgentConfigParityError);
        expect((err as NodeJS.ErrnoException).code).toBe('EACCES');
      }
      expect(writeSkillMock).not.toHaveBeenCalled();
      expect(deleteSkillMock).not.toHaveBeenCalled();
      expect(writeTemplateMock).not.toHaveBeenCalled();
      expect(deleteTemplateMock).not.toHaveBeenCalled();
    } finally {
      lstatMock.mockImplementation(((...args: Parameters<typeof lstatState.real>) => lstatState.real(...args)) as typeof fsp.lstat);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('maps typed InvalidEntryNameError to 400 and does not misclassify plain Error messages as 400 (#4524)', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'annex-plugin-typed-err-'));
    const skillsDir = path.join(root, '.clubhouse', 'skills');
    const templatesDir = path.join(root, '.clubhouse', 'agent-templates');
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.mkdir(templatesDir, { recursive: true });

    const writeSkillMock = vi.fn(async () => undefined);
    const deleteSkillMock = vi.fn(async () => undefined);
    const writeTemplateMock = vi.fn(async () => undefined);
    const deleteTemplateMock = vi.fn(async () => undefined);
    const deps: Partial<PluginAgentConfigHostDeps> = {
      writeSourceSkillContent: writeSkillMock,
      deleteSourceSkill: deleteSkillMock,
      writeSourceAgentTemplateContent: writeTemplateMock,
      deleteSourceAgentTemplate: deleteTemplateMock,
    };

    const lstatMock = vi.mocked(fsp.lstat);
    try {
      // Windows-reserved names pass isProviderSkillName and trigger InvalidEntryNameError in assertSafeSourceEntry.
      await expect(
        writeSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'CON', '# skill'),
      ).rejects.toMatchObject({ code: 'invalid_skill_name', statusCode: 400 });
      await expect(
        deleteSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'CON'),
      ).rejects.toMatchObject({ code: 'invalid_skill_name', statusCode: 400 });
      await expect(
        writeSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'CON', '# bot'),
      ).rejects.toMatchObject({ code: 'invalid_template_name', statusCode: 400 });
      await expect(
        deleteSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'CON'),
      ).rejects.toMatchObject({ code: 'invalid_template_name', statusCode: 400 });

      // Plain Error instances whose messages mimic validation errors must not be misclassified as 400.
      const plainErrorByPath = new Map<string, string>([
        [path.join(await fs.realpath(skillsDir), 'plugin-demo-lint'), 'Invalid skill path.'],
        [path.join(await fs.realpath(templatesDir), 'plugin-demo-bot'), 'Invalid agent template name.'],
      ]);
      lstatMock.mockImplementation((async (p: Parameters<typeof fsp.lstat>[0], opts?: Parameters<typeof fsp.lstat>[1]) => {
        const msg = plainErrorByPath.get(String(p));
        if (msg) {
          throw new Error(msg);
        }
        return lstatState.real(p, opts as never);
      }) as typeof fsp.lstat);

      for (const [op, expectedMessage] of [
        [() => writeSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-lint', '# skill'), 'Invalid skill path.'],
        [() => deleteSourceSkillForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-lint'), 'Invalid skill path.'],
        [() => writeSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-bot', '# bot'), 'Invalid agent template name.'],
        [() => deleteSourceAgentTemplateForRemote(deps as PluginAgentConfigHostDeps, { id: 'p1', path: root }, 'plugin-demo-bot'), 'Invalid agent template name.'],
      ] as const) {
        const err = await op().catch((e: unknown) => e);
        expect(err).not.toBeInstanceOf(AgentConfigParityError);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(expectedMessage);
      }

      expect(writeSkillMock).not.toHaveBeenCalled();
      expect(deleteSkillMock).not.toHaveBeenCalled();
      expect(writeTemplateMock).not.toHaveBeenCalled();
      expect(deleteTemplateMock).not.toHaveBeenCalled();
    } finally {
      lstatMock.mockImplementation(((...args: Parameters<typeof lstatState.real>) => lstatState.real(...args)) as typeof fsp.lstat);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
