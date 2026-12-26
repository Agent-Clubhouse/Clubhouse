import { describe, expect, it } from 'vitest';
import type { DisplayValue } from './display-settings';
import type { HelperRequestDisplayText, HelperStartRequestDisplay } from './helper-start-requests';
import { card } from './remote-details-presentation';
import {
  helperRequestText,
  projectOrchestrationFields,
  projectPendingHelperStarts,
  type OrchestrationDisplay,
} from './remote-orchestration-card';

function ok<T>(value: T): DisplayValue<T> {
  return { state: 'ok', value, inputs: [] };
}

const unavailable: DisplayValue<never> = { state: 'unavailable', reason: 'unreadable', inputs: [] };
const unknown = 'Unavailable from host metadata';
const policyNote = 'Configured helper policy. Tool availability and the actual helper CLI are established when a run starts.';

function policy(): OrchestrationDisplay {
  return {
    fields: {
      orchestrate: ok(true),
      access: ok('same'),
      control: ok('ask-before-start'),
      maxHelpers: ok(3),
      crossProjectHelpers: ok(false),
      connectToDispatcher: ok(true),
      autoHelpers: ok(true),
    },
    sources: { autoHelpers: 'agent' },
    globalCap: ok(12),
    autoEffective: ok({ effective: true, source: 'agent' }),
  };
}

describe('projectOrchestrationFields', () => {
  it('shows the selected agent’s policy and dates each app-wide limit source in UTC', () => {
    const c = card('orchestrate', 'Orchestration');
    const model = policy();
    model.globalCap.inputs.push(
      { field: 'Cached cap', source: 'host-cache', observedAt: Date.UTC(2026, 2, 5, 9, 8, 7, 6) },
      { field: 'Saved cap', source: 'primary', observedAt: Date.UTC(2026, 2, 5, 10) },
    );

    expect(projectOrchestrationFields(c, model, 'Ada', false)).toStrictEqual({ enabled: true, limit: 3 });
    expect(c.state).toBe('ok');
    expect(c.summary).toBe('Ask before starting · up to 3');
    expect(c.rows).toStrictEqual([
      { label: 'Orchestration', value: 'On' },
      { label: 'Helper access', value: 'Same as Ada' },
      { label: 'Approvals', value: 'Ask before starting' },
      { label: 'Helpers at once', value: '3' },
      { label: 'App-wide limit', value: '12' },
      { label: 'Cross-project helpers', value: 'Off' },
      { label: 'Smart routing', value: 'On · Set on this agent' },
    ]);
    expect(c.notes).toStrictEqual([
      'Cached cap: established host policy observed 2026-03-05T09:08:07.006Z.',
      'Saved cap: host primary metadata observed 2026-03-05T10:00:00.000Z.',
      policyNote,
    ]);
  });

  it('keeps a disabled agent’s limit and follows the app for a non-locking routing reason', () => {
    const c = card('orchestrate', 'Orchestration');
    const model = policy();
    model.fields.orchestrate = ok(false);
    model.fields.access = ok('standard');
    model.fields.crossProjectHelpers = ok(true);
    model.sources.autoHelpers = 'default';
    model.autoEffective = ok({ effective: false, reason: 'orchestration_off', source: 'app' });

    expect(projectOrchestrationFields(c, model, 'Ada', false)).toStrictEqual({ enabled: false, limit: 3 });
    expect(c.summary).toBe('off');
    expect(c.state).toBe('ok');
    expect(c.rows).toEqual(expect.arrayContaining([
      { label: 'Orchestration', value: 'Off' },
      { label: 'Helper access', value: 'Ask first' },
      { label: 'Cross-project helpers', value: 'On' },
      { label: 'Smart routing', value: 'Off · Following the app setting' },
    ]));
    expect(c.notes).toStrictEqual([policyNote]);
  });

  it('gives the project lock precedence over the agent’s smart routing setting', () => {
    const c = card('orchestrate', 'Orchestration');
    const model = policy();
    model.autoEffective = ok({ effective: false, reason: 'project_off', source: 'project' });
    projectOrchestrationFields(c, model, 'Ada', false);
    expect(c.rows).toContainEqual({ label: 'Smart routing', value: 'Off · This project turned it off.' });
  });

  it('does not infer an agent override from the effective value when the setting source is missing', () => {
    const c = card('orchestrate', 'Orchestration');
    const model = policy();
    model.sources = {};
    projectOrchestrationFields(c, model, 'Ada', false);
    expect(c.rows).toContainEqual({ label: 'Smart routing', value: 'On · Following the app setting' });
  });

  it('displays a known zero limit', () => {
    const c = card('orchestrate', 'Orchestration');
    const model = policy();
    model.fields.maxHelpers = ok(0);
    model.fields.control = ok('hands-off');
    expect(projectOrchestrationFields(c, model, 'Ada', false)).toStrictEqual({ enabled: true, limit: 0 });
    expect(c.summary).toBe('Hands-off · up to 0');
    expect(c.rows).toContainEqual({ label: 'Helpers at once', value: '0' });
  });

  it.each([
    { field: 'orchestrate', label: 'Orchestration', summary: unknown },
    { field: 'access', label: 'Helper access', summary: 'Ask before starting · up to 3' },
    { field: 'control', label: 'Approvals', summary: 'Approvals unavailable · up to 3' },
    { field: 'maxHelpers', label: 'Helpers at once', summary: 'Ask before starting · helper limit unavailable' },
    { field: 'globalCap', label: 'App-wide limit', summary: 'Ask before starting · up to 3' },
    { field: 'crossProjectHelpers', label: 'Cross-project helpers', summary: 'Ask before starting · up to 3' },
    { field: 'autoEffective', label: 'Smart routing', summary: 'Ask before starting · up to 3' },
  ] as const)('marks the card in error when only $field is unavailable', ({ field, label, summary }) => {
    const c = card('orchestrate', 'Orchestration');
    const model = policy();
    if (field === 'globalCap' || field === 'autoEffective') model[field] = unavailable;
    else model.fields[field] = unavailable;

    expect(projectOrchestrationFields(c, model, 'Ada', false)).toStrictEqual({
      enabled: field === 'orchestrate' ? undefined : true,
      limit: field === 'maxHelpers' ? undefined : 3,
    });
    expect(c.summary).toBe(summary);
    expect(c.state).toBe('error');
    expect(c.rows).toHaveLength(7);
    expect(c.rows.filter((r) => r.value === unknown)).toStrictEqual([{ label, value: unknown }]);
    expect(c.notes).toStrictEqual([policyNote]);
  });

  it('returns a helper’s known settings without replacing other card content', () => {
    const c = card('orchestrate', 'Orchestration');
    c.state = 'error';
    c.rows.push({ label: 'Parent', value: 'Ada' });
    c.notes.push('Parent details incomplete.');
    const model = policy();
    model.fields.control = ok('ask-everything');

    expect(projectOrchestrationFields(c, model, 'Ada', true)).toStrictEqual({ enabled: true, limit: 3 });
    expect(c.summary).toBe('Ask for everything · up to 3');
    expect(c.state).toBe('error');
    expect(c.rows).toStrictEqual([{ label: 'Parent', value: 'Ada' }]);
    expect(c.notes).toStrictEqual(['Parent details incomplete.']);
  });

  it('updates only the helper summary even when approvals and the limit are unavailable', () => {
    const c = card('orchestrate', 'Orchestration');
    const model = policy();
    model.fields.control = unavailable;
    model.fields.maxHelpers = unavailable;
    const expected: typeof c = { ...c, summary: 'Approvals unavailable · helper limit unavailable', rows: [], notes: [] };
    const result = projectOrchestrationFields(c, model, 'Ada', true);
    expect(result).toStrictEqual({ enabled: true, limit: undefined });
    expect(c).toStrictEqual(expected);
  });
});

describe('helperRequestText', () => {
  it('preserves the host’s already truncated display text', () => {
    expect(helperRequestText({ state: 'ok', text: 'Audit… [text truncated]', truncated: true }, 'Task'))
      .toBe('Audit… [text truncated]');
  });

  it.each([
    ['safety', 'conservative display policy'],
    ['read-limit', 'host read limit'],
    ['unavailable', 'unavailable'],
  ] as const)('explains why a field was withheld for %s', (reason, explanation) => {
    expect(helperRequestText({ state: 'withheld', reason }, 'Description')).toBe(`Description withheld (${explanation})`);
  });
});

const withheldNote = 'Some text is withheld by the conservative display policy or read limit. Other request fields remain independent.';
const truncatedNote = 'Truncated request text is marked explicitly. Longer task text and some escaped syntax may be withheld; this is not a universal secret detector.';

function text(value: string, truncated = false): HelperRequestDisplayText {
  return { state: 'ok', text: value, truncated };
}

function request(): HelperStartRequestDisplay {
  return {
    requestId: 'request-1',
    status: 'awaiting-approval',
    name: text('Scout'),
    task: text('Check progress'),
    createdAt: '2026-03-05T12:00:00.000Z',
    expiresAt: '2026-03-06T12:00:00.000Z',
  };
}

describe('projectPendingHelperStarts', () => {
  it('distinguishes an unreadable queue from an empty one', () => {
    const c = card('orchestrate', 'Orchestration');
    c.notes.push(policyNote);
    expect(projectPendingHelperStarts(c, unavailable)).toBeUndefined();
    expect(c.state).toBe('error');
    expect(c.rows).toStrictEqual([]);
    expect(c.notes).toStrictEqual([policyNote, 'The selected pending helper starts are unavailable; no empty queue is inferred.']);
  });

  it('returns zero without changing the card for a known empty queue', () => {
    const c = card('orchestrate', 'Orchestration');
    const before: typeof c = { ...c, rows: [], notes: [] };
    expect(projectPendingHelperStarts(c, ok([]))).toBe(0);
    expect(c).toStrictEqual(before);
  });

  it('renders requests in order and includes a warning only where recorded', () => {
    const c = card('orchestrate', 'Orchestration');
    const second = {
      ...request(), requestId: 'request-2', name: text('Editor'), task: text('Edit docs'), warning: text('Limited access'),
      createdAt: '2026-03-05T13:00:00.000Z', expiresAt: '2026-03-06T13:00:00.000Z',
    };
    expect(projectPendingHelperStarts(c, ok([request(), second]))).toBe(2);
    expect(c.state).toBe('ok');
    expect(c.rows).toStrictEqual([
      { label: 'Waiting to start', value: 'Scout · awaiting approval' },
      { label: 'Task', value: 'Check progress' },
      { label: 'Requested / expires', value: '2026-03-05T12:00:00.000Z · 2026-03-06T12:00:00.000Z' },
      { label: 'Waiting to start', value: 'Editor · awaiting approval' },
      { label: 'Task', value: 'Edit docs' },
      { label: 'Requested / expires', value: '2026-03-05T13:00:00.000Z · 2026-03-06T13:00:00.000Z' },
      { label: 'Recorded start warning', value: 'Limited access' },
    ]);
    expect(c.notes).toStrictEqual([]);
  });

  it('appends both notices just once when later requests mix withheld and truncated fields', () => {
    const c = card('orchestrate', 'Orchestration');
    c.notes.push(policyNote);
    const second = request();
    second.requestId = 'request-2';
    second.task = { state: 'withheld', reason: 'read-limit' };
    second.warning = text('Limited… [text truncated]', true);
    const third = { ...second, requestId: 'request-3' };
    expect(projectPendingHelperStarts(c, ok([request(), second, third]))).toBe(3);
    expect(c.notes).toStrictEqual([policyNote, withheldNote, truncatedNote]);
    expect(c.rows).toContainEqual({ label: 'Task', value: 'Task withheld (host read limit)' });
    expect(c.rows).toContainEqual({ label: 'Recorded start warning', value: 'Limited… [text truncated]' });
    expect(c.state).toBe('ok');
  });

  it.each([
    ['name', 'Waiting to start', 'Name withheld (conservative display policy) · awaiting approval'],
    ['task', 'Task', 'Task withheld (conservative display policy)'],
    ['warning', 'Recorded start warning', 'Warning withheld (conservative display policy)'],
  ] as const)('notes a withheld %s independently', (field, label, value) => {
    const c = card('orchestrate', 'Orchestration');
    const pending = request();
    pending[field] = { state: 'withheld', reason: 'safety' };
    expect(projectPendingHelperStarts(c, ok([pending]))).toBe(1);
    expect(c.rows).toContainEqual({ label, value });
    expect(c.notes).toStrictEqual([withheldNote]);
    expect(c.state).toBe('ok');
  });

  it.each(['name', 'task', 'warning'] as const)('notes a truncated %s independently', (field) => {
    const c = card('orchestrate', 'Orchestration');
    const pending = request();
    pending[field] = text('Preview… [text truncated]', true);
    expect(projectPendingHelperStarts(c, ok([pending]))).toBe(1);
    expect(c.notes).toStrictEqual([truncatedNote]);
    expect(c.state).toBe('ok');
  });
});
