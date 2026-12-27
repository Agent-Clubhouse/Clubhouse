import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnAccess, type SpawnAgentParams } from './agent-spawn-request';
import { AgentStart } from './agent-start';

const request: SpawnAgentParams = {
  agentId: 'worker', kind: 'quick', projectPath: path.resolve('project'), cwd: path.resolve('project', 'work'),
};
type Defaults = Parameters<AgentStart['capture']>[0];
function defaults(overrides: Partial<Defaults> = {}): Defaults {
  return { provider: 'claude-code', mode: 'auto', quickTools: ['Read', 'Edit', 'Bash'], accessFor: spawnAccess, ...overrides };
}
function captured(leader = request, overrides?: Partial<Defaults>) {
  const start = new AgentStart(leader, Promise.resolve());
  const settings = start.capture(defaults(overrides));
  return { start, settings };
}

describe('AgentStart request identity', () => {
  it.each([
    ['agentId', '   '], ['agentId', 42], ['kind', 'other'],
    ['projectPath', 'relative'], ['cwd', 'relative'], ['cwd', null],
    ['projectPath', request.projectPath + '\0suffix'], ['cwd', request.cwd + '\0suffix'],
    ['projectPath', request.projectPath + '/a/../b'], ['cwd', request.cwd + '\\a\\..\\b'],
    ['access', 'unknown'], ['freeAgentMode', 'false'], ['permissionMode', 'ask'],
    ['allowedTools', 'Read'], ['allowedTools', ['Read', 1]],
  ] as const)('never shares even identical malformed requests with %s = %j', async (field, value) => {
    const malformed = { ...request, [field]: value };
    await expect(captured(malformed).start.matches({ ...malformed })).resolves.toBe(false);
  });

  it('checks the context on each side even when the effective access would agree', async () => {
    const invalid = { ...request, freeAgentMode: 0 } as unknown as SpawnAgentParams;
    await expect(captured(invalid).start.matches(request)).resolves.toBe(false);
    await expect(captured().start.matches(invalid)).resolves.toBe(false);
  });

  const changes = {
    agentId: 'other', kind: 'durable', projectPath: path.resolve('other'), cwd: path.resolve('elsewhere'),
    model: 'model', orchestrator: 'codex-cli', sessionId: 'session', systemPrompt: 'instructions',
    sandbox: 'read-only', approvalPolicy: 'never', effort: 'high', contextWindow: 'large',
    agentFile: 'name', agentSource: 'source', parentAgentId: 'parent', requiresClubhouseTools: false,
    resume: true, interactive: true, headless: true, strictManagedDelivery: true,
    autoFailoverSwitch: true, helperRoutingResolved: true, unattended: true, providerMoveBootstrapHandled: true,
  } satisfies Partial<SpawnAgentParams>;

  it.each(Object.entries(changes))('declines an independent change to %s', async (key, value) => {
    await expect(captured().start.matches({ ...request, [key]: value })).resolves.toBe(false);
  });

  it('resolves paths and treats omitted launch flags like false', async () => {
    const leader = { ...request, kind: 'durable' as const };
    await expect(captured(leader).start.matches({
      ...leader, projectPath: leader.projectPath + path.sep, cwd: leader.cwd + path.sep + '.',
      resume: false, interactive: false, headless: false, strictManagedDelivery: false,
      autoFailoverSwitch: false, helperRoutingResolved: false, unattended: false, providerMoveBootstrapHandled: false,
    })).resolves.toBe(true);
  });

  it('compares nested template changes by value', async () => {
    const managedTemplate = { id: 'template', agentName: 'worker', addParts: ['tools'] };
    const { start } = captured({ ...request, managedTemplate });
    await expect(start.matches({ ...request, managedTemplate: structuredClone(managedTemplate) })).resolves.toBe(true);
    await expect(start.matches({ ...request, managedTemplate: { ...managedTemplate, addParts: ['other'] } })).resolves.toBe(false);
  });
});

describe('AgentStart captured launch', () => {
  it('shares the captured tool snapshot with existing and subsequent waiters', async () => {
    const quickTools = ['Read', 'Edit', 'Bash'];
    const start = new AgentStart(request, Promise.resolve());
    const waiting = start.matches(request);
    const leading = start.capture(defaults({ quickTools }));
    quickTools.push('Search');
    expect(leading).toEqual({
      access: 'ask', legacyRecord: false, launch: { freeAgentMode: false, permissionMode: 'auto' },
      tools: new Set(['Read']),
    });
    await expect(waiting).resolves.toBe(true);
    await expect(start.matches(request)).resolves.toBe(true);
  });

  it('retains Copilot defaults and treats explicit tools as a set without access filtering', async () => {
    const { start, settings } = captured(request, { provider: 'copilot-cli' });
    expect(settings.tools).toEqual(new Set(['Read', 'Edit', 'Bash']));
    await expect(start.matches({ ...request, allowedTools: ['Edit', 'Read', 'Bash', 'Read'] })).resolves.toBe(true);
    await expect(start.matches({ ...request, allowedTools: [] })).resolves.toBe(false);
    expect(captured({ ...request, allowedTools: ['Bash'] }).settings.tools).toEqual(new Set(['Bash']));
  });

  it('preserves the legacy off-mode only for records without a saved or explicit level', async () => {
    const { settings, start } = captured(request, { config: { freeAgentMode: false }, mode: 'skip-all' });
    expect(settings.legacyRecord).toBe(true);
    expect(settings.launch).toEqual({ freeAgentMode: false, permissionMode: 'skip-all' });
    await expect(start.matches({ ...request, permissionMode: 'skip-all' })).resolves.toBe(true);
    await expect(start.matches({ ...request, permissionMode: 'auto' })).resolves.toBe(false);
    const explicit = captured({ ...request, access: 'ask' }, { config: {}, mode: 'skip-all' });
    expect(explicit.settings.legacyRecord).toBe(false);
    expect(explicit.settings.launch.permissionMode).toBe('auto');
  });

  it('checks access independently of tools and the legacy launch pair', async () => {
    const { start, settings } = captured(request, { config: { access: 'plan' }, mode: 'skip-all' });
    expect(settings).toMatchObject({ access: 'plan', legacyRecord: false, launch: { permissionMode: 'auto' } });
    await expect(start.matches({ ...request, access: 'ask' })).resolves.toBe(false);
  });

  it('uses a request mode over defaults for a free-agent restart', () => {
    const { settings } = captured({ ...request, freeAgentMode: true, permissionMode: 'skip-all' });
    expect(settings.access).toBe('full_access');
    expect(settings.launch).toEqual({ freeAgentMode: true, permissionMode: 'skip-all' });
  });

  it('fails closed for incomplete defaults or a lost leading launch', async () => {
    await expect(captured(request, { provider: '' }).start.matches(request)).resolves.toBe(false);
    await expect(captured(request, { mode: 'bad' as Defaults['mode'] }).start.matches(request)).resolves.toBe(false);
    const { start } = captured();
    // Simulate a missing private snapshot after the defaults promise settled.
    Object.assign(start, { leading: undefined });
    await expect(start.matches(request)).resolves.toBe(false);
  });
});

describe('AgentStart finishing before capture', () => {
  it('propagates preflight failure only to matching waiters', async () => {
    let reject!: (error: Error) => void;
    const result = new Promise<void>((_, fail) => { reject = fail; });
    const start = new AgentStart(request, result);
    const error = new Error('preflight failed');
    const first = start.matches(request), second = start.matches({ ...request });
    const unrelated = start.matches({ ...request, model: 'other' });
    start.finish();
    reject(error);
    await Promise.all([
      expect(result).rejects.toBe(error),
      expect(first).rejects.toBe(error),
      expect(second).rejects.toBe(error),
      expect(unrelated).resolves.toBe(false),
    ]);
  });

  it('declines a match when preflight finished without an error or defaults', async () => {
    const start = new AgentStart(request, Promise.resolve());
    const waiting = start.matches(request);
    start.finish();
    await expect(waiting).resolves.toBe(false);
  });
});
