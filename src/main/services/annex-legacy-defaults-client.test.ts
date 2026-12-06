import { describe, expect, it, vi } from 'vitest';
import {
  copyRemoteLegacyDefaultsIntoAgent,
  describeRemoteLegacyDefaults,
  importRemoteLegacyDefaults,
  previewRemoteLegacyDefaultsCopy,
  previewRemoteLegacyDefaultsCopyNew,
  previewRemoteLegacyDefaultsImport,
  type LegacyDefaultsParityTransport,
} from './annex-legacy-defaults-client';

function jsonReply(status: number, body: unknown) {
  return { status, body: Buffer.from(JSON.stringify(body), 'utf8') };
}

describe('annex-legacy-defaults client', () => {
  it('calls exact routes, validates responses, and omits orchestrator query when undefined', async () => {
    const transport = vi.fn<LegacyDefaultsParityTransport>(async (_machine, req) => {
      if (req.path === '/api/v1/projects/p1/legacy-defaults') {
        return jsonReply(200, {
          projectId: 'p1',
          summary: {
            hasValues: true,
            instructions: 'Rule',
            pluginInstructions: [],
            permissions: { allow: [], deny: [] },
            mcpServers: [],
            mcpJsonValid: true,
            mcpJson: '',
            commands: {},
            inheritingMcp: [],
            pluginsWithParts: [],
            plainAgents: [],
          },
        });
      }
      if (req.path === '/api/v1/projects/p1/legacy-defaults/import-preview') {
        return jsonReply(200, { projectId: 'p1', preview: { parts: [], notes: [] } });
      }
      if (req.path === '/api/v1/projects/p1/legacy-defaults/import') {
        return jsonReply(200, { projectId: 'p1', result: { created: [], existing: [], notes: [] } });
      }
      if (req.path === '/api/v1/projects/p1/agents/a1/legacy-defaults/copy-preview') {
        return jsonReply(200, { projectId: 'p1', agentId: 'a1', preview: { agentName: 'A1', cli: 'Claude Code', changes: [], blocked: null } });
      }
      if (req.path === '/api/v1/projects/p1/agents/a1/legacy-defaults/copy') {
        return jsonReply(200, { projectId: 'p1', agentId: 'a1', result: { agentName: 'A1', cli: 'Claude Code', changes: [], blocked: null } });
      }
      if (req.path.startsWith('/api/v1/projects/p1/legacy-defaults/new-agent-copy-preview?')) {
        return jsonReply(200, { projectId: 'p1', preview: { agentName: 'keen-heron', cli: 'Claude Code', changes: [], blocked: null } });
      }
      return jsonReply(404, { error: 'not_found' });
    });

    expect((await describeRemoteLegacyDefaults(transport, 'fp-1', 'p1')).hasValues).toBe(true);
    expect((await previewRemoteLegacyDefaultsImport(transport, 'fp-1', 'p1')).parts).toEqual([]);
    expect((await importRemoteLegacyDefaults(transport, 'fp-1', 'p1')).created).toEqual([]);
    expect((await previewRemoteLegacyDefaultsCopy(transport, 'fp-1', 'p1', 'a1')).agentName).toBe('A1');
    expect((await copyRemoteLegacyDefaultsIntoAgent(transport, 'fp-1', 'p1', 'a1')).agentName).toBe('A1');
    expect((await previewRemoteLegacyDefaultsCopyNew(transport, 'fp-1', 'p1', 'keen-heron')).agentName).toBe('keen-heron');
    expect((await previewRemoteLegacyDefaultsCopyNew(transport, 'fp-1', 'p1', 'keen-heron', 'codex-cli')).agentName).toBe('keen-heron');

    const paths = transport.mock.calls.map(([, req]) => `${req.method} ${req.path}`);
    expect(paths).toEqual([
      'GET /api/v1/projects/p1/legacy-defaults',
      'GET /api/v1/projects/p1/legacy-defaults/import-preview',
      'POST /api/v1/projects/p1/legacy-defaults/import',
      'GET /api/v1/projects/p1/agents/a1/legacy-defaults/copy-preview',
      'POST /api/v1/projects/p1/agents/a1/legacy-defaults/copy',
      'GET /api/v1/projects/p1/legacy-defaults/new-agent-copy-preview?name=keen-heron',
      'GET /api/v1/projects/p1/legacy-defaults/new-agent-copy-preview?name=keen-heron&orchestrator=codex-cli',
    ]);
  });

  it('rejects invalid inputs before transport and never echoes raw host refusal text', async () => {
    const transport = vi.fn<LegacyDefaultsParityTransport>(async () => jsonReply(403, { error: 'secret_internal_detail' }));

    await expect(describeRemoteLegacyDefaults(transport, 'fp-1', '../bad')).rejects.toThrow('Invalid remote project');
    await expect(copyRemoteLegacyDefaultsIntoAgent(transport, 'fp-1', 'p1', '../bad')).rejects.toThrow('Invalid remote agent');
    await expect(previewRemoteLegacyDefaultsCopyNew(transport, 'fp-1', 'p1', '../bad')).rejects.toThrow('Invalid agent name');
    await expect(previewRemoteLegacyDefaultsCopyNew(transport, 'fp-1', 'p1', 'keen-heron', '../bad')).rejects.toThrow('Invalid orchestrator');
    expect(transport).not.toHaveBeenCalled();

    await expect(describeRemoteLegacyDefaults(transport, 'fp-1', 'p1')).rejects.toThrow(/HTTP 403/);
    await expect(describeRemoteLegacyDefaults(transport, 'fp-1', 'p1')).rejects.not.toThrow(/secret_internal_detail/);
  });

  it('rejects mismatched projectId or agentId in host response', async () => {
    const mismatchTransport = vi.fn<LegacyDefaultsParityTransport>(async () => jsonReply(200, {
      projectId: 'other',
      agentId: 'a1',
      preview: { agentName: 'A1', cli: 'Claude Code', changes: [], blocked: null },
    }));
    await expect(previewRemoteLegacyDefaultsCopy(mismatchTransport, 'fp-1', 'p1', 'a1')).rejects.toThrow('Invalid legacy defaults copy preview');
  });

  it('maps 409 committed:true and agent_transition_busy to distinct errors instead of generic refusal', async () => {
    const committedTransport = vi.fn<LegacyDefaultsParityTransport>(async () => jsonReply(409, {
      error: 'legacy_defaults_committed_connection_changed',
      committed: true,
    }));
    await expect(importRemoteLegacyDefaults(committedTransport, 'fp-1', 'p1')).rejects.toThrow('legacy_defaults_committed_connection_changed');
    await expect(copyRemoteLegacyDefaultsIntoAgent(committedTransport, 'fp-1', 'p1', 'a1')).rejects.toThrow('legacy_defaults_committed_connection_changed');

    const busyTransport = vi.fn<LegacyDefaultsParityTransport>(async () => jsonReply(409, {
      error: 'agent_transition_busy',
    }));
    await expect(copyRemoteLegacyDefaultsIntoAgent(busyTransport, 'fp-1', 'p1', 'a1')).rejects.toThrow('The agent is changing state. Refresh before trying again.');
  });

  it('uses folder-name validation matching local validateAgentGitName (_helper allowed; . and Windows-reserved refused)', async () => {
    const transport = vi.fn<LegacyDefaultsParityTransport>(async () => jsonReply(200, {
      projectId: 'p1',
      preview: { agentName: '_helper', cli: 'Claude Code', changes: [], blocked: null },
    }));
    await expect(previewRemoteLegacyDefaultsCopyNew(transport, 'fp-1', 'p1', '.')).rejects.toThrow('Invalid agent name');
    await expect(previewRemoteLegacyDefaultsCopyNew(transport, 'fp-1', 'p1', 'CON')).rejects.toThrow('Invalid agent name');
    await expect(previewRemoteLegacyDefaultsCopyNew(transport, 'fp-1', 'p1', 'lpt1')).rejects.toThrow('Invalid agent name');
    expect(transport).not.toHaveBeenCalled();

    await expect(previewRemoteLegacyDefaultsCopyNew(transport, 'fp-1', 'p1', '_helper')).resolves.toMatchObject({ agentName: '_helper' });
  });
});
