import { describe, expect, it, vi } from 'vitest';
import type { CliConfigProvider, CliConfigScopes } from '../../shared/cli-config-scopes';
import type { DurableAgentConfig, Project } from '../../shared/types';
import {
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

    const UNAVAILABLE = { status: 200, body: { status: 'unavailable', scopes: [] } };
    const REVOKED = { status: 403, body: { error: 'authorization_revoked' } };
    const read = (deps: Partial<AnnexAgentReadsParityDeps>, authorized = () => true) => createAnnexAgentReadsParityHost(makeDeps(deps)).readCliConfigScopes('proj-1', 'agent-1', authorized);
    const settings = (text: string) => ({ state: 'ok', bytes: new TextEncoder().encode(text) });
    /** An agent and a project that name no CLI, so that the project's old settings file decides. */
    const undecided: Partial<AnnexAgentReadsParityDeps> = {
      peekDurableConfigsChecked: async () => ({ readable: true, agents: [makeAgent({ orchestrator: undefined })] }),
      readOnlyWorktreeFile: async () => settings('{"orchestrator":"codex-cli"}'),
    };
    const ALL = { ...makeDeps(), ...undecided } as Record<string, (...args: unknown[]) => unknown>;
    const WAITS = ['projectRegistryMutationState', 'peekProjectsChecked', 'peekDurableConfigsChecked', 'captureReadOnlyAgentTargetWitness', 'readOnlyWorktreeFile', 'readCliConfigScopes', 'allowedCliConfigKeys', 'envRoots'];

    it.each(WAITS)('answers nobody whose access ended with %s, and a failure there as unavailable', async (name) => {
      for (const fails of [false, true]) {
        for (let at = 1; ; at += 1) {
          let still = true;
          let count = 0;
          const reply = (ends: boolean) => read({ ...undecided, [name]: async (...args: unknown[]) => {
            count += 1;
            if (count === at) {
              still = !ends;
              if (fails) throw new Error('EIO /Users/someone');
            }
            return ALL[name](...args);
          } }, () => still);
          const ended = await reply(true);
          if (count < at) { expect(at).toBeGreaterThan(1); break; }
          expect(ended).toEqual(REVOKED);
          count = 0;
          still = true;
          if (fails) expect(await reply(false)).toEqual(UNAVAILABLE);
        }
      }
    });

    it('answers nothing about a project or an agent that changed at any point of the read', async () => {
      const state = { generation: 1, pending: false };
      for (const change of [{ generation: 2, pending: false }, { generation: 1, pending: true }]) {
        let reads = 0;
        expect((await read({ ...undecided, projectRegistryMutationState: () => { reads += 1; return state; } })).body).toMatchObject({ status: 'ok' });
        expect(reads).toBeGreaterThan(4);
        for (let at = 2; at <= reads; at += 1) {
          let count = 0;
          expect(await read({ ...undecided, projectRegistryMutationState: () => { count += 1; return count === at ? change : state; } })).toEqual(UNAVAILABLE);
          expect(count).toBe(at);
        }
      }
      for (const name of ['readOnlyWorktreeFile', 'readCliConfigScopes', 'allowedCliConfigKeys', 'envRoots']) {
        let same = true;
        expect(await read({ ...undecided, captureReadOnlyAgentTargetWitness: () => ({ current: () => same }), [name]: async (...args: unknown[]) => { same = false; return ALL[name](...args); } })).toEqual(UNAVAILABLE);
      }
    });

    it('reads only for one readable agent of one readable project', async () => {
      const strict = makeDeps();
      await createAnnexAgentReadsParityHost(strict).readCliConfigScopes('proj-1', 'agent-1', () => true);
      expect(strict.peekProjectsChecked).toHaveBeenCalledWith({ strict: true });
      expect(strict.peekDurableConfigsChecked).toHaveBeenCalledWith('/workspace/proj-1', { strict: true });
      const readCliConfigScopes = vi.fn();
      const refused: Array<Partial<AnnexAgentReadsParityDeps>> = [
        { peekProjectsChecked: async () => ({ readable: false, projects: [makeProject()] }) },
        { peekProjectsChecked: async () => ({ readable: true, projects: [makeProject({ id: 'other' })] }) },
        { peekProjectsChecked: async () => ({ readable: true, projects: [makeProject(), makeProject()] }) },
        { peekDurableConfigsChecked: async () => ({ readable: false, agents: [makeAgent()] }) },
        { peekDurableConfigsChecked: async () => ({ readable: true, agents: [makeAgent({ id: 'other' })] }) },
        { peekDurableConfigsChecked: async () => ({ readable: true, agents: [makeAgent(), makeAgent()] }) },
        { peekDurableConfigsChecked: async () => ({ readable: true, agents: [makeAgent({ creation: { state: 'failed' } as never })] }) },
        { peekDurableConfigsChecked: async () => ({ readable: true, agents: [makeAgent({ createdAt: '' })] }) },
      ];
      for (const deps of refused) expect(await read({ ...deps, readCliConfigScopes })).toEqual(UNAVAILABLE);
      expect(readCliConfigScopes).not.toHaveBeenCalled();
    });

    it('asks the agent, then its project, then the old settings file which CLI it is', async () => {
      const providerOf = async (agent: string | undefined, project: string | undefined, file: { state: string; bytes?: Uint8Array }) => {
        const readCliConfigScopes = vi.fn(async (): Promise<CliConfigScopes> => ({ status: 'ok', scopes: [] }));
        const readOnlyWorktreeFile = vi.fn(async () => file);
        const reply = await read({
          peekProjectsChecked: async () => ({ readable: true, projects: [makeProject({ orchestrator: project })] }),
          peekDurableConfigsChecked: async () => ({ readable: true, agents: [makeAgent({ orchestrator: agent })] }),
          readOnlyWorktreeFile, readCliConfigScopes,
        });
        if (agent || project) expect(readOnlyWorktreeFile).not.toHaveBeenCalled();
        else expect(readOnlyWorktreeFile).toHaveBeenCalledWith('/workspace/proj-1', '.clubhouse/settings.json', 256 * 1024);
        return readCliConfigScopes.mock.calls.length ? (readCliConfigScopes.mock.calls as unknown[][])[0][0] : (reply.body as CliConfigScopes).status;
      };
      const codex = settings('{"orchestrator":"codex-cli"}');
      expect(await providerOf('copilot-cli', 'codex-cli', codex)).toBe('copilot-cli');
      expect(await providerOf(undefined, 'copilot-cli', codex)).toBe('copilot-cli');
      expect(await providerOf(undefined, undefined, codex)).toBe('codex-cli');
      for (const file of [{ state: 'missing' }, settings('{}'), settings('{"orchestrator":""}'), settings('{"orchestrator":null}')]) expect(await providerOf(undefined, undefined, file)).toBe('claude-code');
      expect(await providerOf(undefined, undefined, settings('{"orchestrator":"other-cli"}'))).toBe('unsupported');
      const unreadable = [{ state: 'too-large' }, { state: 'ok' }, settings('[]'), settings('null'), settings('{'), settings('{"orchestrator":5}'), { ...codex, state: 'too-large' }, { state: 'ok', bytes: new Uint8Array([...codex.bytes.slice(0, -2), 0xff, ...codex.bytes.slice(-2)]) }];
      for (const file of unreadable) expect(await providerOf(undefined, undefined, file)).toBe('unavailable');
    });
  });
});
