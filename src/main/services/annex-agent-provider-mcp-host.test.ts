import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { AGENT_PROVIDER_MCP, MISSING_PROVIDER_MCP_JSON, type AgentProviderMcpAdmission } from '../../shared/remote-agent-provider-mcp';
import * as files from './agent-provider-mcp-files';
import * as agentFiles from './annex-agent-file-host';
import { createAnnexAgentProviderMcp } from './annex-agent-provider-mcp-host';
import { HostOperationError } from './annex-host-operations';

const project = { id: 'project', name: 'Project', path: '/registered/project' };
const target = { projectId: project.id, agentId: 'selected' };
const owner = 'paired-user';
const projects = async () => ({ readable: true, projects: [project] });
const json = {
  provider: 'claude-code', relative: '.mcp.json',
  missing: true, content: MISSING_PROVIDER_MCP_JSON, next: '{"mcpServers":{"sample":{"command":"new"}}}',
};
const original = 'model = "keep"\n[mcp_servers.sample]\ncommand = "old" # local\n';
const toml = {
  provider: 'codex-cli', relative: '.codex/config.toml',
  missing: false, content: original, next: original.replace('"old"', '"new"'),
};

type Source = Awaited<ReturnType<typeof files.captureAgentProviderMcpFile>>;

function fixture(config = json) {
  const current = vi.fn<() => void>();
  const close = vi.fn(async () => {});
  const result = { saved: true, created: config.missing, cleanupFailed: false } as const;
  const replace = vi.fn<Source['replace']>(async (_content, fence) => { fence(); return result; });
  const source: Source = {
    projectId: project.id, revision: 'private-version', provider: config.provider, relative: config.relative,
    content: config.content, scope: 'agent-worktree', missing: config.missing, warning: undefined, editable: true,
    current: () => {}, publicationCurrent: () => {}, close, replace,
  };
  const capture = vi.fn<typeof files.captureAgentProviderMcpFile>(async () => ({ ...source }));
  const host = createAnnexAgentProviderMcp({ projects, capture });
  onTestFinished(() => host.operations.close());

  const read = () => host.read(target, owner, current);
  const admit = async (content = config.next) => {
    const { data: view } = await read();
    const { data } = await host.operations.admit(owner, { target, revision: view.revision, content }, current);
    return { view, data };
  };
  const submit = async ({ operation, admission }: AgentProviderMcpAdmission) => {
    let work: Promise<void> | undefined;
    await host.operations.submit(owner, { operation, admission }, current, pending => { work = pending; });
    await work;
    return host.operations.status(owner, operation, current);
  };
  return { read, admit, submit, source, replace, capture, current, close, result };
}

describe('provider MCP review', () => {
  it('defaults to the project registry and the provider file capture', async () => {
    const current = vi.fn<() => void>();
    const refusal = new HostOperationError('agent_provider_mcp_changed');
    const registry = vi.spyOn(agentFiles, 'readProjects').mockImplementation(projects);
    const capture = vi.spyOn(files, 'captureAgentProviderMcpFile').mockRejectedValue(refusal);
    const host = createAnnexAgentProviderMcp();
    onTestFinished(() => host.operations.close());

    await expect(host.read(target, owner, current)).rejects.toBe(refusal);
    expect(registry).toHaveBeenCalledOnce();
    expect(capture).toHaveBeenCalledExactlyOnceWith(project.path, target.agentId, current);
  });

  it.each([json, toml])('reads, reviews and saves the exact $provider proposal', async config => {
    const { admit, submit, replace, result, capture, close, current } = fixture(config);
    const { provider, relative, content, next } = config;
    const details = { provider, relative, scope: 'agent-worktree', missing: config.missing };
    const { view, data } = await admit();
    expect(view).toStrictEqual({
      version: 1, target, ...details, content, editable: true, revision: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(capture).toHaveBeenNthCalledWith(1, project.path, target.agentId, current);
    expect(capture).toHaveBeenNthCalledWith(2, project.path, target.agentId, current);
    expect(data.summary).toStrictEqual({ ...details, content: next });
    expect(replace).not.toHaveBeenCalled();

    const receipt = await submit(data);
    expect(receipt).toStrictEqual({ operation: data.operation, subject: target, state: 'settled', applied: true, result });
    expect(AGENT_PROVIDER_MCP.isReceipt(receipt, target, data.operation)).toBe(true);
    expect(replace).toHaveBeenCalledExactlyOnceWith(next, expect.any(Function));
    expect(capture).toHaveBeenCalledTimes(3);
    expect(close).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['malformed JSON', json, '{', 'invalid_json'],
    ['a missing command', json, '{"mcpServers":{"private":{"command":""}}}', 'invalid_json'],
    ['malformed TOML', toml, '[broken', 'invalid_toml'],
    // A new value cannot introduce CRLF, even when the resulting TOML is well-formed.
    ['new CRLF inside a TOML value', { ...toml, content: original + 'args = ["one"]' }, original + 'args = [\r\n"two"\r\n]', 'invalid_toml'],
    ['a model change', toml, original.replace('"keep"', '"changed"'), 'invalid_toml'],
    ['a comment edit', toml, original.replace('# local', '# edited'), 'invalid_toml'],
  ] as const)('refuses %s at review', async (_label, config, content, reason) => {
    const { admit, replace } = fixture(config);
    const rejected = admit(content);
    await expect(rejected).rejects.toBeInstanceOf(HostOperationError);
    const code = `agent_provider_mcp_${reason}`;
    await expect(rejected).rejects.toMatchObject({ code, message: code });
    expect(replace).not.toHaveBeenCalled();
  });

  it('shows a running agent as read-only and rejects review before parsing', async () => {
    const { read, admit, source, replace } = fixture();
    source.editable = false;
    expect((await read()).data).toMatchObject({ editable: false, reason: 'agent_running' });
    await expect(admit('{')).rejects.toMatchObject({ code: 'agent_provider_mcp_agent_running' });
    expect(replace).not.toHaveBeenCalled();
  });

  it('rechecks a freshly captured agent that started after review', async () => {
    const { admit, submit, source, replace } = fixture(toml);
    const { data } = await admit();
    source.editable = false;
    expect(await submit(data)).toMatchObject({ state: 'settled', applied: false, error: 'agent_provider_mcp_agent_running' });
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('provider MCP write disposition', () => {
  it.each([
    [false, false, false, false],
    [false, false, true, false],
    [null, null, true, null],
    [true, false, false, null],
    [false, null, false, null],
    [null, false, false, null],
    [true, null, false, null],
    // Defensive cases beyond the writer's declared false/null file outcome.
    [false, true, false, null],
    [undefined, false, false, null],
    [false, undefined, false, null],
  ] as const)('directoriesCreated=%s, fileWritten=%s, cleanupFailed=%s gives applied=%s',
    async (directoriesCreated, fileWritten, cleanupFailed, applied) => {
      const { admit, submit, replace } = fixture();
      const code = 'agent_provider_mcp_write_failed';
      const error = new files.ProviderMcpWriteError(code, false, false);
      Object.assign(error, { directoriesCreated, fileWritten, cleanupFailed, message: 'private detail' });
      replace.mockRejectedValueOnce(error);
      const { data } = await admit();
      expect(await submit(data)).toStrictEqual({
        operation: data.operation, subject: target, state: 'settled', applied, error: code,
        result: { saved: false, directoriesCreated, fileWritten, cleanupFailed },
      });
    });

  it('passes the live authority check to the writer and preserves its typed refusal', async () => {
    const { admit, submit, replace, current, result } = fixture();
    const code = 'agent_provider_mcp_authorization_revoked';
    replace.mockImplementationOnce(async (_content, beforeEffect) => {
      current.mockImplementation(() => { throw new HostOperationError(code); });
      try { beforeEffect(); } finally { current.mockReset(); }
      return result;
    });
    const { data } = await admit();
    expect(await submit(data)).toStrictEqual({
      operation: data.operation, subject: target, state: 'settled', applied: false, error: code,
    });
  });

  it('lets the review engine contain an unexpected writer exception', async () => {
    const { admit, submit, replace } = fixture();
    // A lookalike must not get a writer's authority to certify side effects or publish its code.
    replace.mockRejectedValueOnce(Object.assign(new Error('private path'), {
      code: 'untrusted', directoriesCreated: false, fileWritten: false,
    }));
    const { data } = await admit();
    expect(await submit(data)).toStrictEqual({
      operation: data.operation, subject: target, state: 'settled', applied: false, error: 'agent_provider_mcp_not_applied',
    });
  });
});
