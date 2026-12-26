import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AGENT_INSTRUCTIONS } from '../../shared/remote-agent-instructions';
import { AGENT_PROVIDER_MCP, AGENT_PROVIDER_MCP_LIMITS } from '../../shared/remote-agent-provider-mcp';
import { agentFileHost, readProjects, replaceExistingFile } from './annex-agent-file-host';
import { HostOperationError } from './annex-host-operations';
import { peekProjectsChecked } from './project-store';

vi.mock('./project-store', () => ({ peekProjectsChecked: vi.fn() }));

const target = { projectId: 'p', agentId: 'a' };
const project = { id: 'p', name: 'Project', path: path.resolve('project') };
const other = { id: 'other', name: 'Other', path: path.resolve('other') };
const owner = 'paired-user';
const details = { provider: 'claude-code', relative: '.mcp.json', scope: 'agent-worktree' as const, missing: false };
const prefix = AGENT_PROVIDER_MCP.prefix;
const limit = AGENT_PROVIDER_MCP_LIMITS.encodedBytes;
const hosts: Array<{ close(): void }> = [];

function fixture() {
  const current = vi.fn<() => void>();
  const source = {
    ...details, projectId: project.id, content: '{}', revision: 'internal', editable: true, warning: '',
    current: vi.fn<() => void>(), publicationCurrent: vi.fn<() => void>(), close: vi.fn(async () => {}),
  };
  vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: true, projects: [other, project] });
  const open = vi.fn(async () => ({ ...source }));
  const check = vi.fn<(held: typeof source, text: string) => void>();
  const write = vi.fn(async (_held: typeof source, _text: string, fence: () => void) => {
    fence();
    return { applied: true, result: { saved: true, created: false, cleanupFailed: false } };
  });
  const refuseText = vi.fn<(content: string) => string | undefined>();
  const host = agentFileHost({ contract: AGENT_PROVIDER_MCP, projects: readProjects, open, check, write, refuseText });
  hosts.push(host.operations);
  const read = () => host.read(target, owner, current);
  const change = async (content: string) => ({ target, revision: (await read()).data.revision, content });
  const submit = async ({ operation, admission }: { operation: string; admission: string }) => {
    let work: Promise<void>;
    await host.operations.submit(owner, { operation, admission }, current, task => { work = task; });
    await work;
    return host.operations.status(owner, operation, current);
  };
  return { current, source, open, check, write, refuseText, read, change, submit, readAs: host.read, operations: host.operations };
}

afterEach(() => {
  for (const host of hosts.splice(0)) host.close();
  vi.resetAllMocks();
});

describe('agent file capture', () => {
  it('requires an owner and a valid target before looking up the project', async () => {
    const { readAs, current } = fixture();
    await expect(readAs(target, '', current)).rejects.toMatchObject({ code: prefix + '_authorization_revoked' });
    await expect(readAs({ ...target, agentId: '../a' }, owner, current)).rejects.toMatchObject({ code: prefix + '_invalid' });
    expect(peekProjectsChecked).not.toHaveBeenCalled();
  });

  it('checks authority before registry access and again after the lookup', async () => {
    const { current, open, read } = fixture();
    const revoked = new HostOperationError('authority_revoked');
    const revoke = () => { throw revoked; };
    current.mockImplementationOnce(revoke);
    await expect(read()).rejects.toBe(revoked);
    expect(peekProjectsChecked).not.toHaveBeenCalled();

    vi.mocked(peekProjectsChecked).mockImplementationOnce(async () => {
      current.mockImplementation(revoke);
      return { readable: true, projects: [project] };
    });
    await expect(read()).rejects.toBe(revoked);
    expect(open).not.toHaveBeenCalled();
  });

  it('rechecks authority before inspecting an opened source and waits for release on revocation', async () => {
    const { current, open, source, read } = fixture();
    const revoked = new HostOperationError('authority_revoked');
    open.mockImplementationOnce(async () => {
      current.mockImplementation(() => { throw revoked; });
      return source;
    });
    let released = false;
    source.close.mockImplementation(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      released = true;
    });
    await expect(read()).rejects.toBe(revoked);
    expect(released).toBe(true);
    expect(source.current).not.toHaveBeenCalled();
  });

  it.each([
    { readable: false, projects: [project] },
    { readable: true, projects: [other] },
    { readable: true, projects: [project, project] },
  ])('requires one matching project in a readable registry (%#)', async registry => {
    const { open, read } = fixture();
    vi.mocked(peekProjectsChecked).mockResolvedValue(registry);
    await expect(read()).rejects.toMatchObject({ code: prefix + '_target_unavailable' });
    expect(open).not.toHaveBeenCalled();
  });

  it('opens the named project and publishes only the read-only view and its recovery check', async () => {
    const { source, current, open, read } = fixture();
    source.editable = false;
    source.warning = 'shared file';
    const { data, assertRecoveryCurrent } = await read();
    expect(peekProjectsChecked).toHaveBeenCalledWith({ strict: true });
    expect(open).toHaveBeenCalledWith(project.path, target, current);
    expect(data).toStrictEqual({
      version: 1, target, ...details, content: '{}', editable: false, reason: 'agent_running',
      warning: 'shared file', revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(assertRecoveryCurrent).toBe(source.publicationCurrent);
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('closes a mismatched source and refuses to publish it', async () => {
    const { source, read } = fixture();
    source.projectId = other.id;
    await expect(read()).rejects.toMatchObject({ code: prefix + '_target_unavailable' });
    expect(source.close).toHaveBeenCalledOnce();
    expect(source.publicationCurrent).not.toHaveBeenCalled();
  });

  it('checks the source after opening and redacts untrusted failure details', async () => {
    const { source, read } = fixture();
    source.current.mockImplementation(() => { throw new Error('private local path'); });
    await expect(read()).rejects.toMatchObject({ code: prefix + '_unavailable', message: prefix + '_unavailable' });
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('leaves failure mapping to the caller for a contract with its own text limit', async () => {
    const failure = new Error('instructions unavailable');
    const host = agentFileHost({
      contract: AGENT_INSTRUCTIONS, projects: readProjects,
      open: async () => { throw failure; }, check: vi.fn(), write: vi.fn(),
    });
    hosts.push(host.operations);
    vi.mocked(peekProjectsChecked).mockResolvedValue({ readable: true, projects: [project] });
    await expect(host.read(target, owner, vi.fn())).rejects.toBe(failure);
  });

  it.each([
    ['own code', new Error(prefix + '_invalid_json'), 'invalid_json'],
    ['longest allowed suffix', new Error(prefix + '_' + 'x'.repeat(80)), 'x'.repeat(80)],
    ['overlong suffix', new Error(prefix + '_' + 'x'.repeat(81)), 'unavailable'],
    ['empty suffix', new Error(prefix + '_'), 'unavailable'],
    ['digit', new Error(prefix + '_failed2'), 'unavailable'],
    ['leading text', new Error('foreign_' + prefix + '_stale'), 'unavailable'],
    ['trailing text', new Error(prefix + '_stale: local details'), 'unavailable'],
    ['untyped object', { message: prefix + '_stale' }, 'unavailable'],
  ] as const)('only passes through complete, bounded provider errors during review (%s)', async (_case, error, reason) => {
    const { change, current, operations, check, source } = fixture();
    check.mockImplementation(() => { throw error; });
    await expect(operations.admit(owner, await change('new'), current))
      .rejects.toMatchObject({ code: prefix + '_' + reason, message: prefix + '_' + reason });
    expect(source.close).toHaveBeenCalledTimes(2);
  });

  it('rejects a view whose relative path fails the file contract', async () => {
    const { source, read } = fixture();
    source.relative = '../outside';
    await expect(read()).rejects.toMatchObject({ code: prefix + '_unavailable' });
    expect(source.close).toHaveBeenCalledOnce();
  });

  it('counts the serialized view, including its metadata, against the message limit', async () => {
    const { source, read } = fixture();
    source.content = 'é'.repeat((limit - 128) / 2);
    await expect(read()).rejects.toMatchObject({ code: prefix + '_too_large' });
    expect(source.close).toHaveBeenCalledOnce();
  });
});

describe('reviewing a change', () => {
  it('reviews the proposed text, then writes it against a fresh source under a fence', async () => {
    const { change, current, operations, check, open, write, source, submit } = fixture();
    const content = '{"mcpServers":{}}';
    const sent = await change(content);
    const reviewing = operations.admit(owner, sent, current);
    sent.content = 'changed while opening';
    const { data } = await reviewing;
    expect(data.summary).toStrictEqual({ ...details, content });
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ revision: 'internal' }), content);
    expect(write).not.toHaveBeenCalled();
    const fresh = { ...source };
    open.mockResolvedValueOnce(fresh);
    expect(await submit(data)).toMatchObject({ state: 'settled', applied: true, result: { saved: true } });
    expect(write.mock.calls[0][0]).toBe(fresh);
    expect(write.mock.calls[0][1]).toBe(content);
    expect(source.close).toHaveBeenCalledTimes(3);
  });

  it('refuses malformed changes and contract-specific text before capture', async () => {
    const { current, operations, open, refuseText } = fixture();
    await expect(operations.admit(owner, null, current)).rejects.toMatchObject({ code: prefix + '_invalid' });
    refuseText.mockImplementation(text => text === 'bad' ? 'invalid_rules' : undefined);
    await expect(operations.admit(owner, { target, revision: 'a'.repeat(64), content: 'bad' }, current))
      .rejects.toMatchObject({ code: prefix + '_invalid_rules' });
    expect(open).not.toHaveBeenCalled();
  });

  it('counts the revision and text before capture, then checks the larger admission separately', async () => {
    const { change, current, operations, open, check } = fixture();
    const sent = await change('');
    open.mockClear();
    const overhead = Buffer.byteLength(JSON.stringify({ revision: sent.revision, content: '' }));
    sent.content = 'x'.repeat(limit - overhead + 1);
    await expect(operations.admit(owner, sent, current)).rejects.toMatchObject({ code: prefix + '_too_large' });
    expect(open).not.toHaveBeenCalled();
    sent.content = sent.content.slice(1);
    await expect(operations.admit(owner, sent, current)).rejects.toMatchObject({ code: prefix + '_too_large' });
    expect(check).toHaveBeenCalledOnce();
  });

  it('accepts an admission at the exact serialized limit and refuses one more byte', async () => {
    const { change, operations, current } = fixture();
    const sent = await change('');
    const sample = await operations.admit(owner, sent, current);
    const overhead = Buffer.byteLength(JSON.stringify(sample.data));
    sent.content = 'x'.repeat(limit - overhead);
    const { data } = await operations.admit(owner, sent, current);
    expect(Buffer.byteLength(JSON.stringify(data))).toBe(limit);
    sent.content += 'x';
    await expect(operations.admit(owner, sent, current)).rejects.toMatchObject({ code: prefix + '_too_large' });
  });

  it('keeps a revision bound to the reader', async () => {
    const { change, operations, current, check } = fixture();
    await expect(operations.admit('other-user', await change('new'), current)).rejects.toMatchObject({ code: prefix + '_stale' });
    expect(check).not.toHaveBeenCalled();
  });

  it('passes the live authorization check to the writer', async () => {
    const { change, operations, current, write, submit } = fixture();
    const { data } = await operations.admit(owner, await change('new'), current);
    write.mockImplementationOnce(async (_source, _text, fence) => {
      current.mockImplementationOnce(() => { throw new HostOperationError(prefix + '_authorization_revoked'); });
      fence();
      throw new Error('continued after revocation');
    });
    expect(await submit(data)).toMatchObject({ applied: false, error: prefix + '_authorization_revoked' });
  });

  it('reports a failed write without exposing an untyped writer error', async () => {
    const { change, operations, current, write, submit, source } = fixture();
    const { data } = await operations.admit(owner, await change('new'), current);
    write.mockRejectedValueOnce(new Error('private file details'));
    expect(await submit(data)).toMatchObject({ state: 'settled', applied: false, error: prefix + '_not_applied' });
    expect(source.close).toHaveBeenCalledTimes(3);
  });
});

describe('replacing an existing file', () => {
  it('does not attempt replacement while running', async () => {
    const replace = vi.fn();
    await expect(replaceExistingFile('skill', { editable: false, replace }, 'text', vi.fn()))
      .rejects.toMatchObject({ code: 'skill_agent_running' });
    expect(replace).not.toHaveBeenCalled();
  });

  it('checks authority both on entry and immediately before replacement', async () => {
    const events: string[] = [];
    const replace = async (text: string, beforeReplace: () => void) => {
      events.push('prepare');
      beforeReplace();
      events.push(text);
      return true;
    };
    expect(await replaceExistingFile('skill', { editable: true, replace }, 'text', () => events.push('check')))
      .toEqual({ applied: true, result: { saved: true } });
    expect(events).toEqual(['check', 'prepare', 'check', 'text']);
  });

  it('refuses a stale file when replacement never started', async () => {
    await expect(replaceExistingFile('skill', { editable: true, replace: async () => false }, 'text', vi.fn()))
      .rejects.toMatchObject({ code: 'skill_stale' });
  });

  it('propagates revocation at the final fence before any effect can start', async () => {
    const revoked = new HostOperationError('skill_authorization_revoked');
    const fence = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw revoked; });
    const replace = async (_text: string, beforeReplace: () => void) => { beforeReplace(); return true; };
    await expect(replaceExistingFile('skill', { editable: true, replace }, 'text', fence)).rejects.toBe(revoked);
  });

  it('cannot claim a failure was harmless once replacement started', async () => {
    const replace = async (_text: string, beforeReplace: () => void): Promise<boolean> => {
      beforeReplace();
      throw new HostOperationError('skill_unavailable');
    };
    expect(await replaceExistingFile('skill', { editable: true, replace }, 'text', vi.fn()))
      .toEqual({ applied: null, error: 'skill_outcome_unknown' });
  });
});
