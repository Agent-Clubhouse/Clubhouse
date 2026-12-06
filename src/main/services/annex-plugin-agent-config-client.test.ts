import { describe, expect, it, vi } from 'vitest';
import {
  deleteRemoteSourceAgentTemplate,
  deleteRemoteSourceSkill,
  readRemotePluginManagedParts,
  setRemotePluginManagedParts,
  updateRemotePluginAgentDefaults,
  writeRemoteSourceAgentTemplate,
  writeRemoteSourceSkill,
  type PluginAgentConfigTransport,
} from './annex-plugin-agent-config-client';

const reply = (status: number, body: unknown): PluginAgentConfigTransport =>
  vi.fn(async () => ({ status, body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) }));

describe('remote plugin agentConfig controller client (#4667 PR 3)', () => {
  it('calls the expected host routes for all 7 plugin agentConfig operations', async () => {
    const t1 = reply(200, { version: 1, projectId: 'p1', pluginId: 'demo', saved: true });
    await updateRemotePluginAgentDefaults(t1, 'sat', 'p1', 'demo', { allow: null });
    expect(t1).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'PATCH',
      path: '/api/v1/projects/p1/plugins/demo/agent-defaults',
      body: JSON.stringify({ allow: null }),
    }));

    const t2 = reply(200, { version: 1, projectId: 'p1', pluginId: 'demo', result: { notes: ['n1'] } });
    expect(await setRemotePluginManagedParts(t2, 'sat', 'p1', 'demo', { instructions: 'hi' })).toEqual({ notes: ['n1'] });
    expect(t2).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'POST',
      path: '/api/v1/projects/p1/plugins/demo/managed-parts',
    }));

    const t3 = reply(200, { version: 1, projectId: 'p1', pluginId: 'demo', parts: { instructions: 'hi', mcpServers: ['s1'] } });
    expect(await readRemotePluginManagedParts(t3, 'sat', 'p1', 'demo')).toEqual({ instructions: 'hi', mcpServers: ['s1'] });
    expect(t3).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'GET',
      path: '/api/v1/projects/p1/plugins/demo/managed-parts',
    }));

    const t4 = reply(200, { version: 1, projectId: 'p1', skillName: 'plugin-demo-s', saved: true });
    await writeRemoteSourceSkill(t4, 'sat', 'p1', 'plugin-demo-s', '# body');
    expect(t4).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'POST',
      path: '/api/v1/projects/p1/source-skills/plugin-demo-s',
      body: JSON.stringify({ content: '# body' }),
    }));

    const t5 = reply(200, { version: 1, projectId: 'p1', skillName: 'plugin-demo-s', deleted: true });
    await deleteRemoteSourceSkill(t5, 'sat', 'p1', 'plugin-demo-s');
    expect(t5).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'DELETE',
      path: '/api/v1/projects/p1/source-skills/plugin-demo-s',
    }));

    const t6 = reply(200, { version: 1, projectId: 'p1', agentName: 'plugin-demo-t', saved: true });
    await writeRemoteSourceAgentTemplate(t6, 'sat', 'p1', 'plugin-demo-t', '# tpl');
    expect(t6).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'POST',
      path: '/api/v1/projects/p1/source-agent-templates/plugin-demo-t',
      body: JSON.stringify({ content: '# tpl' }),
    }));

    const t7 = reply(200, { version: 1, projectId: 'p1', agentName: 'plugin-demo-t', deleted: true });
    await deleteRemoteSourceAgentTemplate(t7, 'sat', 'p1', 'plugin-demo-t');
    expect(t7).toHaveBeenCalledWith('sat', expect.objectContaining({
      method: 'DELETE',
      path: '/api/v1/projects/p1/source-agent-templates/plugin-demo-t',
    }));
  });

  it('refuses malformed ids, invalid plugin ids, and traversal skill/template names before transport', async () => {
    const t = reply(200, {});
    await expect(updateRemotePluginAgentDefaults(t, 'sat', '../p1', 'demo', {})).rejects.toThrow();
    await expect(setRemotePluginManagedParts(t, 'sat', 'p1', '../bad', {})).rejects.toThrow();
    await expect(readRemotePluginManagedParts(t, 'sat', 'p1', 'BAD_ID')).rejects.toThrow();
    await expect(writeRemoteSourceSkill(t, 'sat', 'p1', '../evil', 'x')).rejects.toThrow();
    await expect(deleteRemoteSourceSkill(t, 'sat', 'p1', 'a/b')).rejects.toThrow();
    await expect(writeRemoteSourceAgentTemplate(t, 'sat', 'p1', '../evil', 'x')).rejects.toThrow();
    await expect(deleteRemoteSourceAgentTemplate(t, 'sat', 'p1', 'a\\b')).rejects.toThrow();
    expect(t).not.toHaveBeenCalled();
  });

  it('never echoes host refusal bodies on error', async () => {
    await expect(readRemotePluginManagedParts(reply(403, { error: 'SECRET_TOKEN' }), 'sat', 'p1', 'demo')).rejects.not.toThrow('SECRET_TOKEN');
    await expect(writeRemoteSourceSkill(reply(500, { error: 'SECRET_PATH' }), 'sat', 'p1', 'plugin-demo-s', 'x')).rejects.not.toThrow('SECRET_PATH');
  });
});
