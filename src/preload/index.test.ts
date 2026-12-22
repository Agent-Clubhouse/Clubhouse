import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, send, exposeInMainWorld, exposedApi } = vi.hoisted(() => {
  Object.defineProperty(process, 'isMainFrame', { value: true, configurable: true });
  const exposedApi = { value: undefined as unknown };

  return {
    invoke: vi.fn(),
    send: vi.fn(),
    exposeInMainWorld: vi.fn((_name: string, value: unknown) => {
      exposedApi.value = value;
    }),
    exposedApi,
  };
});

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld },
  ipcRenderer: { invoke, send, on: vi.fn(), removeListener: vi.fn() },
  webUtils: { getPathForFile: vi.fn() },
}));

import { ipcRenderer } from 'electron';
import { api } from './index';
import { groupProject } from './groupProject';
import { annexClient } from './annexClient';
import { git } from './git';
import { annex } from './annex';
import { window as windowApi } from './window';
import { log } from './log';
import { mcpBinding } from './mcpBinding';
import { agentPanel } from './agentPanel';
import { panelBrowser } from './panelBrowser';
import { hookServer } from './hookServer';
import { goobers } from './goobers';
import { voice } from './voice';
import { voiceRemote } from './voice-remote';
import { voiceGroup } from './voice-group';
import { telemetrySettings } from './telemetrySettings';
import { feedback } from './feedback';
import { telemetry } from './telemetry';
import { chat } from './chat';
import { dispatcher } from './dispatcher';
import { actions } from './actions';
import { scribe } from './scribe';
import { plugin } from './plugin';
import { marketplace } from './marketplace';
import { file } from './file';
import { agentSettings } from './agentSettings';
import { managedAgents } from './managedAgents';
import { legacyDefaults } from './legacyDefaults';
import { pty } from './pty';
import { agent } from './agent';
import { canvas } from './canvas';
import { project } from './project';
import { process as processApi } from './process';
import { app } from './app';

describe('preload IPC bridge', () => {
  beforeEach(() => {
    invoke.mockClear();
    send.mockClear();
    invoke.mockResolvedValue('bridge-result');
  });

  it('keeps artifact human authorization separate from the minimal guest data bridge', async () => {
    await api.agentArtifact.open('artifact', 2);
    expect(invoke).toHaveBeenLastCalledWith('agent-artifact:open', 'artifact', 2);
    await api.agentArtifact.previewComment('view', 'observation', 'reviewed');
    expect(invoke).toHaveBeenLastCalledWith('agent-artifact:preview-comment', 'view', 'observation', 'reviewed');
    await api.agentArtifact.frame('view', 640, 480);
    expect(invoke).toHaveBeenLastCalledWith('agent-artifact:frame', 'view', 640, 480);
    await api.agentArtifact.input('view', { type: 'click', x: 10, y: 20 });
    expect(invoke).toHaveBeenLastCalledWith('agent-artifact:input', 'view', { type: 'click', x: 10, y: 20 });
    await api.agentArtifact.confirm('nonce');
    expect(invoke).toHaveBeenLastCalledWith('agent-artifact:confirm', 'nonce');
    await api.agentArtifact.clear('artifact');
    expect(invoke).toHaveBeenLastCalledWith('agent-artifact:clear', 'artifact');
    expect('data' in api.agentArtifact).toBe(false);
  });

  it('keeps Annex discovery and E2E network helpers on the composed bridge (#4540)', async () => {
    expect(typeof api.annexClient.getSatellites).toBe('function');
    await api.annexClient.getSatellites();
    expect(invoke).toHaveBeenLastCalledWith('annex-client:get-satellites');
    await api.annex.listNetworkMembers();
    expect(invoke).toHaveBeenLastCalledWith('annex:list-network-members');
    await api.annex.removeAllPeers();
    expect(invoke).toHaveBeenLastCalledWith('annex:remove-all-peers');
    await api.mcpBinding.connectAcrossMachines('agent', 'other@host', { twoWay: false });
    expect(invoke).toHaveBeenLastCalledWith('mcp-binding:connect-across-machines', 'agent', 'other@host', { twoWay: false });
  });

  it('returns the paired local read and sends only its token and proposed text on save', async () => {
    const view = { text: 'original', token: 'a'.repeat(64) };
    invoke.mockResolvedValueOnce(view);
    await expect(api.agentSettings.readInstructions('/folder', '/project', 'agent')).resolves.toEqual(view);
    expect(invoke).toHaveBeenLastCalledWith('agent:read-instructions', '/folder', '/project', 'agent');
    invoke.mockResolvedValueOnce({ status: 'stale' });
    await expect(api.agentSettings.saveInstructions(view.token, 'draft')).resolves.toEqual({ status: 'stale' });
    expect(invoke).toHaveBeenLastCalledWith('agent:save-instructions', view.token, 'draft');
  });

  it('forwards checkpoint read, review, submit and status without hiding host refusal', async () => {
    const target = { projectId: 'project', agentId: 'agent' };
    const change = { target, revision: 'a'.repeat(64), action: 'revert' as const };
    const admission = { operation: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', admission: 'a'.repeat(64) };
    const calls = [
      { call: () => api.annexClient.checkpointRead('host', target), args: ['host', 'read', target] },
      { call: () => api.annexClient.checkpointReview('host', change), args: ['host', 'review', change] },
      { call: () => api.annexClient.checkpointSubmit('host', target, admission), args: ['host', 'submit', { target, ...admission }] },
      { call: () => api.annexClient.checkpointOutcome('host', target, admission.operation), args: ['host', 'status', { target, operation: admission.operation }] },
    ];
    for (const entry of calls) {
      const result = { state: 'pending', applied: null };
      invoke.mockResolvedValueOnce(result);
      await expect(entry.call()).resolves.toEqual(result);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:checkpoint-operation', ...entry.args);
      invoke.mockRejectedValueOnce(new Error('checkpoint_transport_retired'));
      await expect(entry.call()).rejects.toThrow('checkpoint_transport_retired');
    }
  });
  it('forwards instruction read proof only to review and strips review text from one-shot submit', async () => {
    const target = { projectId: 'p', agentId: 'a' }, change = { target, revision: 'a'.repeat(64), content: '\uFEFFHuman instructions🙂', readProof: 'b'.repeat(64) };
    const admission = { operation: 'a'.repeat(36), admission: 'c'.repeat(64), summary: { content: change.content } };
    const calls = [
      { call: () => api.annexClient.agentInstructionsRead('host', target), args: ['host', 'read', target] },
      { call: () => api.annexClient.agentInstructionsReview('host', change), args: ['host', 'review', change] },
      { call: () => api.annexClient.agentInstructionsSubmit('host', target, admission), args: ['host', 'submit', { target, operation: admission.operation, admission: admission.admission }] },
      { call: () => api.annexClient.agentInstructionsOutcome('host', target, admission.operation), args: ['host', 'status', { target, operation: admission.operation }] },
    ];
    for (const entry of calls) {
      await expect(entry.call()).resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:agent-instructions', ...entry.args);
      invoke.mockRejectedValueOnce(new Error('agent_instructions_read_retired'));
      await expect(entry.call()).rejects.toThrow('agent_instructions_read_retired');
    }
  });

  it('keeps unknown status dismissal on its exact human-only local channel', async () => {
    invoke.mockResolvedValueOnce(true);
    await expect(api.groupProject.dismissUnknown('gp-unknown', 'original-operation')).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('group-project:dismiss-unknown', 'gp-unknown', 'original-operation');
    expect(send).not.toHaveBeenCalled();
  });

  it('does not retry or forward an unknown dismissal when the human host refuses it', async () => {
    invoke.mockRejectedValueOnce(new Error('human_window_required'));
    await expect(api.groupProject.dismissUnknown('gp-unknown', 'original-operation')).rejects.toThrow('human_window_required');
    expect(invoke).toHaveBeenCalledTimes(1); expect(send).not.toHaveBeenCalled();
  });

  it('exposes the complete composed API surface', () => {
    const domainSlices = [
      pty,
      project,
      agent,
      git,
      agentSettings,
      managedAgents,
      legacyDefaults,
      file,
      plugin,
      marketplace,
      log,
      processApi,
      app,
      annex,
      annexClient,
      windowApi,
      groupProject,
      mcpBinding,
      panelBrowser,
      agentPanel,
      canvas,
      hookServer,
      goobers,
      voice,
      voiceRemote,
      voiceGroup,
      telemetrySettings,
      feedback,
      telemetry,
      chat,
      dispatcher,
      actions,
      scribe,
    ];
    const expectedApi = {
      platform: api.platform,
      newChromeLayout: api.newChromeLayout,
      windowsPty: api.windowsPty,
      getPathForFile: api.getPathForFile,
      settings: api.settings,
      htmlPreview: api.htmlPreview,
      agentArtifact: api.agentArtifact,
      mcpInstall: api.mcpInstall,
      ...Object.assign({}, ...domainSlices),
    };
    const exposed = exposedApi.value as Record<string, unknown>;

    expect(exposed).toBe(api);
    expect(Object.keys(exposed).sort()).toEqual(Object.keys(expectedApi).sort());
    for (const [key, value] of Object.entries(expectedApi)) {
      expect(exposed[key]).toBe(value);
    }
  });

  it('forwards the selected machine, and only a role Connections page with its role agent, to the fixed Dispatcher role read channel', async () => {
    await expect(api.annexClient.dispatcherDetails('pinned-host')).resolves.toBe('bridge-result');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('annex-client:dispatcher-details', 'pinned-host');
    await expect(api.annexClient.dispatcherDetails('pinned-host', { card: 'connections', source: 'incoming', offset: 25, projectOffset: 0 }, 'role1')).resolves.toBe('bridge-result');
    expect(invoke).toHaveBeenLastCalledWith('annex-client:dispatcher-details', 'pinned-host', { card: 'connections', source: 'incoming', offset: 25, projectOffset: 0 }, 'role1');
  });

  it('forwards original host and intent handle through the read-only operation receipt bridge', async () => {
    await expect(api.annexClient.operationReceipt('original-host', 'intent')).resolves.toBe('bridge-result');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('annex-client:operation-receipt', 'original-host', 'intent');
  });

  it.each([
    { name: 'local runtime switch', call: () => api.agent.switchRuntime('project', 'agent', 'chat'), expected: ['agent:switch-runtime', 'project', 'agent', 'chat'] },
    { name: 'remote runtime read', call: () => api.annexClient.runtimeInfo('host', 'agent'), expected: ['annex-client:runtime-info', 'host', 'agent'] },
    { name: 'remote runtime switch', call: () => api.annexClient.runtimeSwitch('host', 'agent', 'chat', 'terminal'), expected: ['annex-client:runtime-switch', 'host', 'agent', 'chat', 'terminal'] },
  ])('preserves $name results, failures and selected identity across the fixed IPC bridge', async ({ call, expected }) => {
    const receipt = { version: 1, agentId: 'agent', runtime: 'chat', sessionId: 'confirmed-session', resumed: true };
    invoke.mockResolvedValueOnce(receipt);
    await expect(call()).resolves.toBe(receipt);
    expect(invoke).toHaveBeenLastCalledWith(...expected);
    invoke.mockRejectedValueOnce(new Error('Host runtime refused'));
    await expect(call()).rejects.toThrow('Host runtime refused');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, 'Continue this conversation'])('passes the selected remote session and optional task through the session resume bridge (%s)', async message => {
    const receipt = { version: 1, agentId: 'agent', sessionId: 'native-session', resumed: true, started: true };
    invoke.mockResolvedValueOnce(receipt);
    await expect(api.annexClient.sessionResume('host', 'agent', 'native-session', message)).resolves.toBe(receipt);
    expect(invoke).toHaveBeenLastCalledWith('annex-client:session-resume', 'host', 'agent', 'native-session', message);
    invoke.mockRejectedValueOnce(new Error('Selected session unavailable'));
    await expect(api.annexClient.sessionResume('host', 'agent', 'native-session', message)).rejects.toThrow('Selected session unavailable');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  it('passes remote session-list rows and failures through without local history fallback', async () => {
    const rows = [{ sessionId: 'native-session', title: 'Host conversation' }];
    invoke.mockResolvedValueOnce(rows);
    await expect(api.annexClient.sessionList('host', 'agent', 'project', 'codex-cli')).resolves.toBe(rows);
    expect(invoke).toHaveBeenLastCalledWith('annex-client:session-list', 'host', 'agent', 'project', 'codex-cli');
    invoke.mockRejectedValueOnce(new Error('Host unavailable'));
    await expect(api.annexClient.sessionList('host', 'agent', 'project')).rejects.toThrow('Host unavailable');
    expect(invoke).toHaveBeenLastCalledWith('annex-client:session-list', 'host', 'agent', 'project', undefined);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  describe('pty', () => {
    it('marshals shell creation and returns the handler result', async () => {
      await expect(api.pty.spawnShell('agent-1', '/projects/demo')).resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith('pty:spawn-shell', 'agent-1', '/projects/demo');
    });

    it('uses send for terminal writes and preserves argument order', () => {
      api.pty.write('agent-1', 'echo hello');
      api.pty.resize('agent-1', 120, 40);

      expect(send).toHaveBeenNthCalledWith(1, 'pty:write', 'agent-1', 'echo hello');
      expect(send).toHaveBeenNthCalledWith(2, 'pty:resize', 'agent-1', 120, 40);
    });

    it('returns buffer data from the exact channel', async () => {
      invoke.mockResolvedValue('buffer contents');

      await expect(api.pty.getBuffer('agent-1')).resolves.toBe('buffer contents');
      expect(invoke).toHaveBeenCalledWith('pty:get-buffer', 'agent-1');
    });

    it('returns the seq-tagged buffer snapshot from its own channel', async () => {
      invoke.mockResolvedValue({ data: 'buffer contents', seq: 15 });

      await expect(api.pty.getBufferSnapshot('agent-1')).resolves.toEqual({ data: 'buffer contents', seq: 15 });
      expect(invoke).toHaveBeenCalledWith('pty:get-buffer-snapshot', 'agent-1');
    });

    it('sends binary input on the byte-preserving channel', () => {
      api.pty.writeBinary('agent-1', '\x1b[M !!');
      expect(send).toHaveBeenCalledWith('pty:write-binary', 'agent-1', '\x1b[M !!');
    });

    it('passes the output seq through to onData listeners', () => {
      const cb = vi.fn();
      api.pty.onData(cb);
      const listener = vi.mocked(ipcRenderer.on).mock.calls.find((c) => c[0] === 'pty:data')![1];
      listener({} as never, 'agent-1', 'chunk', 42);
      expect(cb).toHaveBeenCalledWith('agent-1', 'chunk', 42);
    });
  });

  describe('project', () => {
    it('sends shared link edits and forwards replica updates with an unsubscribe', async () => {
      const legacy = { links: [['a', 'b']], keptSeparate: [] };
      await api.project.hydrateProjectLinks(legacy);
      expect(invoke).toHaveBeenCalledWith('project:links-hydrate', legacy);
      const op = { type: 'unlink' as const, a: 'a' };
      await api.project.changeProjectLinks(op);
      expect(invoke).toHaveBeenCalledWith('project:links-apply', op);
      const callback = vi.fn(), unsubscribe = api.project.onProjectLinksChanged(callback);
      const listener = vi.mocked(ipcRenderer.on).mock.calls.find((c) => c[0] === 'project:links-changed')![1];
      const view = { revision: 4, links: [], keptSeparate: ['a\nb'] };
      listener({} as never, view);
      expect(callback).toHaveBeenCalledWith(view);
      unsubscribe();
      expect(ipcRenderer.removeListener).toHaveBeenCalledWith('project:links-changed', listener);
    });

    it('lists projects without adding arguments', async () => {
      await expect(api.project.list()).resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith('project:list');
    });

    it('marshals project updates in order and returns the result', async () => {
      const updates = { name: 'Renamed' };

      await expect(api.project.update('project-1', updates)).resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith('project:update', 'project-1', updates);
    });

    it('passes icon data to the crop channel', async () => {
      await expect(api.project.saveCroppedIcon('project-1', 'data:image/png;base64,abc'))
        .resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith(
        'project:save-cropped-icon',
        'project-1',
        'data:image/png;base64,abc',
      );
    });
  });

  it('marshals explicit readonly previews without requesting a file write', async () => {
    await expect(api.file.preview('~/scratch notes.md')).resolves.toBe('bridge-result');
    expect(invoke).toHaveBeenCalledWith('file:preview', '~/scratch notes.md');
  });

  describe('plugin storage', () => {
    it('passes storage read requests as one request object', async () => {
      const request = { pluginId: 'plugin-1', scope: 'project', key: 'token', projectPath: '/demo' };

      await expect(api.plugin.storageRead(request)).resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith('plugin:storage-read', request);
    });

    it('marshals storage writes and preserves the value', async () => {
      const request = { pluginId: 'plugin-1', scope: 'global', key: 'settings', value: { enabled: true } };

      await expect(api.plugin.storageWrite(request)).resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith('plugin:storage-write', request);
    });

    it('uses the delete and list storage channels', async () => {
      const request = { pluginId: 'plugin-1', scope: 'global', key: 'settings' };
      const listRequest = { pluginId: 'plugin-1', scope: 'global' };
      invoke
        .mockResolvedValueOnce('delete-result')
        .mockResolvedValueOnce('list-result');

      await expect(api.plugin.storageDelete(request)).resolves.toBe('delete-result');
      await expect(api.plugin.storageList(listRequest)).resolves.toBe('list-result');

      expect(invoke).toHaveBeenNthCalledWith(1, 'plugin:storage-delete', request);
      expect(invoke).toHaveBeenNthCalledWith(2, 'plugin:storage-list', listRequest);
    });
  });

  describe('agents', () => {
    it('lists durable agents with the project path', async () => {
      await expect(api.agent.listDurable('/projects/demo')).resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith('agent:list-durable', '/projects/demo', undefined);
    });

    it('passes on a request for brief disposed agents', async () => {
      await api.agent.listDurable('/projects/demo', { briefDisposed: true });
      expect(invoke).toHaveBeenCalledWith('agent:list-durable', '/projects/demo', true);
    });

    it('creates durable agents with every positional option intact', async () => {
      await expect(api.agent.createDurable(
        '/projects/demo',
        'Builder',
        '#ff00aa',
        'model',
        true,
        'orchestrator',
        false,
        ['mcp-1'],
        { 'mcp-1': { mode: 'safe' } },
        { folderName: 'builder', branchName: 'builder/work', branchFrom: 'main' },
        { copyLegacyDefaults: true },
      )).resolves.toBe('bridge-result');

      expect(invoke).toHaveBeenCalledWith(
        'agent:create-durable',
        '/projects/demo',
        'Builder',
        '#ff00aa',
        'model',
        true,
        'orchestrator',
        false,
        ['mcp-1'],
        { 'mcp-1': { mode: 'safe' } },
        { folderName: 'builder', branchName: 'builder/work', branchFrom: 'main' },
        { copyLegacyDefaults: true },
      );
    });

    it('passes agent updates and returns the handler result', async () => {
      const updates = { name: 'Builder 2', emoji: 'rocket' };

      await expect(api.agent.updateDurable('/projects/demo', 'agent-1', updates))
        .resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith(
        'agent:update-durable',
        '/projects/demo',
        'agent-1',
        updates,
      );
    });

    it('marshals transcript page parameters in order', async () => {
      await expect(api.agent.readTranscriptPage('agent-1', 20, 10)).resolves.toBe('bridge-result');
      expect(invoke).toHaveBeenCalledWith(
        'agent:read-transcript-page',
        'agent-1',
        20,
        10,
      );
    });
  });

  describe('dev-only IPC guard', () => {
    async function withNodeEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
      const original = process.env.NODE_ENV;
      if (value === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = value;
      try {
        await fn();
      } finally {
        if (original === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = original;
      }
    }

    it('allows devSimulateUpdateRestart and onDevSimulateUpdateRestart in development mode', async () => {
      await withNodeEnv('development', async () => {
        const payload = { agentNames: { a1: 'Alpha' } };
        await expect(api.app.devSimulateUpdateRestart(payload)).resolves.toBe('bridge-result');
        expect(invoke).toHaveBeenCalledWith('app:dev-simulate-update-restart', payload);

        const callback = vi.fn();
        const unsubscribe = api.app.onDevSimulateUpdateRestart(callback);
        expect(ipcRenderer.on).toHaveBeenCalledWith('app:dev-simulate-update-restart', expect.any(Function));
        const listener = vi.mocked(ipcRenderer.on).mock.calls
          .find((call) => call[0] === 'app:dev-simulate-update-restart')![1];
        listener({} as never);
        expect(callback).toHaveBeenCalledTimes(1);

        unsubscribe();
        expect(ipcRenderer.removeListener).toHaveBeenCalledWith('app:dev-simulate-update-restart', listener);
      });
    });

    it('blocks dev-only APIs in production mode', async () => {
      await withNodeEnv('production', async () => {
        await expect(api.app.devSimulateUpdateRestart({ agentNames: {} })).rejects.toThrow('dev-only API');
        expect(invoke).not.toHaveBeenCalled();

        const unsubscribe = api.app.onDevSimulateUpdateRestart(vi.fn());
        expect(ipcRenderer.on).not.toHaveBeenCalled();
        unsubscribe();
        expect(ipcRenderer.removeListener).not.toHaveBeenCalled();
      });
    });

    it('blocks dev-only APIs when NODE_ENV is undefined', async () => {
      await withNodeEnv(undefined, async () => {
        await expect(api.app.devSimulateUpdateRestart({ agentNames: {} })).rejects.toThrow('dev-only API');
        expect(invoke).not.toHaveBeenCalled();

        const unsubscribe = api.app.onDevSimulateUpdateRestart(vi.fn());
        expect(ipcRenderer.on).not.toHaveBeenCalled();
        unsubscribe();
        expect(ipcRenderer.removeListener).not.toHaveBeenCalled();
      });
    });
  });

  describe('annexClient managed write parity (#4662)', () => {
    it('forwards PR 1 managed library and template writes with exact arguments', async () => {
      const createInput = { name: 'Block A', content: { kind: 'block' as const, content: 'text' } };
      await api.annexClient.managedCreatePart('sat-1', createInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-create-part', 'sat-1', createInput);

      const updateInput = { expectedRevision: 1, name: 'Block B' };
      await api.annexClient.managedUpdatePart('sat-1', 'part-1', updateInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-update-part', 'sat-1', 'part-1', updateInput);

      await api.annexClient.managedForkPart('sat-1', 'part-1');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-fork-part', 'sat-1', 'part-1');

      const forkInput = { name: 'Fork', agent: { projectId: 'p1', agentId: 'a1' } };
      await api.annexClient.managedForkPart('sat-1', 'part-1', forkInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-fork-part', 'sat-1', 'part-1', forkInput);

      const deleteInput = { expectedRevision: 2, mode: 'copy' as const };
      await api.annexClient.managedDeletePart('sat-1', 'part-1', deleteInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-delete-part', 'sat-1', 'part-1', deleteInput);

      const restoreInput = { revision: 1, expectedRevision: 2 };
      await api.annexClient.managedRestorePartRevision('sat-1', 'part-1', restoreInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-restore-part-revision', 'sat-1', 'part-1', restoreInput);

      await api.annexClient.managedDeleteTemplate('sat-1', 'tmpl-1');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-delete-template', 'sat-1', 'tmpl-1');

      const fromAgentInput = { name: 'Saved' };
      await api.annexClient.managedTemplateFromAgent('sat-1', 'p1', 'a1', fromAgentInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-template-from-agent', 'sat-1', 'p1', 'a1', fromAgentInput);
    });

    it('forwards PR 2 managed agent creation, switching, settings and cleanup writes with exact arguments', async () => {
      const createInput = { name: 'Nova', color: 'cyan', creationRequestId: 'req-1', settings: { access: 'ask' as const } };
      await api.annexClient.managedCreateAgent('sat-1', 'p1', createInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-create-agent', 'sat-1', 'p1', createInput);

      const convertInput = { keep: true };
      await api.annexClient.managedConvertAgent('sat-1', 'p1', 'a1', convertInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-convert-agent', 'sat-1', 'p1', 'a1', convertInput);

      const unmanageInput = { token: 'tok-1', restoreInstructions: false };
      await api.annexClient.managedUnmanageAgent('sat-1', 'p1', 'a1', unmanageInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-unmanage-agent', 'sat-1', 'p1', 'a1', unmanageInput);

      const applyInput = { settings: { model: null, effort: null } };
      await api.annexClient.managedApplySettings('sat-1', 'p1', 'a1', applyInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-apply-settings', 'sat-1', 'p1', 'a1', applyInput);

      const featuresInput = { on: false };
      await api.annexClient.managedSetClubhouseFeatures('sat-1', 'p1', 'a1', featuresInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-set-clubhouse-features', 'sat-1', 'p1', 'a1', featuresInput);

      const removeCopiesInput = { id: 'b1', expectedRevision: 2, expectedRemoved: 1 };
      await api.annexClient.managedRemovePersonaCopies('sat-1', 'p1', 'a1', removeCopiesInput);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-remove-persona-copies', 'sat-1', 'p1', 'a1', removeCopiesInput);
    });

    it('forwards PR 3 repository part and template review/import writes with exact arguments and explicit approvePermissions', async () => {
      const reviewPart = { key: 'block:guide' };
      await api.annexClient.managedReviewProjectPart('sat-1', 'p1', reviewPart);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-review-project-part', 'sat-1', 'p1', reviewPart);

      const addPart = { key: 'block:guide', hash: 'h1', choice: { mode: 'copy' as const, name: 'Guide' } };
      await api.annexClient.managedAddProjectPart('sat-1', 'p1', addPart);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-add-project-part', 'sat-1', 'p1', addPart);

      const updatePart = { expectedRevision: 1, hash: 'h2' };
      await api.annexClient.managedUpdateProjectPart('sat-1', 'p1', 'part-1', updatePart);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-update-project-part', 'sat-1', 'p1', 'part-1', updatePart);

      const keepPart = { hash: 'h2' };
      await api.annexClient.managedKeepProjectPart('sat-1', 'p1', 'part-1', keepPart);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-keep-project-part', 'sat-1', 'p1', 'part-1', keepPart);

      const reviewTpl = { key: 'starter', approvePermissions: false };
      await api.annexClient.managedReviewProjectTemplate('sat-1', 'p1', reviewTpl);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-review-project-template', 'sat-1', 'p1', reviewTpl);

      const addTpl = { key: 'starter', hash: 'h2', choice: { name: 'Starter', approvePermissions: true } };
      await api.annexClient.managedAddProjectTemplate('sat-1', 'p1', addTpl);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-add-project-template', 'sat-1', 'p1', addTpl);

      const updateTpl = { hash: 'h3', choice: { approvePermissions: false, targets: [{ projectId: 'p1', agentId: 'a1' }] } };
      await api.annexClient.managedUpdateProjectTemplate('sat-1', 'p1', 'tmpl-1', updateTpl);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-update-project-template', 'sat-1', 'p1', 'tmpl-1', updateTpl);

      const keepTpl = { hash: 'h3' };
      await api.annexClient.managedKeepProjectTemplate('sat-1', 'p1', 'tmpl-1', keepTpl);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-keep-project-template', 'sat-1', 'p1', 'tmpl-1', keepTpl);

      await api.annexClient.projectClubhouseFiles('sat-1', 'p1');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-clubhouse-files', 'sat-1', 'p1');

      const wrapper = { binary: 'wrap', separator: '--', orchestratorMap: {} };
      await api.annexClient.projectWriteLaunchWrapper('sat-1', 'p1', wrapper);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-write-launch-wrapper', 'sat-1', 'p1', wrapper);

      await api.annexClient.projectWriteLaunchWrapper('sat-1', 'p1', null);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-write-launch-wrapper', 'sat-1', 'p1');

      const catalog = [{ id: 'ado', name: 'ADO', description: 'Boards' }];
      await api.annexClient.projectWriteMcpCatalog('sat-1', 'p1', catalog);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-write-mcp-catalog', 'sat-1', 'p1', catalog);

      await api.annexClient.projectWriteDefaultMcps('sat-1', 'p1', ['ado']);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-write-default-mcps', 'sat-1', 'p1', ['ado']);

      const linkOp = { type: 'link' as const, a: 'p1', b: 'p2' };
      await api.annexClient.projectLinksApply('sat-1', linkOp);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-links-apply', 'sat-1', linkOp);

      await api.annexClient.projectReset('sat-1', 'p1', 'Alpha');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-reset', 'sat-1', 'p1', 'Alpha');

      await api.annexClient.projectImportRetireReview('sat-1', 'dispatcher', 'imp-1', '/projects/repo');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-import-retire-review', 'sat-1', 'dispatcher', 'imp-1', '/projects/repo');

      await api.annexClient.projectImportRetire('sat-1', 'rev-1');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:project-import-retire', 'sat-1', 'rev-1');
    });

    it('invokes the 6 #4677 group-project parity channels with no undefined trailing args', async () => {
      const REMOTE_FP = 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99';
      await api.annexClient.gpAddMember('sat-1', 'gp_1', 'a1');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:gp-add-member', 'sat-1', 'gp_1', 'a1');

      await api.annexClient.gpExcludeMember('sat-1', 'gp_1', 'a1');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:gp-exclude-member', 'sat-1', 'gp_1', 'a1');

      await api.annexClient.gpConfirmUnlinkedMembers('sat-1', 'gp_1', ['a1']);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:gp-confirm-unlinked-members', 'sat-1', 'gp_1', { confirmLeaving: ['a1'] });

      await api.annexClient.gpSetAutomaticMembership('sat-1', 'gp_1', { autoJoin: false, includeLinkedComputers: true });
      expect(invoke).toHaveBeenLastCalledWith('annex-client:gp-set-automatic-membership', 'sat-1', 'gp_1', { autoJoin: false, includeLinkedComputers: true });

      await api.annexClient.gpCreateHosts('sat-1');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:gp-create-hosts', 'sat-1');

      const opts = { scope: { level: 'app' as const, reach: 'network' as const } };
      await api.annexClient.gpCreateOnHost('sat-1', REMOTE_FP, 'Squad', opts);
      expect(invoke).toHaveBeenLastCalledWith('annex-client:gp-create-on-host', 'sat-1', REMOTE_FP, 'Squad', opts);

      await api.annexClient.gpCreateOnHost('sat-1', REMOTE_FP, 'Squad', opts, 'rc_1');
      expect(invoke).toHaveBeenLastCalledWith('annex-client:gp-create-on-host', 'sat-1', REMOTE_FP, 'Squad', opts, 'rc_1');
    });

    it('invokes exact-plan human hook governance and the paired-host proxy', async () => {
      await api.managed.listPluginHooks('/repo', 'agent');
      expect(invoke).toHaveBeenLastCalledWith('managed:list-plugin-hooks', '/repo', 'agent');
      const request = { action: 'propose' as const, pluginId: 'plugin', constituentKey: 'hook' };
      await api.managed.pluginHookAction('/repo', 'agent', request);
      expect(invoke).toHaveBeenLastCalledWith('managed:plugin-hook-action', '/repo', 'agent', request);
      await api.annexClient.managedHooks('host', { projectId: 'project', agentId: 'agent' }, { version: 1, action: 'status' });
      expect(invoke).toHaveBeenLastCalledWith('annex-client:managed-hooks', 'host', { projectId: 'project', agentId: 'agent' }, { version: 1, action: 'status' });
    });

    it('invokes host-only bundled MCP governance without approval or execution values', async () => {
      await api.managed.listPluginMcpGovernance('/repo', 'agent');
      expect(invoke).toHaveBeenLastCalledWith('managed:list-plugin-mcp-governance', '/repo', 'agent');
      await api.managed.proposePluginMcp('/repo', 'agent', 'plugin', 'child');
      expect(invoke).toHaveBeenLastCalledWith('managed:propose-plugin-mcp', '/repo', 'agent', 'plugin', 'child');
      await api.managed.reviewPluginMcp('/repo', 'agent', 'plugin', 'child', 'record', 'digest');
      expect(invoke).toHaveBeenLastCalledWith('managed:review-plugin-mcp', '/repo', 'agent', 'plugin', 'child', 'record', 'digest');
      await api.managed.revokePluginMcp('/repo', 'agent', 'plugin', 'child', 'record');
      expect(invoke).toHaveBeenLastCalledWith('managed:revoke-plugin-mcp', '/repo', 'agent', 'plugin', 'child', 'record');
    });

    it('invokes the managed plugin and live setup preview IPC channels (#6004)', async () => {
      const request = { pluginId: 'plug-1', operation: 'rollback' as const, revision: 1 };
      await api.managed.previewPluginImpact(request);
      expect(invoke).toHaveBeenLastCalledWith('managed:preview-plugin-impact', request);
      await api.managed.commitPluginImpact('plug-1', 'token', 'digest');
      expect(invoke).toHaveBeenLastCalledWith('managed:commit-plugin-impact', 'plug-1', 'token', 'digest');
      const target = { kind: 'template' as const, templateId: 'template-1' };
      await api.managed.forkPlugin('plug-1', target, 'Mine');
      expect(invoke).toHaveBeenLastCalledWith('managed:fork-plugin', 'plug-1', target, 'Mine');
      await api.managed.listPlugins();
      expect(invoke).toHaveBeenLastCalledWith('managed:list-plugins');

      await api.managed.inspectPlugin('plug-1');
      expect(invoke).toHaveBeenLastCalledWith('managed:inspect-plugin', 'plug-1');

      await api.managed.discoverPlugins('/repo');
      expect(invoke).toHaveBeenLastCalledWith('managed:discover-plugins', '/repo');

      await api.managed.previewPluginImport('/repo', 'cand-1', 'My Plugin');
      expect(invoke).toHaveBeenLastCalledWith('managed:preview-plugin-import', '/repo', 'cand-1', 'My Plugin');

      await api.managed.importPlugin('/repo', 'cand-1', 'My Plugin');
      expect(invoke).toHaveBeenLastCalledWith('managed:import-plugin', '/repo', 'cand-1', 'My Plugin');

      const previewInput = { setup: { blocks: ['b1'], skills: [], mcps: [], plugins: [] }, provider: 'antigravity-cli' };
      await api.managed.previewSetup(previewInput);
      expect(invoke).toHaveBeenLastCalledWith('managed:preview-setup', previewInput);
    });
  });
});


it('never exposes the app bridge to a subframe', async () => {
  vi.resetModules(); exposeInMainWorld.mockClear();
  Object.defineProperty(process, 'isMainFrame', { value: false, configurable: true });
  try { await import('./index'); expect(exposeInMainWorld).not.toHaveBeenCalled(); }
  finally { Object.defineProperty(process, 'isMainFrame', { value: true, configurable: true }); }
});
