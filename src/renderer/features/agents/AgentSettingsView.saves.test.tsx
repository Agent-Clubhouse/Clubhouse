/**
 * Every settings row that saves on its own writes, reads the config back and,
 * when that doesn't confirm it, shows the last confirmed value and a line (#4352).
 */
import { act as reactAct, fireEvent, render, screen, waitFor, within, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, DurableConfigUpdates } from '../../../shared/types';
import { claudeContextWindowOptions } from '../../../shared/context-window';
import { useAgentStore } from '../../stores/agentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { AgentSettingsView } from './AgentSettingsView';
import { applyUpdates } from './details/useDurableConfig';
import { SAVE_REFUSED, SAVE_UNCONFIRMED } from './settings/useConfirmedSave';

interface BridgeCall {
  method: string;
  args: unknown[];
  value?: unknown;
  promise?: Promise<unknown>;
  outcome?: 'fulfilled' | 'rejected';
  rejection?: { error: unknown };
}
interface Attempt {
  id: number;
  before: Record<string, unknown>;
  writes: BridgeCall[];
  reads: BridgeCall[];
  result?: string | null;
  complete: boolean;
  refused: boolean;
}
interface SaveCommit {
  owner: string;
  fields: Record<string, { pending: boolean; failed: boolean } | undefined>;
  attempts: Record<string, number | undefined>;
}
interface CaseOwner {
  signal: AbortSignal;
  closing: boolean;
  finished: boolean;
  body?: Promise<void>;
  cleanup?: Promise<void>;
  primary?: { error: unknown };
  operations: Set<Promise<unknown>>;
  strict: Map<Promise<unknown>, { expected?: { error: unknown } }>;
  releases: Array<() => void>;
  restores: Array<() => void>;
  commits: SaveCommit[];
  attempts: Attempt[];
  statusAttempts: WeakMap<object, number | undefined>;
  freshness: Array<{ field: string; accepted: boolean }>;
  writing: Set<Attempt>;
  confirmation?: Attempt;
  bridgeDepth: number;
}
const caseState = vi.hoisted(() => ({ current: undefined as CaseOwner | undefined }));
vi.mock('./settings/useConfirmedSave', async (importOriginal) => {
  const real = await importOriginal<typeof import('./settings/useConfirmedSave')>();
  const { useLayoutEffect } = await import('react');
  return { ...real, useConfirmedSave: (...args: Parameters<typeof real.useConfirmedSave>) => {
    const owner = caseState.current!;
    const saves = real.useConfirmedSave(...args);
    const target = `${args[0] ?? ''}\n${args[1]}`;
    const statuses: SaveCommit['fields'] = Object.fromEntries(
      ['model', 'mcpIds', 'mcpConfigs', 'runtimeMode', 'executionPolicy', 'access', 'contextWindow', 'name', 'color', 'icon']
        .map((field) => [field, saves.status(field)]),
    );
    const fields: SaveCommit['fields'] = Object.fromEntries(Object.entries(statuses)
      .map(([field, status]) => [field, status ? { pending: status.pending, failed: status.failed } : undefined]));
    const attempts: SaveCommit['attempts'] = Object.fromEntries(Object.entries(statuses).map(([field, status]) => {
      if (!status) return [field, undefined];
      // Bind the actual status object once. An old success cannot be relabelled by a later render.
      if (!owner.statusAttempts.has(status)) {
        const attempt = owner.attempts.filter((entry) => attemptOwner(entry) === target && attemptField(entry) === field).at(-1);
        owner.statusAttempts.set(status, status.pending || attempt?.complete ? attempt?.id : undefined);
      }
      return [field, owner.statusAttempts.get(status)];
    }));
    useLayoutEffect(() => {
      owner.commits.push({ owner: target, fields, attempts });
    });
    return { ...saves, watch: () => {
      const fresh = saves.watch();
      return (field: string) => {
        const accepted = fresh(field);
        owner.freshness.push({ field, accepted });
        return accepted;
      };
    } };
  } };
});
vi.mock('./settings/confirmedWrite', async (importOriginal) => {
  const real = await importOriginal<typeof import('./settings/confirmedWrite')>();
  return { ...real, confirmedWrite: (...args: Parameters<typeof real.confirmedWrite>) => {
    const owner = caseState.current!;
    const attempt: Attempt = { id: owner.attempts.length, before: structuredClone(saved), writes: [], reads: [], complete: false, refused: false };
    owner.attempts.push(attempt);
    const operation = real.confirmedWrite(async () => {
      owner.writing.add(attempt);
      try { return await args[0](); }
      catch (error) { attempt.refused = true; throw error; }
      finally { owner.writing.delete(attempt); }
    }, () => {
      const previous = owner.confirmation;
      owner.confirmation = attempt;
      try { return args[1](); }
      finally { owner.confirmation = previous; }
    }, args[2]).then((result) => {
      attempt.result = result;
      attempt.complete = true;
      return result;
    });
    owner.operations.add(operation);
    return operation;
  } };
});

vi.mock('./helpers/AgentHelpersSettings', () => ({ AgentHelpersSettings: () => null }));
vi.mock('./AgentGrantsSettings', () => ({ AgentGrantsSettings: () => null }));
vi.mock('./CliConfigScopesSection', () => ({ CliConfigScopesSection: () => null }));
vi.mock('./AgentConfigRecoveryNotice', () => ({ AgentConfigRecoveryNotice: () => null }));
vi.mock('../actions/AgentActionsPage', () => ({ AgentActionsPage: () => null }));
vi.mock('../managed/ManagedGeneralSection', () => ({ ManagedGeneralSection: () => null }));
vi.mock('./McpJsonSection', () => ({ McpJsonSection: () => null }));
vi.mock('./CodexMcpSection', () => ({ CodexMcpSection: () => null }));
vi.mock('./SkillsSection', () => ({ SkillsSection: () => null }));
vi.mock('../../components/SettingsMonacoEditor', () => ({ SettingsMonacoEditor: () => null }));
vi.mock('../../components/ImageCropDialog', () => ({
  ImageCropDialog: ({ onConfirm }: { onConfirm: (url: string) => void }) => <button type="button" onClick={() => onConfirm('data:new')}>Use crop</button>,
}));
vi.mock('../../components/EmojiPicker', () => ({
  EmojiPicker: ({ onSelect }: { onSelect: (emoji: string) => void }) => <button type="button" onClick={() => onSelect('🦊')}>Fox</button>,
}));

const agent: Agent = {
  id: 'agent-1', projectId: 'proj-1', name: 'bold-falcon', kind: 'durable', status: 'sleeping', color: 'indigo',
  worktreePath: '/project/.clubhouse/agents/bold-falcon', model: 'sonnet', orchestrator: 'codex-cli',
};

type Saved = Record<string, unknown>;
const initial: Saved = {
  id: 'agent-1', name: 'bold-falcon', color: 'indigo', model: 'sonnet', access: 'ask', contextWindow: '500000',
  runtimeMode: 'terminal', approvalPolicy: 'never', mcpIds: ['fs'], mcpConfigs: { fs: { '--root': '/a' } },
};

/** What main has saved. Writes change it, reads copy it. */
let saved: Saved;
let managedChanged: Array<() => void> = [];

const apply = (updates: object) => { saved = applyUpdates(saved as never, updates as DurableConfigUpdates) as unknown as Saved; };
const writes = () => ({
  updateDurableConfig: vi.mocked(window.clubhouse.agent.updateDurableConfig),
  updateDurable: vi.mocked(window.clubhouse.agent.updateDurable),
  saveIcon: vi.mocked(window.clubhouse.agent.saveIcon),
  removeIcon: vi.mocked(window.clubhouse.agent.removeIcon),
});

/** Every way to save is refused, or resolves without saving anything. */
function breakWrites(how: 'refused' | 'unconfirmed') {
  check();
  for (const write of Object.values(writes())) {
    write.mockImplementation((async () => {
      if (how === 'refused') throw new Error('synthetic refusal');
      return 'never-saved.png';
    }) as never);
  }
}

/** The panel above the view, which hands it the store's agent. */
function Panel() {
  const current = useAgentStore((s) => s.agents[agent.id]);
  return <AgentSettingsView agent={current} />;
}

function owner(): CaseOwner {
  const current = caseState.current;
  if (!current) throw new Error('Missing settings-save case owner.');
  return current;
}
function check(current = owner()): void {
  if (current.signal.aborted) throw current.signal.reason;
  if (current.closing || current.finished) {
    if (current.primary) throw current.primary.error;
    throw new Error('Settings-save case is closing.');
  }
}
// Preserve React act semantics while fencing late actions from an aborted body.
const act = ((callback: Parameters<typeof reactAct>[0]) => {
  check();
  return reactAct(callback);
}) as typeof reactAct;
function owned<Args extends unknown[]>(body: (...args: Args) => Promise<void>): (...args: Args) => Promise<void> {
  return (...args) => {
    const current = owner();
    check(current);
    const continuation = body(...args).catch((error) => {
      current.primary ??= { error };
      throw error;
    });
    current.body = continuation;
    return continuation;
  };
}

/** Instrument each assigned mock, including later mockImplementation/whole-function replacements. */
function observeBridge(current: CaseOwner, target: object, method: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, method)!;
  type Callable = (...args: unknown[]) => unknown;
  const wrap = (value: Callable): Callable => new Proxy(value, {
    get(fn, key, receiver) {
      const member = Reflect.get(fn, key, receiver);
      if (typeof key === 'string' && key.startsWith('mock') && typeof member === 'function') {
        return (...args: unknown[]) => { check(current); return Reflect.apply(member, fn, args); };
      }
      return member;
    },
    apply(fn, receiver, args) {
      if (current.finished) throw new Error('Bridge called after its settings-save case finished.');
      const outer = current.bridgeDepth === 0;
      const call: BridgeCall = { method, args: structuredClone(args) };
      if (outer && ['updateDurableConfig', 'updateDurable', 'saveIcon', 'removeIcon'].includes(method) && current.writing.size) {
        if (current.writing.size !== 1) throw new Error('Ambiguous concurrent fixture write.');
        [...current.writing][0].writes.push(call);
      }
      if (outer && method === 'getDurableConfig' && current.confirmation) current.confirmation.reads.push(call);
      let result: unknown;
      current.bridgeDepth++;
      try { result = Reflect.apply(fn, receiver, args); }
      finally { current.bridgeDepth--; }
      if (result instanceof Promise) {
        current.operations.add(result);
        call.promise = result;
        const observation = result.then((value) => {
          call.value = structuredClone(value);
          call.outcome = 'fulfilled';
        }, (error) => { call.outcome = 'rejected'; call.rejection = { error }; });
        current.operations.add(observation);
      } else { call.value = result; call.outcome = 'fulfilled'; }
      return result;
    },
  });
  let value = wrap(Reflect.get(target, method) as Callable);
  Object.defineProperty(target, method, { configurable: true, enumerable: descriptor.enumerable,
    get: () => value,
    set: (next: Callable) => { check(current); value = wrap(next); },
  });
  current.restores.push(() => Object.defineProperty(target, method, descriptor));
}

function heldOperation() {
  const current = owner();
  if (!current.bridgeDepth) check(current);
  let release!: () => void;
  let refuse!: (error: Error) => void;
  const gate = new Promise<void>((resolve, reject) => { release = resolve; refuse = reject; });
  const started: Array<{ promise: Promise<unknown>; expected?: { error: unknown } }> = [];
  let writeEntry: unknown[] | undefined;
  current.releases.push(release);
  if (current.closing) release();
  return {
    writeEntry: (args: unknown[]) => { writeEntry = args; },
    entered: () => {
      expect(writeEntry?.slice(0, 2)).toEqual(['/project', agent.id]);
      expect(started).toHaveLength(1);
    },
    start<T>(work: () => T) {
      const promise = gate.then(work);
      const record = { promise } as { promise: Promise<unknown>; expected?: { error: unknown } };
      started.push(record);
      current.strict.set(promise, record);
      current.operations.add(promise);
      return promise;
    },
    resolve: () => { check(current); release(); },
    reject: () => {
      check(current);
      if (!writeEntry || started.length !== 1) throw new Error('Cannot refuse a write that has not entered.');
      const error = new Error('synthetic refusal');
      started[0].expected = { error };
      refuse(error);
    },
  };
}

const fieldOf = (row: string) => ({
  model: 'model', 'custom model': 'model', 'MCP toggle': 'mcpIds', 'MCP parameter': 'mcpConfigs',
  view: 'runtimeMode', 'execution policy': 'executionPolicy', access: 'access', context: 'contextWindow',
  name: 'name', color: 'color', emoji: 'icon', 'emoji removal': 'icon', image: 'icon', 'image removal': 'icon',
}[row]!);
function attemptField(attempt: Attempt): string | undefined {
  const write = attempt.writes[0];
  if (!write) return undefined;
  if (['saveIcon', 'removeIcon'].includes(write.method)) return 'icon';
  const update = write.args[2] as Record<string, unknown>;
  if ('emoji' in update || 'icon' in update) return 'icon';
  if ('sandbox' in update || 'approvalPolicy' in update) return 'executionPolicy';
  return Object.keys(update)[0];
}
function attemptOwner(attempt: Attempt): string {
  return `${attempt.writes[0]?.args[0] ?? ''}\n${attempt.writes[0]?.args[1] ?? ''}`;
}
function confirmAttempt(attempt: Attempt): void {
  expect(attempt.complete).toBe(true);
  expect(attempt.writes.length).toBeGreaterThan(0);
  for (const write of attempt.writes) expect(write.args.slice(0, 2)).toEqual(['/project', agent.id]);
  for (const read of attempt.reads) expect(read.args).toEqual(['/project', agent.id]);
  if (attempt.refused) {
    expect(attempt.reads).toHaveLength(0);
    return;
  }
  expect(attempt.reads).toHaveLength(1);
  if (attempt.result !== null) return;
  let expected = structuredClone(attempt.before);
  for (const write of attempt.writes) {
    if (write.method === 'saveIcon') expected.icon = write.value;
    else {
      const update = write.method === 'removeIcon' ? { icon: null } : write.args[2] as Record<string, unknown>;
      expected = applyUpdates(expected as never, update as DurableConfigUpdates) as unknown as Saved;
      if (write.method === 'updateDurable' && update.emoji) delete expected.icon;
    }
  }
  expect(attempt.reads[0].value).toEqual(expected);
}
const saveSettled = async (field: string, after: number, success = false, firstAttempt = 0) => {
  let observation: { attempt: Attempt; committed: SaveCommit } | undefined;
  await waitFor(() => {
    check();
    const current = stored();
    const project = useProjectStore.getState().projects.find((p) => p.id === current.projectId);
    const target = `${project?.path ?? ''}\n${current.id}`;
    // Select the latest layout, including pending=true; never search past it for an old success.
    const committed = owner().commits.slice(after).filter((commit) => commit.owner === target).at(-1);
    expect(committed).toBeDefined();
    expect(committed!.fields[field]?.pending).toBe(false);
    if (project) {
      const attempt = owner().attempts.filter((entry) => attemptOwner(entry) === target && attemptField(entry) === field).at(-1);
      expect(attempt).toBeDefined();
      expect(attempt!.id).toBeGreaterThanOrEqual(firstAttempt);
      confirmAttempt(attempt!);
      expect(committed!.attempts[field]).toBe(attempt!.id);
      expect(committed!.fields[field]!.failed).toBe(attempt!.result !== null);
      observation = { attempt: attempt!, committed: committed! };
    } else expect(owner().attempts).toHaveLength(0);
  });
  if (success) {
    expect(observation).toBeDefined();
    const { attempt, committed } = observation!;
    // Throw the original rejection outside polling, preserving even null/undefined diagnostics.
    for (const call of [...attempt.writes, ...attempt.reads]) {
      if (call.rejection) throw call.rejection.error;
      expect(call.outcome).toBe('fulfilled');
    }
    expect(attempt.refused).toBe(false);
    expect(attempt.result).toBeNull();
    expect(committed.fields[field]!.failed).toBe(false);
  }
};

async function open(config: Saved = {}, shown: Partial<Agent> = {}) {
  check();
  saved = { ...initial, ...config };
  useAgentStore.setState({ agents: { [agent.id]: { ...agent, ...shown } }, agentSettingsOpenFor: agent.id, agentIcons: shown.icon ? { [agent.id]: 'data:old' } : {} });
  const view = await renderSettled(<Panel />);
  await waitFor(() => {
    expect(within(model()).getByRole('option', { name: 'Opus' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue(shown.name ?? agent.name);
    expect(screen.getByLabelText('View')).toBeInTheDocument();
    if (useProjectStore.getState().projects.some((p) => p.id === (shown.projectId ?? agent.projectId))) {
      const { runtimeMode, contextWindow, approvalPolicy } = saved;
      if (typeof runtimeMode !== 'string' || typeof contextWindow !== 'string' || typeof approvalPolicy !== 'string') {
        throw new Error('Expected saved view, context and approval fixture values to be strings.');
      }
      expect(checkbox('Filesystem')).toBeChecked();
      expect(screen.getByLabelText('View')).toHaveValue(runtimeMode);
      expect(context()).toHaveValue(contextWindow);
      expect(screen.getByLabelText('Approval policy')).toHaveValue(approvalPolicy);
    }
  });
  return view;
}

const stored = () => useAgentStore.getState().agents[agent.id];
const model = () => screen.getByLabelText('Model', { selector: '#agent-settings-model' });
const access = () => screen.getByLabelText('Access', { selector: '#agent-settings-access' });
const context = () => screen.getByRole('combobox', { name: 'Working context' });
const checkbox = (name: string) => screen.getByRole('checkbox', { name });
const parameter = () => screen.getByPlaceholderText('Root folder');
const openParameters = async () => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Parameters for Filesystem' })); });
};
const change = async (element: HTMLElement, value: string) => {
  await act(async () => { fireEvent.change(element, { target: { value } }); });
};
const click = async (name: string) => {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
};

beforeEach(({ signal }) => {
  if (caseState.current && !caseState.current.finished) throw new Error('Previous settings-save case has not joined its continuation.');
  const current: CaseOwner = { signal, closing: false, finished: false, operations: new Set(), strict: new Map(),
    releases: [], restores: [], commits: [], attempts: [], statusAttempts: new WeakMap(), freshness: [], writing: new Set(), bridgeDepth: 0 };
  caseState.current = current;
  check(current);
  vi.clearAllMocks();
  managedChanged = [];
  saved = { ...initial };
  useChromeFlagStore.setState({ enabled: false });
  useProjectStore.setState({ projects: [{ id: 'proj-1', name: 'my-app', path: '/project' }], activeProjectId: 'proj-1' });
  useOrchestratorStore.setState({
    availability: {}, enabled: ['codex-cli'],
    allOrchestrators: [{
      id: 'codex-cli', displayName: 'Codex', shortName: 'Codex',
      capabilities: { headless: true, structuredOutput: true, hooks: true, sessionResume: true, permissions: true },
    } as never],
  });
  window.clubhouse.app.getExperimentalSettings = vi.fn().mockResolvedValue({});
  window.clubhouse.agent.getDurableConfig = vi.fn(async () => ({ ...saved }) as never);
  window.clubhouse.agent.updateDurableConfig = vi.fn(async (_path, _id, updates) => { apply(updates); });
  window.clubhouse.agent.updateDurable = vi.fn(async (_path, _id, updates: { emoji?: string | null }) => {
    apply(updates);
    if (updates.emoji) delete saved.icon;
  });
  window.clubhouse.agent.saveIcon = vi.fn(async () => { saved = { ...saved, icon: 'new.png' }; return 'new.png'; });
  window.clubhouse.agent.removeIcon = vi.fn(async () => { apply({ icon: null }); });
  window.clubhouse.agent.pickIcon = vi.fn().mockResolvedValue('data:picked');
  window.clubhouse.agent.getModelOptions = vi.fn().mockResolvedValue([{ id: 'default', label: 'Default' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }]);
  window.clubhouse.agent.getContextWindowOptions = vi.fn().mockResolvedValue(claudeContextWindowOptions('opus'));
  window.clubhouse.agentSettings.readInstructions = vi.fn().mockResolvedValue({ text: '', token: 'a'.repeat(64) });
  window.clubhouse.agentSettings.readPermissions = vi.fn().mockResolvedValue({ allow: [] });
  window.clubhouse.project.readMcpCatalog = vi.fn().mockResolvedValue([
    { id: 'fs', name: 'Filesystem', command: 'fs', args: [{ name: '--root', description: 'Root folder' }] },
    { id: 'db', name: 'Database', command: 'db' },
  ]);
  for (const method of ['getDurableConfig', 'updateDurableConfig', 'updateDurable', 'saveIcon', 'removeIcon', 'pickIcon', 'getModelOptions', 'getContextWindowOptions']) {
    observeBridge(current, window.clubhouse.agent, method);
  }
  for (const method of ['readInstructions', 'readPermissions']) observeBridge(current, window.clubhouse.agentSettings, method);
  observeBridge(current, window.clubhouse.project, 'readMcpCatalog');
  for (const method of ['getExperimentalSettings', 'getDefaultAccess']) observeBridge(current, window.clubhouse.app, method);
  vi.spyOn(window.clubhouse.managed, 'onChanged').mockImplementation((callback) => {
    const listener = () => callback();
    managedChanged.push(listener);
    return () => { managedChanged = managedChanged.filter((l) => l !== listener); };
  });
});

function finishCase(current: CaseOwner): Promise<void> {
  current.cleanup ??= (async () => {
    current.closing = true;
    if (current.signal.aborted) current.primary ??= { error: current.signal.reason };
    const failures: unknown[] = [];
    const joined = new Set<Promise<unknown>>();
    let released = 0;
    const drain = async () => {
      for (;;) {
        const batch = [...current.operations].filter((operation) => !joined.has(operation));
        const unblock = current.releases.slice(released);
        released += unblock.length;
        if (batch.length === 0 && unblock.length === 0) break;
        batch.forEach((operation) => joined.add(operation));
        try {
          await reactAct(async () => {
            unblock.forEach((release) => release());
            const results = await Promise.allSettled(batch);
            results.forEach((result, index) => {
              const strict = current.strict.get(batch[index]);
              if (strict && result.status === 'rejected'
                && (!strict.expected || !Object.is(strict.expected.error, result.reason))) failures.push(result.reason);
            });
          });
        } catch (error) { failures.push(error); }
      }
    };
    await drain();
    // Join the actual continuation, not Vitest's timed-out wrapper; late actions/setup are fenced.
    if (current.body) await Promise.allSettled([current.body]);
    await drain();
    for (const attempt of current.attempts) {
      try { confirmAttempt(attempt); } catch (error) { failures.push(error); }
    }
    for (const finish of [cleanup, () => vi.restoreAllMocks(), ...current.restores,
      () => useChromeFlagStore.setState({ enabled: true })]) {
      try { finish(); } catch (error) { failures.push(error); }
    }
    current.finished = true;
    if (failures.length > 0) throw failures[0];
  })();
  return current.cleanup;
}
afterEach(() => finishCase(owner()));

interface Row {
  row: string;
  config?: Saved;
  shown?: Partial<Agent>;
  choose: () => void | Promise<void>;
  /** The control, back on the saved value. */
  confirmed: () => void;
  /** The line for a refused write; a write that isn't confirmed always reads SAVE_UNCONFIRMED. */
  refused?: string;
}

const rows: Row[] = [
  { row: 'model', choose: async () => (await change(model(), 'opus')), confirmed: () => { expect(model()).toHaveValue('sonnet'); expect(stored().model).toBe('sonnet'); } },
  {
    row: 'custom model',
    choose: async () => { (await change(model(), 'custom')); const text = screen.getByLabelText('Custom model'); (await change(text, 'my-model')); await act(async () => { fireEvent.blur(text); }); },
    confirmed: () => { expect(model()).toHaveValue('sonnet'); expect(screen.queryByLabelText('Custom model')).not.toBeInTheDocument(); },
  },
  { row: 'MCP toggle', choose: async () => { await act(async () => { fireEvent.click(checkbox('Database')); }); }, confirmed: () => { expect(checkbox('Database')).not.toBeChecked(); expect(checkbox('Filesystem')).toBeChecked(); } },
  { row: 'MCP parameter', choose: async () => { (await openParameters()); (await change(parameter(), '/b')); }, confirmed: () => expect(parameter()).toHaveValue('/a') },
  { row: 'view', choose: async () => (await change(screen.getByLabelText('View'), 'chat')), confirmed: () => expect(screen.getByLabelText('View')).toHaveValue('terminal') },
  { row: 'execution policy', choose: async () => (await change(screen.getByLabelText('Approval policy'), '')), confirmed: () => expect(screen.getByLabelText('Approval policy')).toHaveValue('never'), refused: 'synthetic refusal' },
  { row: 'access', choose: async () => (await change(access(), 'auto')), confirmed: () => expect(access()).toHaveValue('ask'), refused: SAVE_UNCONFIRMED },
  { row: 'context', choose: async () => (await change(context(), '300000')), confirmed: () => expect(context()).toHaveValue('500000'), refused: SAVE_UNCONFIRMED },
  {
    row: 'name',
    choose: async () => { const name = screen.getByLabelText('Name'); (await change(name, 'quiet-otter')); await act(async () => { fireEvent.blur(name); }); },
    confirmed: () => { expect(screen.getByLabelText('Name')).toHaveValue('bold-falcon'); expect(stored().name).toBe('bold-falcon'); },
  },
  {
    row: 'color',
    choose: async () => { await act(async () => { fireEvent.click(screen.getByRole('radio', { name: 'Emerald' })); }); },
    confirmed: () => { expect(screen.getByRole('radio', { name: 'Indigo' })).toBeChecked(); expect(stored().color).toBe('indigo'); },
  },
  {
    row: 'emoji',
    config: { icon: 'old.png' }, shown: { icon: 'old.png' },
    choose: async () => { (await click('Emoji…')); (await click('Fox')); },
    confirmed: () => { expect(stored().emoji).toBeUndefined(); expect(stored().icon).toBe('old.png'); expect(useAgentStore.getState().agentIcons[agent.id]).toBe('data:old'); },
  },
  { row: 'emoji removal', config: { emoji: '🦉' }, shown: { emoji: '🦉' }, choose: async () => (await click('Remove')), confirmed: () => expect(stored().emoji).toBe('🦉') },
  {
    row: 'image',
    config: { icon: 'old.png' }, shown: { icon: 'old.png' },
    choose: async () => {
      await click('Choose image…');
      const crop = await screen.findByRole('button', { name: 'Use crop' });
      await act(async () => { fireEvent.click(crop); });
    },
    confirmed: () => { expect(stored().icon).toBe('old.png'); expect(useAgentStore.getState().agentIcons[agent.id]).toBe('data:old'); },
  },
  {
    row: 'image removal',
    config: { icon: 'old.png' }, shown: { icon: 'old.png' },
    choose: async () => (await click('Remove')),
    confirmed: () => { expect(stored().icon).toBe('old.png'); expect(useAgentStore.getState().agentIcons[agent.id]).toBe('data:old'); },
  },
];

describe('a settings save that doesn’t go through (#4352)', () => {
  it.each(rows)('$row: a refused write leaves the saved value and says so', owned(async ({ row, config, shown, choose, confirmed, refused = SAVE_REFUSED }: Row) => {
    await open(config, shown);
    breakWrites('refused');
    const mark = owner().commits.length;
    await choose();
    await saveSettled(fieldOf(row), mark);
    confirmed();
    expect(screen.getByText(refused)).toBeInTheDocument();
  }));

  it.each(rows)('$row: a write the read-back doesn’t show leaves the saved value and says so', owned(async ({ row, config, shown, choose, confirmed }: Row) => {
    await open(config, shown);
    breakWrites('unconfirmed');
    const mark = owner().commits.length;
    await choose();
    await saveSettled(fieldOf(row), mark);
    confirmed();
    expect(screen.getByText(SAVE_UNCONFIRMED)).toBeInTheDocument();
  }));

  it('says so when the read-back itself fails', owned(async () => {
    await open();
    window.clubhouse.agent.getDurableConfig = vi.fn().mockRejectedValue(new Error('read failed'));
    const mark = owner().commits.length;
    await act(async () => { fireEvent.click(checkbox('Database')); });
    await saveSettled('mcpIds', mark);
    expect(checkbox('Database')).not.toBeChecked();
    expect(screen.getByText(SAVE_UNCONFIRMED)).toBeInTheDocument();
  }));
});

describe('a settings save that goes through (#4352)', () => {
  it.each(rows)('$row: no line', owned(async ({ row, config, shown, choose }: Row) => {
    await open(config, shown);
    const mark = owner().commits.length;
    await choose();
    await saveSettled(fieldOf(row), mark, true);
    expect(screen.queryByText(SAVE_REFUSED)).not.toBeInTheDocument();
    expect(screen.queryByText(SAVE_UNCONFIRMED)).not.toBeInTheDocument();
    expect(Object.values(writes()).some((write) => write.mock.calls.length > 0)).toBe(true);
  }));

  it('clears the line when a retry is confirmed', owned(async () => {
    await open();
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockRejectedValueOnce(new Error('synthetic refusal'));
    (await change(model(), 'opus'));
    await screen.findByText(SAVE_REFUSED);
    const mark = owner().commits.length;
    const retryAttempt = owner().attempts.length;
    (await change(model(), 'opus'));
    await saveSettled('model', mark, true, retryAttempt);
    await waitFor(() => expect(stored().model).toBe('opus'));
    expect(model()).toHaveValue('opus');
    expect(screen.queryByText(SAVE_REFUSED)).not.toBeInTheDocument();
  }));
});

describe('an agent whose project isn’t in the store (#4352)', () => {
  const unplaced = rows.filter((row) => ['model', 'custom model', 'access', 'name', 'color'].includes(row.row));

  it.each(unplaced)('$row: says the choice wasn’t saved', owned(async ({ row, choose, confirmed }: Row) => {
    await act(async () => { useProjectStore.setState({ projects: [{ id: 'proj-2', name: 'other', path: '/other' }], activeProjectId: 'proj-2' }); });
    await open({}, { access: 'ask' });
    const mark = owner().commits.length;
    await choose();
    await saveSettled(fieldOf(row), mark);
    confirmed();
    expect(screen.getByText(SAVE_REFUSED)).toBeInTheDocument();
    expect(Object.values(writes()).every((write) => write.mock.calls.length === 0)).toBe(true);
  }));
});

describe('choices made while one is saving (#4352)', () => {
  /** Holds the next write until it's let through or refused. */
  function holdNextWrite() {
    const held = heldOperation();
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockImplementationOnce((_path, _id, updates) => (held.writeEntry([_path, _id, updates]), held.start(() => { apply(updates); })));
    return held;
  }

  it('keeps every keystroke of a parameter and writes the latest next', owned(async () => {
    await open();
    (await openParameters());
    const held = holdNextWrite();
    for (const text of ['/b', '/bc', '/bcd']) (await change(parameter(), text));
    expect(parameter()).toHaveValue('/bcd');
    expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(1);
    const mark = owner().commits.length;
    await act(async () => held.resolve());
    await saveSettled('mcpConfigs', mark, true);
    const parameterAttempts = owner().attempts.filter((attempt) => attemptField(attempt) === 'mcpConfigs');
    expect(parameterAttempts).toHaveLength(2);
    parameterAttempts.forEach(confirmAttempt);
    expect(parameterAttempts[1].writes[0].args[2]).toMatchObject({ mcpConfigs: { fs: { '--root': '/bcd' } } });
    expect(parameterAttempts[1].reads[0].value).toMatchObject({ mcpConfigs: { fs: { '--root': '/bcd' } } });
    expect(parameterAttempts[1].result).toBeNull();
    expect(window.clubhouse.agent.updateDurableConfig).toHaveBeenCalledTimes(2);
    expect(saved.mcpConfigs).toEqual({ fs: { '--root': '/bcd' } });
    expect(parameter()).toHaveValue('/bcd');
    expect(screen.queryByText(SAVE_UNCONFIRMED)).not.toBeInTheDocument();
  }));

  it('reports only the latest choice when an earlier one is refused', owned(async () => {
    await open();
    const held = holdNextWrite();
    await act(async () => { fireEvent.click(checkbox('Database')); });
    await act(async () => { fireEvent.click(checkbox('Filesystem')); });
    await waitFor(held.entered);
    const mark = owner().commits.length;
    await act(async () => held.reject());
    await saveSettled('mcpIds', mark, true);
    expect(saved.mcpIds).toEqual(['db']);
    expect(checkbox('Filesystem')).not.toBeChecked();
    expect(screen.queryByText(SAVE_REFUSED)).not.toBeInTheDocument();
  }));

  it('goes back to the last confirmed choice, not the one before the first', owned(async () => {
    await open();
    const held = holdNextWrite();
    (await change(model(), 'opus'));
    (await change(model(), 'default'));
    vi.mocked(window.clubhouse.agent.updateDurableConfig).mockRejectedValueOnce(new Error('synthetic refusal'));
    const mark = owner().commits.length;
    await act(async () => held.resolve());
    await saveSettled('model', mark);
    expect(model()).toHaveValue('opus');
    expect(stored().model).toBe('opus');
    expect(screen.getByText(SAVE_REFUSED)).toBeInTheDocument();
  }));

  it('ignores a Reload’s read of a field that is still saving', owned(async () => {
    await open();
    const held = holdNextWrite();
    await act(async () => { fireEvent.click(checkbox('Database')); });
    const readsBefore = vi.mocked(window.clubhouse.agent.getDurableConfig).mock.calls.length;
    const freshnessBefore = owner().freshness.length;
    await act(async () => { fireEvent.click(screen.getByTestId('agent-settings-reload')); });
    await waitFor(() => expect(vi.mocked(window.clubhouse.agent.getDurableConfig).mock.calls.length).toBeGreaterThan(readsBefore));
    const reread = vi.mocked(window.clubhouse.agent.getDurableConfig).mock.results.slice(readsBefore);
    await act(async () => { await Promise.all(reread.map((result) => result.value)); });
    expect(owner().freshness.slice(freshnessBefore)).toContainEqual({ field: 'mcpIds', accepted: false });
    expect(checkbox('Database')).toBeChecked();
    const mark = owner().commits.length;
    await act(async () => held.resolve());
    await saveSettled('mcpIds', mark, true);
    expect(checkbox('Database')).toBeChecked();
  }));

  it('ignores a read that started during a save and answers after it', owned(async () => {
    await open();
    const held = holdNextWrite();
    (await change(access(), 'auto'));
    const lateRead = heldOperation();
    const before = { ...saved };
    vi.mocked(window.clubhouse.agent.getDurableConfig).mockImplementationOnce(() => lateRead.start(() => before as never));
    const readsBefore = vi.mocked(window.clubhouse.agent.getDurableConfig).mock.calls.length;
    act(() => managedChanged.forEach((listener) => listener()));
    await waitFor(() => expect(vi.mocked(window.clubhouse.agent.getDurableConfig).mock.calls.length).toBeGreaterThan(readsBefore));
    const mark = owner().commits.length;
    await act(async () => held.resolve());
    await saveSettled('access', mark, true);
    const freshnessBefore = owner().freshness.length;
    await act(async () => { lateRead.resolve(); await Promise.allSettled([...owner().strict.keys()]); });
    expect(owner().freshness.slice(freshnessBefore)).toContainEqual({ field: 'access', accepted: false });
    expect(access()).toHaveValue('auto');
  }));

  it('keeps the latest name in the input while an earlier one lands', owned(async () => {
    await open();
    const held: Array<() => void> = [];
    vi.mocked(window.clubhouse.agent.updateDurable).mockImplementation((_path, _id, updates) => {
      const gate = heldOperation();
      held.push(gate.resolve);
      return gate.start(() => { apply(updates); });
    });
    const input = screen.getByLabelText('Name');
    for (const name of ['second-name', 'third-name']) { (await change(input, name)); await act(async () => { fireEvent.blur(input); }); }
    await waitFor(() => expect(held).toHaveLength(1));
    await act(async () => held[0]());
    await waitFor(() => {
      expect(held).toHaveLength(2);
      expect(stored().name).toBe('second-name');
    });
    expect(held).toHaveLength(2);
    expect(stored().name).toBe('second-name');
    expect(input).toHaveValue('third-name');
    const mark = owner().commits.length;
    await act(async () => held[1]());
    await saveSettled('name', mark, true);
    expect(stored().name).toBe('third-name');
    expect(input).toHaveValue('third-name');
  }));

  it('doesn’t let a slow read for one agent land in another’s MCP servers', owned(async () => {
    const other = { ...agent, id: 'agent-2', name: 'quiet-otter' };
    const slow = heldOperation();
    window.clubhouse.agent.getDurableConfig = vi.fn((_path: string, id: string) => {
      if (id === other.id) return Promise.resolve({ id, mcpIds: ['db'] } as never);
      return slow.start(() => ({ ...initial, mcpIds: ['fs'] }) as never);
    });
    await act(async () => { useAgentStore.setState({ agents: { [agent.id]: agent }, agentSettingsOpenFor: agent.id, agentIcons: {} }); });
    await renderSettled(<Panel />);
    await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/project', agent.id));
    act(() => useAgentStore.setState({ agents: { [agent.id]: other as Agent } }));
    await waitFor(() => {
      expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/project', other.id);
      expect(checkbox('Database')).toBeChecked();
    });
    expect(checkbox('Database')).toBeChecked();
    await act(async () => { slow.resolve(); await Promise.allSettled([...owner().strict.keys()]); });
    expect(checkbox('Database')).toBeChecked();
    expect(checkbox('Filesystem')).not.toBeChecked();
  }));

  it('shows the saved choice after leaving for another agent and coming back mid-save', owned(async () => {
    await open();
    const held = holdNextWrite();
    (await change(screen.getByLabelText('View'), 'chat'));
    const other = { ...agent, id: 'agent-2', name: 'quiet-otter' };
    const read = window.clubhouse.agent.getDurableConfig;
    window.clubhouse.agent.getDurableConfig = vi.fn(async (path: string, id: string) => (id === other.id ? { id, runtimeMode: undefined } as never : read(path, id)));
    act(() => useAgentStore.setState({ agents: { [agent.id]: other as Agent } }));
    await waitFor(() => {
      expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/project', other.id);
      expect(screen.getByLabelText('View')).toHaveValue('');
    });
    expect(screen.getByLabelText('View')).toHaveValue('');
    act(() => useAgentStore.setState({ agents: { [agent.id]: agent } }));
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue(agent.name));
    const mark = owner().commits.length;
    await act(async () => held.resolve());
    await saveSettled('runtimeMode', mark, true);
    expect(screen.getByLabelText('View')).toHaveValue('chat');
  }));
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
