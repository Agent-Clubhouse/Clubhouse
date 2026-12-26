import { describe, expect, it, vi } from 'vitest';
import type { ManagedAgentSetup, ManagedAgentStatus } from '../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../shared/types';
import type { DisplayPartHead } from './asset-catalog/display-metadata';
import type { DisplayReceipt } from './display-settings';
import { managedAgents, readManagedStatusForDisplay, type ManagedDisplayStatus } from './managed-agents';
import type { ManagedAgentsService } from './managed-agents/service';
import { card, display } from './remote-details-presentation';
import { readRemoteManagedSettings } from './remote-managed-settings';

vi.mock('./managed-agents', () => ({ managedAgents: vi.fn(), readManagedStatusForDisplay: vi.fn() }));

const caveat = 'Part names and revisions are recorded library metadata. Revision payload integrity and provider loading are not verified.';
const missing = 'No longer in the library';
const template: Awaited<ReturnType<ManagedAgentsService['getTemplateForDisplay']>> = {
  name: 'Builder', source: 'primary', truncated: false, observedAt: 20, updatedBy: undefined, updatedAt: undefined,
};
const part = (id: string, name: string, kind: DisplayPartHead['kind']): DisplayPartHead =>
  ({ id, name, kind, builtin: false, revision: 1 });

function fixture(fields: Partial<ManagedAgentSetup> = {}, delivery: Partial<ManagedAgentStatus> = {}) {
  const managed: ManagedAgentSetup = { version: 1, blocks: [], skills: [], mcps: [], ...fields };
  const agent: DurableAgentConfig = { id: 'a', name: 'Ada', color: 'red', createdAt: '2025-01-01', managed };
  const shown = card('settings', 'Settings');
  const receipts: DisplayReceipt[] = [];
  const authorized = vi.fn(() => true);
  const status: ManagedDisplayStatus = {
    state: 'ok', inputs: [],
    value: { managed: true, running: false, waiting: false, changes: [], cliChanged: false, ...delivery },
  };
  vi.mocked(readManagedStatusForDisplay).mockResolvedValue(status);
  const receipt = { current: vi.fn(() => true) };
  const head = vi.fn<(id: string) => Promise<DisplayPartHead | null>>().mockResolvedValue(null);
  const open = vi.fn<ManagedAgentsService['openSetupMetadataForDisplay']>().mockResolvedValue({
    head, receipt, source: 'primary', observedAt: 10, payloadsVerified: false,
  });
  const getTemplate = vi.fn<ManagedAgentsService['getTemplateForDisplay']>().mockResolvedValue(template);
  const service: Pick<ManagedAgentsService, 'openSetupMetadataForDisplay' | 'getTemplateForDisplay'> = {
    openSetupMetadataForDisplay: open, getTemplateForDisplay: getTemplate,
  };
  vi.mocked(managedAgents).mockReturnValue(service as ManagedAgentsService);
  const read = () => readRemoteManagedSettings(agent, shown, receipts, authorized);
  return { read, agent, managed, shown, receipts, authorized, status, open, head, receipt, getTemplate };
}

describe('managed setup admission', () => {
  it('requires a v1 setup before consulting the service', async () => {
    const { agent, read } = fixture({ version: 2 });
    await expect(read()).rejects.toThrow('setup_unreadable');
    delete agent.managed;
    await expect(read()).rejects.toThrow('setup_unreadable');
    expect(managedAgents).not.toHaveBeenCalled();
  });

  it.each(['blocks', 'skills', 'mcps', 'added', 'removed'] as const)('rejects malformed %s before any lookup', async field => {
    const { managed, read } = fixture({ helperChanges: { added: [], removed: [] } });
    const target = field === 'added' || field === 'removed' ? managed.helperChanges : managed;
    for (const bad of ['id', Array(101).fill('same'), ['ok', ''], ['x'.repeat(2049)], [{ length: 1 }]]) {
      Object.assign(target, { [field]: bad });
      await expect(read()).rejects.toThrow('setup_unreadable');
    }
    expect(managedAgents).not.toHaveBeenCalled();
  });

  it('counts unique IDs across all lists, including helper removals', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => String(i));
    ids[0] = 'x'.repeat(2048);
    const { managed, head, read } = fixture({
      blocks: ids, helperChanges: { added: Array<string>(100).fill(ids[0]), removed: ['extra'] },
    });
    await expect(read()).rejects.toThrow('setup_limit');
    expect(readManagedStatusForDisplay).not.toHaveBeenCalled();
    managed.helperChanges.removed = [ids[1]];
    await read();
    expect(head.mock.calls.flat()).toEqual(ids);
  });
});

describe('managed display evidence', () => {
  it('uses recorded names and missing IDs, reading only unresolved parts and retaining their receipt', async () => {
    const long = 'Review\n' + 'x'.repeat(250);
    const { read, agent, shown, status, receipts, receipt, head, getTemplate } = fixture({
      blocks: ['b'], skills: ['s', 'gone'], mcps: ['m', 'new'], templateId: 't',
      helperChanges: { added: ['s', 'extra'], removed: ['old'] },
      updatedBy: 'Ada\nSmith', updatedAt: 'Monday\rnoon',
    });
    status.setupMetadata = {
      blocks: [part('b', 'Policy', 'block')], skills: [part('s', long, 'skill')],
      mcps: [part('m', 'Search', 'mcp')], missing: ['gone'],
    };
    head.mockResolvedValueOnce(part('new', 'Tools', 'mcp')).mockResolvedValueOnce(part('extra', 'Guide', 'block'));
    getTemplate.mockResolvedValue({ ...template, updatedBy: 'Sam', updatedAt: 'Yesterday' });
    const result = await read();
    expect(readManagedStatusForDisplay).toHaveBeenCalledExactlyOnceWith(agent, { receipts });
    expect(head.mock.calls).toEqual([['new'], ['extra'], ['old']]);
    expect(receipts).toStrictEqual([receipt]);
    expect(getTemplate).toHaveBeenCalledExactlyOnceWith('t', { receipts });
    expect(result.status).toBe(status);
    const skill = display(long, 240);
    expect(result.names).toEqual(new Map([
      ['b', 'Policy'], ['s', skill], ['gone', missing], ['m', 'Search'], ['new', 'Tools'], ['extra', 'Guide'], ['old', missing],
    ]));
    expect(result.setup).toStrictEqual({
      state: 'ok', managed: true, template: 'Builder', instructions: '1 block',
      skills: [skill, missing], mcps: ['Search', 'Tools'], waiting: false,
      updatedBy: 'Ada Smith', updatedAt: 'Monday noon',
    });
    expect(shown.rows).toEqual([
      { label: 'Built from', value: `Builder, plus ${skill}, Guide, minus ${missing}` },
      { label: 'Template changed', value: 'Sam · Yesterday' },
    ]);
    expect(shown.notes).toEqual([caveat]);
  });

  it('bounds library, template and editor labels without inferring a template editor from a date', async () => {
    const suffix = 'x'.repeat(241);
    const { read, shown, head, getTemplate } = fixture({
      skills: ['a'], templateId: 't', updatedBy: 'Editor ' + suffix, updatedAt: 'When ' + suffix,
    });
    head.mockResolvedValue(part('a', 'Skill ' + suffix, 'skill'));
    getTemplate.mockResolvedValue({ ...template, name: 'Template ' + suffix, updatedAt: 'Yesterday' });
    expect((await read()).setup).toMatchObject({
      template: display('Template ' + suffix, 240), skills: [display('Skill ' + suffix, 240)],
      updatedBy: display('Editor ' + suffix, 240), updatedAt: display('When ' + suffix, 240),
    });
    expect(shown.rows).toEqual([]);
  });

  it('does not expose an ID added while the selected metadata read is in flight', async () => {
    const { read, managed, head } = fixture({ skills: ['original'] });
    head.mockImplementation(async id => {
      managed.skills.push('unresolved-id');
      return part(id, 'Original', 'skill');
    });
    expect((await read()).setup.skills).toEqual(['Original', 'Unavailable from library metadata']);
    expect(head).toHaveBeenCalledExactlyOnceWith('original');
  });

  it('keeps setup independent of an unavailable delivery record and a failed template read', async () => {
    const { read, shown, head, getTemplate } = fixture({
      blocks: ['one', 'two'], skills: ['a'], templateId: 'lost', helperChanges: { added: ['a'], removed: [] },
    });
    vi.mocked(readManagedStatusForDisplay).mockResolvedValue({ state: 'unavailable', inputs: [] });
    getTemplate.mockRejectedValue(new Error('Private template data'));
    head.mockImplementation(async id => id === 'a' ? part(id, 'Writing', 'skill') : null);
    expect((await read()).setup).toStrictEqual({
      state: 'ok', managed: true, template: 'Template unavailable', instructions: '2 blocks', skills: ['Writing'], mcps: [],
    });
    expect(head.mock.calls.flat()).toEqual(['one', 'two', 'a']);
    expect(shown.rows).toEqual([{ label: 'Built from', value: 'Template unavailable, plus Writing' }]);
    expect(shown.notes).toEqual([
      'The selected template is unavailable. Other setup fields are shown independently.', caveat,
      'The host’s recorded managed delivery status is unavailable. No current delivery or provider loading is inferred.',
    ]);
  });

  it('names removed helper parts without a template', async () => {
    const { read, shown, head, getTemplate } = fixture({ helperChanges: { added: [], removed: ['old'] } });
    head.mockResolvedValue(part('old', 'Lint', 'skill'));
    expect((await read()).setup).toStrictEqual({
      state: 'ok', managed: true, template: null, instructions: '0 blocks', skills: [], mcps: [], waiting: false,
    });
    expect(getTemplate).not.toHaveBeenCalled();
    expect(shown.rows).toEqual([{ label: 'Built from', value: 'Template no longer available, minus Lint' }]);
  });

  it('omits empty changes and an absent template date without opening the library', async () => {
    const { read, shown, open, getTemplate } = fixture({ templateId: 't', helperChanges: { added: [], removed: [] } });
    getTemplate.mockResolvedValue({ ...template, updatedBy: 'Taylor' });
    await read();
    expect(open).not.toHaveBeenCalled();
    expect(shown.rows).toEqual([{ label: 'Template changed', value: 'Taylor' }]);
  });

  it('limits waiting and delivery details to safe first lines', async () => {
    const { read, shown } = fixture({}, {
      running: true, waiting: true, changes: ['\n See https://example.test/a?q=private\nprivate', 'Key token=private'],
      deliveryFailed: 'Failed at https://example.test/b?key=private\r\nprivate',
    });
    expect((await read()).setup.waiting).toBe(true);
    expect(shown.rows).toEqual([
      { label: 'Waiting', value: 'See https://example.test/a?…' },
      { label: 'Waiting', value: 'Key token=<redacted>' },
      { label: 'Setup delivery', value: 'Failed at https://example.test/b?…' },
    ]);
  });

  it.each([
    { running: true, waiting: true, expected: [{ label: 'Waiting', value: 'Setup changed' }] },
    { running: true, waiting: false, expected: [] },
    { running: false, waiting: true, expected: [] },
  ] as const)('shows the appropriate delivery rows for running=$running and waiting=$waiting', async ({ running, waiting, expected }) => {
    const { read, shown } = fixture({}, { running, waiting, deliveryFailed: 'Write failed' });
    await read();
    expect(shown.rows).toEqual([...expected, { label: 'Setup delivery', value: 'Write failed' }]);
  });
});

describe('evidence lifetime', () => {
  it.each([
    ['status', 0, 0], ['open', 1, 0], ['first head', 1, 1], ['second head', 1, 2],
  ] as const)('stops at revocation after %s', async (stage, opens, heads) => {
    const { read, open, head, getTemplate, receipts, authorized } = fixture({ skills: ['a', 'b'], templateId: 't' });
    authorized.mockImplementation(() => {
      if (stage === 'status') return vi.mocked(readManagedStatusForDisplay).mock.calls.length === 0;
      if (stage === 'open') return open.mock.calls.length === 0;
      return head.mock.calls.length < heads;
    });
    await expect(read()).rejects.toThrow('revoked');
    expect(open).toHaveBeenCalledTimes(opens);
    expect(head).toHaveBeenCalledTimes(heads);
    expect(receipts).toEqual([]);
    expect(getTemplate).not.toHaveBeenCalled();
  });

  it('rejects a stale library before publishing its receipt', async () => {
    const { read, receipts, receipt, head } = fixture({ skills: ['a'] });
    receipt.current.mockReturnValue(false);
    await expect(read()).rejects.toThrow('library_changed');
    expect(receipt.current).toHaveBeenCalledAfter(head);
    expect(receipts).toEqual([]);
  });

  it.each([true, false])('rechecks access after template resolution (success=%s)', async success => {
    const { read, getTemplate, authorized } = fixture({ templateId: 't' });
    getTemplate.mockImplementation(async () => {
      authorized.mockReturnValue(false);
      if (!success) throw new Error('Read failed');
      return template;
    });
    await expect(read()).rejects.toThrow('revoked');
  });
});
