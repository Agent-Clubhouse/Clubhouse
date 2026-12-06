import { describe, expect, it, vi } from 'vitest';
import {
  readRemoteCliConfigScopes,
  type AgentReadsTransport,
} from './annex-agent-reads-client';

function reply(status: number, body: unknown): AgentReadsTransport {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return vi.fn(async () => ({ status, body: Buffer.from(payload, 'utf8') }));
}

describe('annex-agent-reads-client (#4013)', () => {
  describe('readRemoteCliConfigScopes', () => {
    const validScopes = {
      status: 'ok' as const,
      scopes: [
        {
          scope: 'global' as const,
          owner: 'user' as const,
          readOnly: true as const,
          label: 'Global user configuration',
          file: '~/.claude/settings.json',
          state: 'ok' as const,
          values: [{ key: 'model', value: '"claude-sonnet-4-6"' }],
        },
      ],
    };

    it('requests the host route and returns exact CliConfigScopes shapes', async () => {
      const transport = reply(200, validScopes);
      expect(await readRemoteCliConfigScopes(transport, 'sat-fp', 'proj-1', 'agent-1')).toEqual(validScopes);
      expect(transport).toHaveBeenCalledWith('sat-fp', expect.objectContaining({
        method: 'GET',
        path: '/api/v1/projects/proj-1/agents/agent-1/cli-config-scopes',
      }));

      expect(await readRemoteCliConfigScopes(reply(200, { status: 'unavailable', scopes: [] }), 'sat-fp', 'proj-1', 'agent-1'))
        .toEqual({ status: 'unavailable', scopes: [] });
      expect(await readRemoteCliConfigScopes(reply(200, { status: 'unsupported', scopes: [] }), 'sat-fp', 'proj-1', 'agent-1'))
        .toEqual({ status: 'unsupported', scopes: [] });
    });

    it('rejects invalid ids before calling transport', async () => {
      const transport = reply(200, validScopes);
      await expect(readRemoteCliConfigScopes(transport, 'sat\nfp', 'proj-1', 'agent-1')).rejects.toThrow('Invalid remote host');
      await expect(readRemoteCliConfigScopes(transport, 'sat-fp', '../p', 'agent-1')).rejects.toThrow('Invalid remote project');
      await expect(readRemoteCliConfigScopes(transport, 'sat-fp', 'proj-1', '..')).rejects.toThrow('Invalid remote agent');
      expect(transport).not.toHaveBeenCalled();
    });

    it('rejects non-200 without echoing host error text and rejects malformed scope payloads', async () => {
      const err500 = await readRemoteCliConfigScopes(
        reply(500, { error: '/Users/secret/path' }),
        'sat-fp',
        'proj-1',
        'agent-1',
      ).catch((e: Error) => e);
      expect((err500 as Error).message).toContain('HTTP 500');
      expect((err500 as Error).message).not.toContain('/Users/secret/path');

      await expect(readRemoteCliConfigScopes(reply(200, { status: 'unavailable', scopes: validScopes.scopes }), 'sat-fp', 'p1', 'a1'))
        .rejects.toThrow('Invalid CLI config scopes');
      await expect(readRemoteCliConfigScopes(reply(200, { ...validScopes, extra: 1 }), 'sat-fp', 'p1', 'a1'))
        .rejects.toThrow('Invalid CLI config scopes');
      await expect(readRemoteCliConfigScopes(reply(200, {
        status: 'ok',
        scopes: [{ ...validScopes.scopes[0], readOnly: false }],
      }), 'sat-fp', 'p1', 'a1')).rejects.toThrow('Invalid CLI config scopes');
      await expect(readRemoteCliConfigScopes(reply(200, {
        status: 'ok',
        scopes: [{ ...validScopes.scopes[0], state: 'bogus' }],
      }), 'sat-fp', 'p1', 'a1')).rejects.toThrow('Invalid CLI config scopes');
    });
  });
});
