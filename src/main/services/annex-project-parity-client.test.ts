import { describe, expect, it, vi } from 'vitest';
import type { McpCatalogEntry } from '../../shared/types';
import type { HostSend } from './annex-host-call';
import { projectParityCalls } from './annex-project-parity-client';

const machine = 'satellite';
const project = 'Build_2.A-b';
const root = `/api/v1/projects/${encodeURIComponent(project)}`;
const entry = { id: 'docs', name: 'Docs', description: 'Search documentation' };

function host(reply: unknown) {
  const send = vi.fn<HostSend>().mockResolvedValue(reply);
  return { send, client: projectParityCalls(send) };
}

describe('project route preflight', () => {
  it('rejects invalid project segments on every method before sending', async () => {
    const { send, client } = host({});
    const invalid: unknown[] = ['', '.', '..', 'a/b', 'a\\b', 'a%2Fb', 'a b', 'a\0b', 'é', 'a'.repeat(241), 1, null];
    for (const input of invalid) {
      const id = input as string;
      const error = /^Invalid projectId$/;
      await expect(client.requestProjectClubhouseFiles(machine, id)).rejects.toThrow(error);
      await expect(client.requestProjectWriteLaunchWrapper(machine, id, null)).rejects.toThrow(error);
      await expect(client.requestProjectWriteMcpCatalog(machine, id, [entry])).rejects.toThrow(error);
      await expect(client.requestProjectWriteDefaultMcps(machine, id, ['docs'])).rejects.toThrow(error);
      await expect(client.requestProjectReset(machine, id, 'Build')).rejects.toThrow(error);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('preserves IDs at the one and 240 character boundaries', async () => {
    for (const id of ['x', 'A.-_0'.repeat(48)]) {
      const { send, client } = host({ files: [] });
      await expect(client.requestProjectClubhouseFiles(machine, id)).resolves.toStrictEqual([]);
      expect(send.mock.calls).toStrictEqual([[machine, 'GET', `/api/v1/projects/${id}/clubhouse-files`, undefined]]);
    }
  });
});

describe('requestProjectClubhouseFiles', () => {
  it('gets the file names without a body and returns only the ordered list', async () => {
    const { send, client } = host({ files: ['b.md', 'a.md'], extra: 'ignored' });
    await expect(client.requestProjectClubhouseFiles(machine, project)).resolves.toStrictEqual(['b.md', 'a.md']);
    expect(send.mock.calls).toStrictEqual([[machine, 'GET', `${root}/clubhouse-files`, undefined]]);
  });

  it('rejects missing, non-list and mixed file replies', async () => {
    for (const reply of [null, [], {}, { files: 'a' }, { files: ['a', 3] }]) {
      await expect(host(reply).client.requestProjectClubhouseFiles(machine, project))
        .rejects.toThrow(/^Invalid project clubhouse-files response$/);
    }
  });
});

describe('requestProjectWriteLaunchWrapper', () => {
  const wrapper = { binary: 'launch', separator: '--', orchestratorMap: {}, env: { MODE: 'local' } };
  const configured = { configured: true, binary: 'saved', separator: '::', envNames: ['MODE'], hasEnv: true };
  const error = /^Invalid project write-launch-wrapper response$/;

  it('posts the wrapper and exposes only the public fields returned by the host', async () => {
    const { send, client } = host({ ok: true, ...configured, debug: 'ignored' });
    await expect(client.requestProjectWriteLaunchWrapper(machine, project, wrapper)).resolves.toStrictEqual(configured);
    expect(send.mock.calls).toStrictEqual([[machine, 'POST', `${root}/launch-wrapper`, { wrapper }]]);
  });

  it('posts null to clear a wrapper and discards stale fields', async () => {
    const { send, client } = host({ ok: true, ...configured, configured: false });
    await expect(client.requestProjectWriteLaunchWrapper(machine, project, null))
      .resolves.toStrictEqual({ configured: false });
    expect(send.mock.calls).toStrictEqual([[machine, 'POST', `${root}/launch-wrapper`, { wrapper: null }]]);
  });

  it.each([true, false])('refuses environment values even when configured is %s', async state => {
    for (const env of [{ MODE: 'private' }, null, '']) {
      const { client } = host({ ok: true, ...configured, configured: state, env });
      await expect(client.requestProjectWriteLaunchWrapper(machine, project, wrapper)).rejects.toThrow(error);
    }
  });

  it('requires success and a boolean configured flag', async () => {
    for (const reply of [
      { configured: false }, { ok: false, configured: false }, { ok: true }, { ok: true, configured: 'false' },
    ]) {
      await expect(host(reply).client.requestProjectWriteLaunchWrapper(machine, project, null)).rejects.toThrow(error);
    }
  });

  it('checks every configured field including the types of individual names', async () => {
    for (const invalid of [{ binary: 1 }, { separator: false }, { envNames: 'MODE' }, { envNames: ['MODE', 1] }, { hasEnv: 0 }]) {
      const { client } = host({ ok: true, ...configured, ...invalid });
      await expect(client.requestProjectWriteLaunchWrapper(machine, project, wrapper)).rejects.toThrow(error);
    }
  });
});

describe('requestProjectWriteMcpCatalog', () => {
  it('posts full entries with arguments and returns just the saved count', async () => {
    const catalog = [{ ...entry, args: [{ name: 'query', required: true }] }];
    const { send, client } = host({ ok: true, count: 2, ignored: 1 });
    await expect(client.requestProjectWriteMcpCatalog(machine, project, catalog)).resolves.toStrictEqual({ count: 2 });
    expect(send.mock.calls).toStrictEqual([[machine, 'POST', `${root}/mcp-catalog`, { catalog }]]);
  });

  it('permits clearing the catalog', async () => {
    const { client } = host({ ok: true, count: 0 });
    await expect(client.requestProjectWriteMcpCatalog(machine, project, [])).resolves.toStrictEqual({ count: 0 });
  });

  it('checks for duplicate IDs, closed entries, valid arguments and length limits before sending', async () => {
    const { send, client } = host({ ok: true, count: 1 });
    const invalid: unknown[] = [
      {}, [entry, { ...entry, name: 'Duplicate' }], [{ ...entry, id: '' }], [{ ...entry, extra: 1 }],
      [{ ...entry, args: [{ name: 'query', required: 'yes' }] }], [{ ...entry, name: 'a'.repeat(4097) }],
      Array.from({ length: 1001 }, (_, i) => ({ ...entry, id: String(i) })),
    ];
    for (const catalog of invalid) {
      await expect(client.requestProjectWriteMcpCatalog(machine, project, catalog as McpCatalogEntry[]))
        .rejects.toThrow(/^Invalid MCP catalog$/);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('requires success and a nonnegative safe integer count', async () => {
    for (const reply of [
      { ok: false, count: 1 }, { count: 1 }, { ok: true },
      ...[-1, 1.5, '1', NaN, Number.MAX_SAFE_INTEGER + 1].map(count => ({ ok: true, count })),
    ]) {
      await expect(host(reply).client.requestProjectWriteMcpCatalog(machine, project, []))
        .rejects.toThrow(/^Invalid project write-mcp-catalog response$/);
    }
  });
});

describe('requestProjectWriteDefaultMcps', () => {
  it('posts the requested IDs and returns the host list', async () => {
    const mcpIds = ['docs', 'search'];
    const { send, client } = host({ ok: true, mcpIds: ['search'], extra: 1 });
    await expect(client.requestProjectWriteDefaultMcps(machine, project, mcpIds)).resolves.toStrictEqual(['search']);
    expect(send.mock.calls).toStrictEqual([[machine, 'POST', `${root}/default-mcps`, { mcpIds }]]);
  });

  it('permits an empty list and repeated IDs up to the catalog limits', async () => {
    for (const ids of [[], Array<string>(1000).fill('x'.repeat(1024))]) {
      const { client } = host({ ok: true, mcpIds: [] });
      await expect(client.requestProjectWriteDefaultMcps(machine, project, ids)).resolves.toStrictEqual([]);
    }
  });

  it('rejects invalid ID lists before sending', async () => {
    const { send, client } = host({ ok: true, mcpIds: [] });
    const invalid: unknown[] = ['docs', [''], ['a', 2], ['x'.repeat(1025)], Array(1001).fill('x')];
    for (const ids of invalid) {
      await expect(client.requestProjectWriteDefaultMcps(machine, project, ids as string[]))
        .rejects.toThrow(/^Invalid default MCP IDs$/);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('requires success and a string list from the host', async () => {
    for (const reply of [{ ok: false, mcpIds: [] }, { ok: true }, { ok: true, mcpIds: 'a' }, { ok: true, mcpIds: ['a', 2] }]) {
      await expect(host(reply).client.requestProjectWriteDefaultMcps(machine, project, []))
        .rejects.toThrow(/^Invalid project write-default-mcps response$/);
    }
  });
});

describe('requestProjectReset', () => {
  it.each([
    { length: 1, ok: true }, { length: 256, ok: false },
  ])('posts a $length-character confirmation and preserves ok=$ok', async ({ length, ok }) => {
    const confirmName = 'é'.repeat(length);
    const { send, client } = host({ ok, extra: 1 });
    await expect(client.requestProjectReset(machine, project, confirmName)).resolves.toBe(ok);
    expect(send.mock.calls).toStrictEqual([[machine, 'POST', `${root}/reset`, { confirmName }]]);
  });

  it('rejects empty, oversized, NUL-containing and non-string names before sending', async () => {
    const { send, client } = host({ ok: true });
    for (const name of ['', 'x'.repeat(257), 'a\0b', 1, null, ['a']]) {
      await expect(client.requestProjectReset(machine, project, name as string))
        .rejects.toThrow(/^Invalid project reset confirmation$/);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects missing and non-boolean status fields', async () => {
    for (const reply of [{}, { ok: 1 }, { ok: 'false' }]) {
      await expect(host(reply).client.requestProjectReset(machine, project, 'Build'))
        .rejects.toThrow(/^Invalid project reset response$/);
    }
  });
});
