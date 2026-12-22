/** The rules that hold for every file of an agent that another computer may read and change. */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { getPath: () => '/nowhere', isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import { createAnnexAgentInstructions } from './annex-agent-instructions-host';
import { createAnnexAgentPermissions } from './annex-agent-permissions-host';
import { createAnnexAgentProviderMcp } from './annex-agent-provider-mcp-host';
import { createAnnexAgentProviderSkills } from './annex-agent-provider-skills-host';
import { ProviderMcpWriteError } from './agent-provider-mcp-files';

type Fence = () => void;
interface View { revision: string; content: string; editable: boolean; reason?: string }
interface Host {
  read(target: unknown, owner: string, current: Fence): Promise<{ data: View; assertRecoveryCurrent: Fence }>;
  operations: {
    admit(owner: string, raw: unknown, current: Fence): Promise<{ data: { operation: string; admission: string; summary: unknown }; assertRecoveryCurrent: Fence }>;
    submit(owner: string, raw: unknown, current: Fence, track?: (work: Promise<void>) => void): Promise<unknown>;
    status(owner: string, operation: string, current: Fence): unknown;
    close(): void;
  };
}
/** The file as it is on disk, and what goes wrong with it next. */
interface Disk {
  text: string; version: string; running: boolean; owner: string;
  /** Runs as the file is opened: throw to fail there. */
  opening?: () => void;
  /** Runs before and after the write itself. */
  writing?: () => void; written?: () => void;
  closing?: () => void;
  opened: number; closed: number; writes: string[];
}
type Replace = (disk: Disk, text: string, fence: Fence) => unknown;

const write = (disk: Disk, text: string, fence: Fence) => { disk.writing?.(); fence(); disk.text = text; disk.writes.push(text); disk.version += '+'; disk.written?.(); };
const replaceWhole: Replace = (disk, text, fence) => { write(disk, text, fence); return true; };
const cases: Array<{ name: string; prefix: string; create: unknown; target: Record<string, string>; relative: string; text: string; next: string; replace: Replace; ownCodes: boolean; whileRunning: boolean; saved: unknown }> = [
  { name: 'instructions', prefix: 'agent_instructions', create: createAnnexAgentInstructions, target: { projectId: 'project', agentId: 'agent' }, relative: 'CLAUDE.md',
    text: 'Old words', next: 'New words', replace: replaceWhole, ownCodes: false, whileRunning: false, saved: { saved: true } },
  { name: 'a skill', prefix: 'agent_provider_skills', create: createAnnexAgentProviderSkills, target: { projectId: 'project', agentId: 'agent', name: 'tidy' }, relative: '.claude/skills/tidy/SKILL.md',
    text: 'Old skill', next: 'New skill', replace: replaceWhole, ownCodes: false, whileRunning: false, saved: { saved: true } },
  { name: 'permission rules', prefix: 'agent_permissions', create: createAnnexAgentPermissions, target: { projectId: 'project', agentId: 'agent' }, relative: '.claude/settings.local.json',
    text: '{"allow":["Read"]}', next: '{"deny":["WebFetch"]}', replace: (disk, text, fence) => { write(disk, text, fence); return { applied: true, result: { saved: true } }; },
    ownCodes: true, whileRunning: true, saved: { saved: true } },
  { name: 'MCP servers', prefix: 'agent_provider_mcp', create: createAnnexAgentProviderMcp, target: { projectId: 'project', agentId: 'agent' }, relative: '.mcp.json',
    text: '{"mcpServers":{}}', next: '{"mcpServers":{"one":{"command":"run"}}}', replace: (disk, text, fence) => { write(disk, text, fence); return { saved: true, created: false, cleanupFailed: false }; },
    ownCodes: true, whileRunning: false, saved: { saved: true, created: false, cleanupFailed: false } },
];
const always = () => {};
const open: Host[] = [];
afterEach(() => { for (const host of open.splice(0)) host.operations.close(); });

describe.each(cases)('$name', ({ prefix, create, target, relative, text, next, replace, ownCodes, whileRunning, saved }) => {
  function setup(registry: unknown = { readable: true, projects: [{ id: 'project', path: '/the/project' }, { id: 'other', path: '/another' }] }) {
    const disk: Disk = { text, version: 'v1', running: false, owner: 'project', opened: 0, closed: 0, writes: [] };
    const paths: unknown[] = [];
    const capture = async (projectPath: string, _agentId: string, ...rest: unknown[]) => {
      const authorized = rest.at(-1) as Fence;
      paths.push(projectPath); disk.opening?.(); authorized(); disk.opened++;
      const { version, running } = disk, content = disk.text, supported = whileRunning || !running;
      const still = () => { if (disk.version !== version) throw new Error(`${prefix}_changed`); };
      return { projectId: disk.owner, revision: `private-${version}`, content, provider: 'claude-code', relative, scope: 'agent-worktree', ...(ownCodes && { missing: false }), editable: supported,
        current: () => { authorized(); still(); }, publicationCurrent: still, close: async () => { disk.closed++; disk.closing?.(); },
        validate: (value: string) => JSON.parse(value) as unknown, replace: async (value: string, fence: Fence) => replace(disk, value, fence) };
    };
    const host = (create as (deps: unknown) => Host)({ projects: async () => registry, capture });
    open.push(host);
    return { host, disk, paths };
  }
  const change = (revision: string, content = next) => ({ target, revision, content });
  async function reviewed(host: Host, owner = 'person') {
    const view = await host.read(target, owner, always);
    return host.operations.admit(owner, change(view.data.revision), always);
  }
  async function submitted(host: Host, { data }: Awaited<ReturnType<typeof reviewed>>, current = always, owner = 'person') {
    let work: Promise<void> | undefined;
    await host.operations.submit(owner, { operation: data.operation, admission: data.admission }, current, value => { work = value; });
    await work; return host.operations.status(owner, data.operation, always);
  }

  it('shows the file, takes one reviewed change and lets go of the file each time', async () => {
    const { host, disk, paths } = setup();
    const view = await host.read(target, 'person', always);
    expect(view.data).toMatchObject({ version: 1, target, content: text, relative, provider: 'claude-code', scope: 'agent-worktree', editable: true });
    expect(JSON.stringify(view)).not.toContain('private-');
    const review = await host.operations.admit('person', change(view.data.revision), always);
    expect(review.data.summary).toMatchObject({ content: next, relative });
    expect(disk.writes).toEqual([]);
    const receipt = await submitted(host, review);
    expect(receipt).toMatchObject({ subject: target, state: 'settled', applied: true, result: saved });
    expect(await submitted(host, review)).toEqual(receipt);
    expect(disk.writes).toEqual([next]);
    expect(disk.closed).toBe(disk.opened);
    expect(new Set(paths)).toEqual(new Set(['/the/project']));
  });

  it.each([
    ['an unreadable project list', { readable: false, projects: [{ id: 'project', path: '/the/project' }] }],
    ['no such project', { readable: true, projects: [{ id: 'other', path: '/another' }] }],
    ['two projects with the id', { readable: true, projects: [{ id: 'project', path: '/a' }, { id: 'project', path: '/b' }] }],
  ])('opens nothing with %s', async (_name, registry) => {
    const { host, paths } = setup(registry);
    await expect(host.read(target, 'person', always)).rejects.toThrow(`${prefix}_target_unavailable`);
    await expect(host.operations.admit('person', change('a'.repeat(64)), always)).rejects.toThrow(`${prefix}_target_unavailable`);
    expect(paths).toEqual([]);
  });

  it('refuses a file that turns out to belong to another project', async () => {
    const { host, disk } = setup(); disk.owner = 'other';
    await expect(host.read(target, 'person', always)).rejects.toThrow(`${prefix}_target_unavailable`);
    expect(disk).toMatchObject({ opened: 1, closed: 1 });
  });

  it('answers nobody, and nothing but the exact target', async () => {
    const { host, paths } = setup();
    await expect(host.read(target, '', always)).rejects.toThrow(`${prefix}_authorization_revoked`);
    await expect(host.operations.admit('', change('a'.repeat(64)), always)).rejects.toThrow(`${prefix}_invalid`);
    for (const wrong of [{ ...target, projectId: 'dispatcher' }, { ...target, agentId: '../up' }, { ...target, path: '/etc' }, { projectId: 'project' }, null]) {
      await expect(host.read(wrong, 'person', always)).rejects.toThrow(`${prefix}_invalid`);
      await expect(host.operations.admit('person', { ...change('a'.repeat(64)), target: wrong }, always)).rejects.toThrow(`${prefix}_invalid`);
    }
    for (const body of [{ ...change('a'.repeat(64)), owner: 'person' }, change('not a revision'), { target, revision: 'a'.repeat(64) }, null, 'text']) {
      await expect(host.operations.admit('person', body, always)).rejects.toThrow(`${prefix}_invalid`);
    }
    expect(paths).toEqual([]);
  });

  it('takes a revision only from the person who read it, on the host that gave it', async () => {
    const { host, disk } = setup(), elsewhere = setup().host;
    const { data } = await host.read(target, 'person', always);
    await expect(host.operations.admit('someone else', change(data.revision), always)).rejects.toThrow(`${prefix}_stale`);
    await expect(elsewhere.operations.admit('person', change(data.revision), always)).rejects.toThrow(`${prefix}_stale`);
    disk.version = 'v2';
    await expect(host.operations.admit('person', change(data.revision), always)).rejects.toThrow(`${prefix}_stale`);
    expect(disk.closed).toBe(disk.opened);
  });

  it('withholds an answer once the file or the authority behind it is gone', async () => {
    const { host, disk } = setup();
    const view = await host.read(target, 'person', always), review = await host.operations.admit('person', change(view.data.revision), always);
    view.assertRecoveryCurrent(); review.assertRecoveryCurrent();
    disk.version = 'v2';
    expect(view.assertRecoveryCurrent).toThrow(); expect(review.assertRecoveryCurrent).toThrow();
    let live = true; disk.opening = () => { live = false; };
    const current = () => { if (!live) throw new Error('unpaired'); };
    await expect(host.read(target, 'person', current)).rejects.toThrow(); live = true;
    await expect(host.operations.admit('person', change('a'.repeat(64)), current)).rejects.toThrow();
    expect(disk.closed).toBe(disk.opened);
  });

  it('is read-only for a file that cannot be changed now', async () => {
    const { host, disk } = setup(), review = await reviewed(host);
    disk.running = true;
    const { data } = await host.read(target, 'person', always);
    if (whileRunning) { expect(data).toMatchObject({ editable: true }); return; }
    expect(data).toMatchObject({ editable: false, reason: 'agent_running' });
    await expect(host.operations.admit('person', change(data.revision), always)).rejects.toThrow(`${prefix}_agent_running`);
    expect(await submitted(host, review)).toMatchObject({ applied: false, error: `${prefix}_agent_running` });
    expect(disk.writes).toEqual([]);
  });

  it('passes on only what it may about a file it could not open', async () => {
    const { host, disk } = setup();
    disk.opening = () => { throw new Error('EACCES /private/path'); };
    const failed = await host.read(target, 'person', always).catch((error: Error) => error.message);
    expect(failed).toBe(ownCodes ? `${prefix}_unavailable` : 'EACCES /private/path'); // The route answers "unavailable" for any untyped error.
    disk.opening = () => { throw new Error(`${prefix}_changed`); };
    await expect(host.read(target, 'person', always)).rejects.toThrow(`${prefix}_changed`);
  });

  it('writes nothing for a file that changed or cannot be opened after the review', async () => {
    const { host, disk } = setup(), first = await reviewed(host), second = await reviewed(host);
    disk.version = 'v2';
    expect(await submitted(host, first)).toMatchObject({ applied: false, error: `${prefix}_stale` });
    disk.opening = () => { throw new Error('EACCES /private/path'); };
    const receipt = await submitted(host, second);
    expect(receipt).toMatchObject({ applied: false, error: `${prefix}_${ownCodes ? 'unavailable' : 'not_applied'}` });
    expect(JSON.stringify(receipt)).not.toContain('private');
    expect(disk.writes).toEqual([]); expect(disk.closed).toBe(disk.opened);
  });

  it('writes nothing once the authority to submit has ended', async () => {
    const { host, disk } = setup(), review = await reviewed(host);
    let live = true; disk.writing = () => { live = false; };
    expect(await submitted(host, review, () => { if (!live) throw new Error('unpaired'); })).toMatchObject({ applied: false, error: `${prefix}_not_applied` });
    expect(disk.writes).toEqual([]);
  });

  it('keeps the outcome when letting go of the file fails', async () => {
    const { host, disk } = setup(), review = await reviewed(host);
    disk.closing = () => { throw new Error('/private/lease'); };
    expect(await submitted(host, review)).toMatchObject({ applied: true, result: saved });
    expect(disk.writes).toEqual([next]);
  });
});

describe('after the write has started', () => {
  const projects = async () => ({ readable: true, projects: [{ id: 'project', path: '/the/project' }] });
  const base = { projectId: 'project', revision: 'v1', provider: 'claude-code', scope: 'agent-worktree', editable: true, current: always, publicationCurrent: always, close: async () => {} };
  async function outcome(host: Host, target: unknown, content: string) {
    open.push(host);
    const { data } = await host.read(target, 'person', always), review = await host.operations.admit('person', { target, revision: data.revision, content }, always);
    let work: Promise<void> | undefined;
    await host.operations.submit('person', { operation: review.data.operation, admission: review.data.admission }, always, value => { work = value; });
    await work; return host.operations.status('person', review.data.operation, always);
  }
  const agent = { projectId: 'project', agentId: 'agent' };

  it.each([['it fails', () => { throw new Error('/private/rename'); }], ['it says nothing was replaced', () => false]])('cannot say what happened to a whole file when %s', async (_name, end) => {
    const capture = async () => ({ ...base, content: 'Old', relative: 'CLAUDE.md', replace: async (_text: string, beforeReplace: Fence) => { beforeReplace(); return end(); } });
    expect(await outcome(createAnnexAgentInstructions({ projects, capture } as never) as unknown as Host, agent, 'New')).toMatchObject({ applied: null, error: 'agent_instructions_outcome_unknown' });
  });
  it('says nothing was written when the file was no longer the one to replace', async () => {
    const capture = async () => ({ ...base, content: 'Old', relative: 'CLAUDE.md', replace: async () => false });
    expect(await outcome(createAnnexAgentInstructions({ projects, capture } as never) as unknown as Host, agent, 'New')).toMatchObject({ applied: false, error: 'agent_instructions_stale' });
  });
  it.each([
    [false, false, false], [true, false, null], [null, false, null], [false, null, null],
  ] as const)('reports what the MCP writer made: folders %s, file %s', async (directoriesCreated, fileWritten, applied) => {
    const capture = async () => ({ ...base, content: '{"mcpServers":{}}', relative: '.mcp.json', missing: true, warning: 'Another file wins',
      replace: async () => { throw new ProviderMcpWriteError('agent_provider_mcp_partial', directoriesCreated, fileWritten); } });
    expect(await outcome(createAnnexAgentProviderMcp({ projects, capture } as never) as unknown as Host, agent, '{"mcpServers":{}}'))
      .toMatchObject({ applied, error: 'agent_provider_mcp_partial', result: { saved: false, directoriesCreated, fileWritten, cleanupFailed: false } });
  });
});

describe('size', () => {
  const agent = { projectId: 'project', agentId: 'agent' }, revision = 'a'.repeat(64);
  it.each([[createAnnexAgentPermissions, 'agent_permissions'], [createAnnexAgentProviderMcp, 'agent_provider_mcp']] as const)('tells text that is too large from text that is wrong: %#', async (create, prefix) => {
    const host = create(); open.push(host as unknown as Host);
    await expect(host.operations.admit('person', { target: agent, revision, content: 'x'.repeat(256 * 1024) }, always)).rejects.toThrow(`${prefix}_too_large`);
  });
  it.each([[createAnnexAgentPermissions, 'agent_permissions', '{"allow":["', '"]}'], [createAnnexAgentProviderMcp, 'agent_provider_mcp', '{"mcpServers":{"one":{"command":"', '"}}}']] as const)(
    'counts the whole message, both as shown and as admitted: %#', async (create, prefix, before, after) => {
      let text: string = before + after;
      const capture = async () => ({ projectId: 'project', revision: 'v1', content: text, provider: 'claude-code', relative: 'file.json', scope: 'agent-worktree', missing: false, editable: true,
        current: always, publicationCurrent: always, close: async () => {}, validate: always });
      const host = create({ projects: async () => ({ readable: true, projects: [{ id: 'project', path: '/the/project' }] }), capture } as never); open.push(host as unknown as Host);
      const { data } = await host.read(agent, 'person', always);
      const sent = (content: string) => Buffer.byteLength(JSON.stringify({ revision: data.revision, content }));
      const fill = (bytes: number) => before + 'x'.repeat(bytes - sent(before + after)) + after;
      await host.operations.admit('person', { target: agent, revision: data.revision, content: fill(256 * 1024 - 1024) }, always);
      await expect(host.operations.admit('person', { target: agent, revision: data.revision, content: fill(256 * 1024) }, always)).rejects.toThrow(`${prefix}_too_large`);
      text = fill(256 * 1024);
      await expect(host.read(agent, 'person', always)).rejects.toThrow(`${prefix}_too_large`);
    });
  it.each([[createAnnexAgentInstructions, agent, 'CLAUDE.md'], [createAnnexAgentProviderSkills, { ...agent, name: 'n'.repeat(200) }, `${'n'.repeat(200)}/SKILL.md`]] as const)(
    'needs no such count where the text has its own limit: the largest message fits: %#', async (create, target, file) => {
      const content = '\u0001'.repeat(32 * 1024); // Every character takes six bytes once encoded.
      const relative = `${'\u8def'.repeat(4096 - file.length - 1)}/${file}`;
      const capture = async () => ({ projectId: 'project', revision: 'v1', content, provider: 'p'.repeat(100), relative, scope: 'shared-project-root', editable: false,
        current: always, publicationCurrent: always, close: async () => {} });
      const host = create({ projects: async () => ({ readable: true, projects: [{ id: 'project', path: '/the/project' }] }), capture } as never) as unknown as Host; open.push(host);
      const { data } = await host.read(target, 'person', always);
      expect(data.content).toBe(content); expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThan(256 * 1024);
    });
  it('knows rules that can never be right before it looks for the file', async () => {
    const host = createAnnexAgentPermissions({ projects: async () => { throw new Error('looked'); } }); open.push(host as unknown as Host);
    for (const content of ['not json', '[]', '{"allow":[3]}']) await expect(host.operations.admit('person', { target: agent, revision, content }, always)).rejects.toThrow('agent_permissions_invalid_rules');
  });
});
