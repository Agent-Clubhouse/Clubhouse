import { describe, expect, it, vi } from 'vitest';
import type { CliConfigProvider, CliConfigScopes } from '../../shared/cli-config-scopes';
import type { DurableAgentConfig, Project } from '../../shared/types';
import {
  ANNEX_AGENT_READS_LIMITS,
  createAnnexAgentReadsParityHost,
  redactHomePathForRemote,
  sanitizeCliConfigScopesForRemote,
  type AnnexAgentReadsParityDeps,
} from './annex-agent-reads-parity';
import { CLI_CONFIG_KEYS } from './cli-config-scopes';

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj-1',
    name: 'Project One',
    path: '/workspace/proj-1',
    ...overrides,
  };
}

function makeAgent(overrides: Partial<DurableAgentConfig> = {}): DurableAgentConfig {
  return {
    id: 'agent-1',
    name: 'Agent One',
    color: 'blue',
    createdAt: '2026-01-01T00:00:00Z',
    orchestrator: 'claude-code',
    ...overrides,
  };
}

function makeDeps(overrides: Partial<AnnexAgentReadsParityDeps> = {}): AnnexAgentReadsParityDeps {
  const project = makeProject();
  const agent = makeAgent();
  return {
    buildSummaryInstruction: vi.fn((agentId: string) =>
      `When you have completed the task, before exiting write a file to /tmp/clubhouse-summary-${agentId}.json`),
    projectRegistryMutationState: vi.fn(() => ({ generation: 1, pending: false })),
    peekProjectsChecked: vi.fn(async () => ({ readable: true, projects: [project] })),
    peekDurableConfigsChecked: vi.fn(async () => ({ readable: true, agents: [agent] })),
    captureReadOnlyAgentTargetWitness: vi.fn(() => ({ current: () => true })),
    readOnlyWorktreeFile: vi.fn(async () => ({ state: 'missing' })),
    readCliConfigScopes: vi.fn(async (): Promise<CliConfigScopes> => ({
      status: 'ok',
      scopes: [
        {
          scope: 'managed',
          owner: 'admin',
          readOnly: true,
          label: 'Managed policy file',
          file: '/Library/Application Support/ClaudeCode/managed-settings.json',
          state: 'missing',
          values: [],
        },
        {
          scope: 'global',
          owner: 'user',
          readOnly: true,
          label: 'Global user configuration',
          file: '/Users/alice/.claude/settings.json',
          state: 'ok',
          values: [{ key: 'model', value: '"claude-sonnet-4-6"' }],
        },
      ],
    })),
    allowedCliConfigKeys: vi.fn((provider: CliConfigProvider) => CLI_CONFIG_KEYS[provider]),
    homeDir: vi.fn(() => '/Users/alice'),
    envRoots: vi.fn(() => ({})),
    ...overrides,
  };
}

describe('annex-agent-reads-parity (#4013)', () => {
  describe('getSummaryInstruction', () => {
    it('returns the summary instruction for a valid agent id and redacts home paths and tokens', async () => {
      const deps = makeDeps({
        homeDir: () => 'C:\\Users\\alice',
        buildSummaryInstruction: (id) =>
          `Write summary to C:/Users/alice/AppData/Local/Temp/clubhouse-summary-${id}.json token=sk-ant-1234567890abcdef1234`,
      });
      const host = createAnnexAgentReadsParityHost(deps);

      const reply = await host.getSummaryInstruction('quick_123', () => true);
      expect(reply.status).toBe(200);
      const body = reply.body as { instruction: string };
      expect(body.instruction).toContain('~/AppData/Local/Temp/clubhouse-summary-quick_123.json');
      expect(body.instruction).not.toContain('alice');
      expect(body.instruction).not.toContain('sk-ant-1234567890abcdef1234');
      expect(body.instruction).toContain('<redacted>');
    });

    it('rejects malformed, traversal, and oversized agent ids', async () => {
      const deps = makeDeps();
      const host = createAnnexAgentReadsParityHost(deps);

      for (const bad of ['', '.', '..', 'a..b', '%2e%2e', 'a%2Fb', '%E0%A4%A', 'x'.repeat(241)]) {
        const reply = await host.getSummaryInstruction(bad, () => true);
        expect(reply, `bad=${bad}`).toEqual({ status: 400, body: { error: 'invalid_id' } });
      }
      expect(deps.buildSummaryInstruction).not.toHaveBeenCalled();
    });

    it('returns 403 when authorization is revoked before or during the read', async () => {
      const deps = makeDeps();
      const host = createAnnexAgentReadsParityHost(deps);

      expect(await host.getSummaryInstruction('quick_1', () => false)).toEqual({
        status: 403,
        body: { error: 'authorization_revoked' },
      });

      let auth = true;
      const revokingHost = createAnnexAgentReadsParityHost(makeDeps({
        buildSummaryInstruction: () => {
          auth = false;
          return 'Write summary';
        },
      }));
      expect(await revokingHost.getSummaryInstruction('quick_1', () => auth)).toEqual({
        status: 403,
        body: { error: 'authorization_revoked' },
      });
    });

    it('caps summary instruction UTF-8 response bytes', async () => {
      const host = createAnnexAgentReadsParityHost(makeDeps({
        buildSummaryInstruction: () => 'x'.repeat(ANNEX_AGENT_READS_LIMITS.summaryInstructionMaxResponseBytes + 1),
      }));
      expect(await host.getSummaryInstruction('quick_1', () => true)).toEqual({
        status: 500,
        body: { error: 'response_too_large' },
      });
    });
  });

  describe('readCliConfigScopes', () => {
    it('returns sanitized CliConfigScopes with home paths, env roots, non-allowlisted keys and tokens scrubbed', async () => {
      const deps = makeDeps({
        homeDir: () => '/Users/alice',
        envRoots: () => ({
          claudeConfigDir: '/Users/alice/secret-claude-dir',
          programFiles: 'C:\\CustomProgramFiles',
        }),
        readCliConfigScopes: vi.fn(async () => ({
          status: 'ok' as const,
          scopes: [
            {
              scope: 'managed' as const,
              owner: 'admin' as const,
              readOnly: true as const,
              label: 'Managed policy file',
              file: 'C:\\CustomProgramFiles\\ClaudeCode\\managed-settings.json',
              state: 'ok' as const,
              values: [
                { key: 'model', value: '"claude-opus-4-6"' },
                { key: 'apiKeyHelper', value: '"should-be-dropped"' },
              ],
            },
            {
              scope: 'global' as const,
              owner: 'user' as const,
              readOnly: true as const,
              label: 'Global user configuration',
              file: '/Users/alice/secret-claude-dir/settings.json',
              state: 'ok' as const,
              values: [
                { key: 'theme', value: '"dark"' },
                { key: 'outputStyle', value: '"/Users/alice/private-style"' },
                { key: 'language', value: '"Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456789"' },
              ],
            },
          ],
        })),
      });
      const host = createAnnexAgentReadsParityHost(deps);

      const reply = await host.readCliConfigScopes('proj-1', 'agent-1', () => true);
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({
        status: 'ok',
        scopes: [
          {
            scope: 'managed',
            owner: 'admin',
            readOnly: true,
            label: 'Managed policy file',
            file: '%ProgramFiles%/ClaudeCode/managed-settings.json',
            state: 'ok',
            values: [{ key: 'model', value: '"claude-opus-4-6"' }],
          },
          {
            scope: 'global',
            owner: 'user',
            readOnly: true,
            label: 'Global user configuration',
            file: '$CLAUDE_CONFIG_DIR/settings.json',
            state: 'ok',
            values: [
              { key: 'theme', value: '"dark"' },
              { key: 'outputStyle', value: '[redacted]' },
              { key: 'language', value: '[redacted]' },
            ],
          },
        ],
      });
      expect(JSON.stringify(reply.body)).not.toContain('alice');
      expect(JSON.stringify(reply.body)).not.toContain('secret-claude-dir');
      expect(JSON.stringify(reply.body)).not.toContain('CustomProgramFiles');
      expect(JSON.stringify(reply.body)).not.toContain('apiKeyHelper');
      expect(JSON.stringify(reply.body)).not.toContain('eyJhbGci');
    });

    it('sanitizes default home-based and unknown user paths safely', () => {
      const sanitized = sanitizeCliConfigScopesForRemote(
        {
          status: 'ok',
          scopes: [
            {
              scope: 'global',
              owner: 'user',
              readOnly: true,
              label: 'Global user configuration',
              file: '/Users/alice/.codex/config.toml',
              state: 'ok',
              values: [],
            },
            {
              scope: 'global',
              owner: 'user',
              readOnly: true,
              label: 'Global user configuration',
              file: '/var/custom-secret-dir/settings.json',
              state: 'ok',
              values: [],
            },
          ],
        },
        'codex-cli',
        new Set(CLI_CONFIG_KEYS['codex-cli']),
        '/Users/alice',
        {},
      );
      expect(sanitized.scopes[0].file).toBe('~/.codex/config.toml');
      expect(sanitized.scopes[1].file).toBe('<user-config>/settings.json');
      expect(redactHomePathForRemote('/Users/alice/foo and /Users/alice2/bar', '/Users/alice')).toBe('~/foo and /Users/alice2/bar');
    });

    it('falls back to legacy .clubhouse/settings.json and refuses if signature drifts mid-read', async () => {
      const settingsJson = new TextEncoder().encode(JSON.stringify({ orchestrator: 'codex-cli' }));
      const changedJson = new TextEncoder().encode(JSON.stringify({ orchestrator: 'copilot-cli' }));
      const readOnlyWorktreeFile = vi.fn()
        .mockResolvedValueOnce({ state: 'ok', bytes: settingsJson })
        .mockResolvedValueOnce({ state: 'ok', bytes: settingsJson });

      const deps = makeDeps({
        peekProjectsChecked: vi.fn(async () => ({ readable: true, projects: [makeProject({ orchestrator: undefined })] })),
        peekDurableConfigsChecked: vi.fn(async () => ({ readable: true, agents: [makeAgent({ orchestrator: undefined })] })),
        readOnlyWorktreeFile,
        readCliConfigScopes: vi.fn(async (provider: CliConfigProvider): Promise<CliConfigScopes> => {
          expect(provider).toBe('codex-cli');
          return { status: 'ok', scopes: [] };
        }),
      });
      const host = createAnnexAgentReadsParityHost(deps);
      expect(await host.readCliConfigScopes('proj-1', 'agent-1', () => true)).toEqual({
        status: 200,
        body: { status: 'ok', scopes: [] },
      });

      // Signature drift during readCliConfigScopes -> unavailable
      readOnlyWorktreeFile
        .mockResolvedValueOnce({ state: 'ok', bytes: settingsJson })
        .mockResolvedValueOnce({ state: 'ok', bytes: changedJson });
      expect(await host.readCliConfigScopes('proj-1', 'agent-1', () => true)).toEqual({
        status: 200,
        body: { status: 'unavailable', scopes: [] },
      });
    });

    it('returns unsupported for unsupported providers and unavailable for missing, disposed, pending, or drifted targets', async () => {
      // Unsupported provider
      const unsupportedHost = createAnnexAgentReadsParityHost(makeDeps({
        peekDurableConfigsChecked: vi.fn(async () => ({ readable: true, agents: [makeAgent({ orchestrator: 'antigravity-cli' })] })),
      }));
      expect(await unsupportedHost.readCliConfigScopes('proj-1', 'agent-1', () => true)).toEqual({
        status: 200,
        body: { status: 'unsupported', scopes: [] },
      });

      // Pending mutation
      const pendingHost = createAnnexAgentReadsParityHost(makeDeps({
        projectRegistryMutationState: () => ({ generation: 1, pending: true }),
      }));
      expect(await pendingHost.readCliConfigScopes('proj-1', 'agent-1', () => true)).toEqual({
        status: 200,
        body: { status: 'unavailable', scopes: [] },
      });

      // Disposed agent
      const disposedHost = createAnnexAgentReadsParityHost(makeDeps({
        peekDurableConfigsChecked: vi.fn(async () => ({
          readable: true,
          agents: [makeAgent({ disposedAt: '2026-02-01T00:00:00Z' })],
        })),
      }));
      expect(await disposedHost.readCliConfigScopes('proj-1', 'agent-1', () => true)).toEqual({
        status: 200,
        body: { status: 'unavailable', scopes: [] },
      });

      // Witness invalidated during readCliConfigScopes
      let witnessOk = true;
      const driftedHost = createAnnexAgentReadsParityHost(makeDeps({
        captureReadOnlyAgentTargetWitness: () => ({ current: () => witnessOk }),
        readCliConfigScopes: async () => {
          witnessOk = false;
          return { status: 'ok', scopes: [] };
        },
      }));
      expect(await driftedHost.readCliConfigScopes('proj-1', 'agent-1', () => true)).toEqual({
        status: 200,
        body: { status: 'unavailable', scopes: [] },
      });
    });

    it('rejects invalid ids with 400 and returns 403 when revoked mid-flight', async () => {
      const deps = makeDeps();
      const host = createAnnexAgentReadsParityHost(deps);

      expect(await host.readCliConfigScopes('..', 'agent-1', () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
      expect(await host.readCliConfigScopes('proj-1', 'a..b', () => true)).toEqual({ status: 400, body: { error: 'invalid_id' } });
      expect(deps.peekProjectsChecked).not.toHaveBeenCalled();

      let auth = true;
      const revokingHost = createAnnexAgentReadsParityHost(makeDeps({
        readCliConfigScopes: async () => {
          auth = false;
          return { status: 'ok', scopes: [] };
        },
      }));
      expect(await revokingHost.readCliConfigScopes('proj-1', 'agent-1', () => auth)).toEqual({
        status: 403,
        body: { error: 'authorization_revoked' },
      });
    });

    it('caps CLI config scopes response size in UTF-8 bytes', async () => {
      const manyScopes = Array.from({ length: 1500 }, (_, i) => ({
        scope: 'global' as const,
        owner: 'user' as const,
        readOnly: true as const,
        label: 'Global user configuration '.repeat(8),
        file: `~/.claude/settings-${i}.json`,
        state: 'ok' as const,
        values: [],
      }));
      const host = createAnnexAgentReadsParityHost(makeDeps({
        readCliConfigScopes: async () => ({ status: 'ok', scopes: manyScopes }),
      }));
      expect(await host.readCliConfigScopes('proj-1', 'agent-1', () => true)).toEqual({
        status: 500,
        body: { error: 'response_too_large' },
      });
    });
  });
});
