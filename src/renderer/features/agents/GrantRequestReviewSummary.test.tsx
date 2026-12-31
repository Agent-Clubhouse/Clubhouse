import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import approvalFixture from '../../../../specs/fixtures/grant-approval-digest-parity.json';
import { reviewApprovalView } from '../../../shared/approval-routing';
import type { GrantRequest } from '../../../shared/grant-requests';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import { RemoteApproval } from '../dispatcher/RemoteApprovals';
import { GrantRequestBody } from './GrantRequestList';
import {
  extractRawRequestPayload, formatFieldValue, humanizeKey, parseStructuredJsonFields, reviewedRemoteRequest,
} from './GrantRequestReviewSummary';

const request = (r: Partial<GrantRequest> = {}): GrantRequest => ({
  requestId: 'g1', kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['settings.app.write'], where: 'the app',
  toolName: 'update_settings', createdAt: new Date(0).toISOString(), expiresAt: new Date(1).toISOString(), ...r,
});
const remote = (r: Partial<MobileGrantRequest> = {}): MobileGrantRequest => ({
  requestId: 'g1', kind: 'call', projectId: 'p', agent: { agentId: 'a1', name: 'Ada' }, actions: ['settings.app.write'], actionLabels: [], where: 'the app',
  toolName: 'update_settings', target: null, summary: 'Wants to run update_settings.', detail: null, arguments: null, reason: null, allowEffect: 'Runs once.',
  requestedAt: new Date(0).toISOString(), expiresAt: new Date(1).toISOString(), answers: ['allow_once', 'decline'], ...r,
});
const showRemote = (r: Partial<MobileGrantRequest>) => render(<RemoteApproval item={{ machine: 'laptop', machineName: 'Laptop', request: remote(r) }} onAnswered={() => {}} />);
const showLocal = (r: Partial<GrantRequest>) => render(<GrantRequestBody r={request(r)} />);
/** The same request on this computer and as another computer lists it. */
const SURFACES = [
  ['this computer', (r: Partial<GrantRequest>) => { showLocal(r); }, { fields: 'grant-request-structured-fields', toggle: 'grant-request-raw-toggle', raw: 'grant-request-raw-json', connection: 'grant-request-connection-details' }],
  ['another computer', (r: Partial<GrantRequest>) => {
    const { argumentsText, detail, reason, toolName, agentId: _a, agentName: _n, projectPath: _p, createdAt: _c, target: _t, ...rest } = r;
    showRemote({ ...rest, ...(toolName && { toolName }), detail: detail ?? null, reason: reason ?? null, arguments: argumentsText ?? null } as Partial<MobileGrantRequest>);
  }, { fields: 'dispatcher-remote-approval-structured-fields', toggle: 'dispatcher-remote-approval-raw-toggle', raw: 'dispatcher-remote-approval-arguments', connection: 'dispatcher-remote-connection-details' }],
] as const;

const before = (first: Element, second: Element) => expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

describe('extractRawRequestPayload', () => {
  const args = JSON.stringify({ project: '/p', on: true }, null, 2);
  const value = { project: '/p', on: true };

  it('reads detail and arguments once when details repeats both (ask-first)', () => {
    expect(extractRawRequestPayload({ detail: 'Turns it on.', argumentsText: args, details: `Turns it on.\n\n${args}` }))
      .toEqual({ detail: 'Turns it on.', texts: [], json: [{ raw: args, value }] });
  });

  it('reads details alone: JSON, prose then JSON, or prose', () => {
    expect(extractRawRequestPayload({ details: args })).toEqual({ texts: [], json: [{ raw: args, value }] });
    expect(extractRawRequestPayload({ details: `Turns it on.\n\n${args}` })).toEqual({ texts: [{ text: 'Turns it on.', fromArguments: false }], json: [{ raw: args, value }] });
    expect(extractRawRequestPayload({ details: 'Wake agent b.' })).toEqual({ texts: [{ text: 'Wake agent b.', fromArguments: false }], json: [] });
  });

  it('separates a project operation\'s words from the preview after them', () => {
    const text = `WARNING: force permits the work at risk below.\n${args}`;
    expect(extractRawRequestPayload({ detail: text, details: text }))
      .toEqual({ detail: 'WARNING: force permits the work at risk below.', texts: [], json: [{ raw: args, value }] });
  });

  it.each(['{', '[1, 2]', '"text"', '{}', 'null', 'x'.repeat(5_000)])('never treats %.12s as collapsible JSON', (argumentsText) => {
    expect(extractRawRequestPayload({ argumentsText, details: argumentsText })).toEqual({ texts: [{ text: argumentsText, fromArguments: true }], json: [] });
  });

  it('keeps extra review text and a second, different object', () => {
    const payload = extractRawRequestPayload({ detail: 'A.', argumentsText: '{"a":1}', details: 'A.\nAlso this.\n{"b":2}\n{"a":1}' });
    expect(payload.json[0]).toEqual({ raw: '{"a":1}', value: { a: 1 } });
    expect(JSON.stringify(payload)).toContain('Also this.');
    expect(payload.json).toContainEqual({ raw: '{"b":2}', value: { b: 2 } });
  });
});

it.each(SURFACES)('shows MCP isolation opt-out as Off on %s', (_, show, ids) => {
  show({ toolName: 'create_managed_agent', argumentsText: JSON.stringify({ settings: { isolateMcps: false, model: 'opus' } }) });
  const fields = within(screen.getByTestId(ids.fields));
  expect(fields.getByText('Isolate MCPs')).toBeInTheDocument();
  expect(fields.getByText('Off')).toBeInTheDocument();
  expect(fields.getByText('Model: opus')).toBeInTheDocument();
});

it.each(SURFACES)('shows an Off push and the reviewed consumers on %s', (_, show, ids) => {
  show({ toolName: 'push_agent_template', argumentsText: JSON.stringify({
    settings: { isolateMcps: false }, isolationOptOutAgents: [{ name: 'Inbox helper', project: 'Personal' }],
  }) });
  const fields = within(screen.getByTestId(ids.fields));
  expect(fields.getByText('Isolate MCPs')).toBeInTheDocument();
  expect(fields.getByText('Off')).toBeInTheDocument();
  expect(fields.getByText('Agents turning isolation off')).toBeInTheDocument();
  expect(fields.getByText(/Inbox helper/)).toBeInTheDocument();
});

describe('structured fields', () => {
  it.each([['projectPath', 'Project path'], ['project_path', 'Project path'], ['twoWay', 'Two way'], ['remoteURL', 'Remote URL'], ['templateId', 'Template ID'], ['mcps', 'MCPs'], ['', '(unnamed)']])('labels %s as %s', (key, label) => {
    expect(humanizeKey(key)).toBe(label);
  });

  it('shows every key with its complete value', () => {
    const long = 'word '.repeat(2_000).trim();
    expect(parseStructuredJsonFields(JSON.stringify({ message: long, on: false, count: 0, none: null, blank: '', list: ['a', 'b'], nested: { deepKey: ['x'] } }))).toEqual([
      { key: 'message', label: 'Message', value: long },
      { key: 'on', label: 'On', value: 'No' },
      { key: 'count', label: 'Count', value: '0' },
      { key: 'none', label: 'None', value: 'Not set' },
      { key: 'blank', label: 'Blank', value: '(empty)' },
      { key: 'list', label: 'List', value: '• a\n• b' },
      { key: 'nested', label: 'Nested', value: 'Deep key:\n  • x' },
    ]);
    expect(parseStructuredJsonFields('[1]')).toBeNull();
    expect(parseStructuredJsonFields('not JSON')).toBeNull();
  });

  it('labels fields named after object built-ins like any other', () => {
    const text = '{"__proto__":"a","constructor":"b","toString":"c","nested":{"__proto__":"d","constructor":"e","toString":"f"}}';
    expect(parseStructuredJsonFields(text)).toEqual([
      { key: '__proto__', label: 'Proto', value: 'a' },
      { key: 'constructor', label: 'Constructor', value: 'b' },
      { key: 'toString', label: 'To string', value: 'c' },
      { key: 'nested', label: 'Nested', value: 'Proto: d\nConstructor: e\nTo string: f' },
    ]);
  });

  it('shows JSON nested past the depth limit as its text, and up to it as fields', () => {
    const nest = (depth: number) => `{"a":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}}`;
    expect(parseStructuredJsonFields(nest(32))).toHaveLength(1);
    const deep = nest(9_000);
    for (const argumentsText of [nest(33), deep]) {
      expect(extractRawRequestPayload({ argumentsText, details: argumentsText })).toEqual({ texts: [{ text: argumentsText, fromArguments: true }], json: [] });
    }
    showLocal({ argumentsText: deep });
    expect(screen.getByTestId('grant-request-text').textContent).toBe(deep);
    expect(screen.queryByTestId('grant-request-raw-toggle')).toBeNull();
    // Far past what JSON.stringify can write.
    let value: unknown[] = [];
    for (let i = 0; i < 200_000; i++) value = [value];
    expect(formatFieldValue(value)).toContain('(nested too deeply to show here)');
  });

  it('keeps a line in a nested value from reading as another field, and writes very deep values as JSON', () => {
    expect(formatFieldValue({ note: 'one\nAccess: none' })).toBe('Note: one\n  Access: none');
    expect(formatFieldValue([[[[['deep']]]]])).toContain('["deep"]');
  });
});

describe.each(SURFACES)('a request on %s', (_name, show, ids) => {
  it('leads with description, reason and every field, and keeps the JSON collapsed until asked', () => {
    const argumentsText = JSON.stringify({ projectPath: '/work/app', twoWay: true, message: 'Ship it' }, null, 2);
    show({ detail: 'Sends one message.', argumentsText, details: `Sends one message.\n\n${argumentsText}`, reason: 'The user asked.' });
    const detail = screen.getByText('Sends one message.');
    const reason = screen.getByText('Its reason: The user asked.');
    const fields = screen.getByTestId(ids.fields);
    expect(within(fields).getAllByRole('term').map((t) => t.textContent)).toEqual(['Project path', 'Two way', 'Message']);
    expect(within(fields).getAllByRole('definition').map((d) => d.textContent)).toEqual(['/work/app', 'Yes', 'Ship it']);
    const toggle = screen.getByTestId(ids.toggle);
    before(detail, reason); before(reason, fields); before(fields, toggle);
    expect(document.querySelector('pre')).toBeNull();
    expect(toggle).toHaveTextContent('Inspect raw JSON');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent('Hide raw JSON');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId(ids.raw).textContent).toBe(argumentsText);
    fireEvent.click(toggle);
    expect(screen.queryByTestId(ids.raw)).toBeNull();
  });

  it('keeps text that is not a JSON object in view, with nothing to expand', () => {
    show({ argumentsText: '{"to": "b"' });
    expect(screen.getByText('{"to": "b"')).toBeVisible();
    expect(screen.queryByTestId(ids.toggle)).toBeNull();
  });

  it('shows a connection as a table, and any argument the table does not cover', () => {
    show({ actions: ['connection.manage'], toolName: 'connect_agents', argumentsText: JSON.stringify({ from: 'a', to: 'b', twoWay: true, allow: ['send_file'], surprise: 'extra' }) });
    const table = screen.getByTestId(ids.connection);
    for (const text of ['connect_agents', 'true — both directions', 'Allowed: send_file', 'Reverse tools']) expect(table).toHaveTextContent(text);
    expect(screen.getByTestId(ids.fields)).toHaveTextContent('Surpriseextra');
    expect(screen.getByTestId(ids.fields)).not.toHaveTextContent('Two way');
  });

  it('lists connection arguments as sent when the table cannot represent them', () => {
    show({ actions: ['connection.manage'], toolName: 'connect_agents', argumentsText: JSON.stringify({ from: 'a', to: 'b', allow: 'clear_context' }) });
    expect(screen.getByTestId(ids.fields)).toHaveTextContent('Allowclear_context');
  });

  it('keeps malformed connection arguments visible', () => {
    show({ actions: ['connection.manage'], toolName: 'connect_agents', argumentsText: '{' });
    expect(screen.getByTestId(ids.connection)).toHaveTextContent('Unreadable');
    expect(screen.getByText('{')).toBeVisible();
    expect(screen.queryByTestId(ids.toggle)).toBeNull();
  });

  it('shows who asks for a group project, and its scope, members and exclusions', () => {
    const remoteCreateReview = { machine: 'ab:cd', machineName: 'Studio', name: 'Launch', scopeLabel: 'The whole app', membershipLabel: 'Everyone', excluded: ['x@ab'] };
    show({ remoteCreateReview, detail: 'Create it, as Studio asked.', argumentsText: '{"machine":"ab:cd","requestId":"r"}',
      details: 'Create it, as Studio asked.\nCovers: The whole app.\nStarting members: Everyone.\nKept out: x@ab.' });
    const card = screen.getByTestId('remote-create-review');
    for (const text of ['Studio', 'ab:cd', 'Launch', 'The whole app', 'Everyone', 'x@ab']) expect(card).toHaveTextContent(text);
    expect(screen.queryByText(/Covers:/)).toBeNull();
  });

  it('keeps group project text that differs from its card', () => {
    const remoteCreateReview = { machine: 'ab:cd', machineName: 'Studio', name: 'Launch', scopeLabel: 'The whole app', membershipLabel: 'Everyone', excluded: [] };
    show({ remoteCreateReview, details: 'Covers: Something else.' });
    expect(screen.getByText('Covers: Something else.')).toBeVisible();
  });

  it('shows a file offer in full', () => {
    show({ actions: [], fileOfferReview: { offerId: 'o', machine: 'ab:cd', machineName: 'Studio', sender: { actor: 'agent', name: 'Bee' }, file: { name: 'report.pdf', size: 2048, reportedType: 'application/pdf' }, offerExpiresAt: '2026-12-31T00:00:00.000Z' } });
    const card = screen.getByTestId('file-offer-review');
    for (const text of ['Agent: Bee', 'Studio', 'ab:cd', 'report.pdf', '2 KB', 'application/pdf', new Date('2026-12-31T00:00:00.000Z').toLocaleString()]) expect(card).toHaveTextContent(text);
  });

  it('shows an update with the agents it would interrupt, once', () => {
    const line = 'Working agents that Restart now would interrupt: Bee (bee-1).';
    show({ actions: ['app.update'], update: { version: '2.0.0', workingAgents: [{ agentId: 'bee-1', name: 'Bee' }] }, detail: line, details: line, argumentsText: '{"version":"2.0.0"}' });
    expect(screen.getByTestId('app-update-review')).toHaveTextContent('2.0.0');
    expect(screen.getAllByText(/Bee \(bee-1\)/)).toHaveLength(1);
  });

  it('says when an update interrupts nobody', () => {
    show({ actions: ['app.update'], update: { version: '2.0.0', workingAgents: [] } });
    expect(screen.getByTestId('app-update-review')).toHaveTextContent('No agents are currently working.');
  });

  it('keeps an executable browser script in view', () => {
    const expression = 'document.cookie';
    show({ browserEvaluateReview: { agentId: 'a1', widgetId: 'w', webContentsId: 1, url: 'https://example.com/', uniqueContextId: 'c', expression } });
    expect(screen.getByTestId('browser-evaluate-review').querySelector('pre')).toHaveTextContent(expression);
    expect(screen.queryByTestId(ids.toggle)).toBeNull();
  });

  it('shows the permissions, sandbox and parts of a new agent without opening the JSON', () => {
    show({
      actions: ['agent.create'], toolName: 'create_managed_agent',
      argumentsText: JSON.stringify({ name: 'owner', color: 'teal', review: {}, template: {} }),
      agentReview: {
        importId: 'i1', projectId: 'p1', projectPath: '/p', name: 'owner', connectToDispatcher: false, effects: [],
        settings: { orchestrator: 'claude-code', model: 'default', access: 'ask', sandbox: 'danger-full-access', approvalPolicy: 'never', orchestration: { orchestrate: true, maxHelpers: 3, access: 'auto', control: 'full' }, grants: [{ action: 'project.remove', target: { kind: 'any' }, mode: 'allow' }] },
        setup: { blocks: ['base'], skills: ['deploy'], mcps: ['browser'] },
      } as unknown as GrantRequest['agentReview'],
    });
    const rows = screen.getByTestId('agent-review-settings');
    for (const text of ['danger-full-access', 'never', 'project.remove', 'allow', 'deploy', 'browser', 'Max helpers3', 'Helper accessauto', 'Helper controlfull']) expect(rows).toHaveTextContent(text);
    expect(screen.getByTestId(ids.fields)).toHaveTextContent('Colorteal');
  });
});

describe('specs/grant-approval-digest-parity.feature: what I read first', () => {
  const vectors = approvalFixture.vectors as unknown as Array<{ id: string; reviewType: string; request: MobileGrantRequest; canonical: string }>;

  it.each(vectors.map((v) => [v.id, v] as const))('%s shows its review, and opening the JSON changes nothing it is bound to', (_id, { reviewType, request: row, canonical }) => {
    const { container } = render(<RemoteApproval item={{ machine: 'laptop', machineName: 'Laptop', request: row }} onAnswered={() => {}} />);
    const toggle = screen.queryByTestId('dispatcher-remote-approval-raw-toggle');
    expect(container.querySelectorAll('pre')).toHaveLength(reviewType === 'browserEvaluateReview' ? 1 : 0);
    if (toggle) {
      fireEvent.click(toggle);
      expect(screen.getByTestId('dispatcher-remote-approval-arguments').textContent).toContain(row.arguments ?? row.details);
    }
    expect(Boolean(toggle)).toBe(Boolean(row.arguments && row.arguments !== '{}'));
    if (reviewType !== 'connection') expect(reviewApprovalView(row)?.canonical).toBe(canonical);
    expect(reviewedRemoteRequest(row).argumentsText).toBe(row.arguments ?? undefined);
  });

  it('starts the next request collapsed', () => {
    const { rerender } = showLocal({ argumentsText: '{"a":1}' });
    fireEvent.click(screen.getByTestId('grant-request-raw-toggle'));
    expect(screen.getByTestId('grant-request-raw-json')).toBeInTheDocument();
    rerender(<GrantRequestBody r={request({ requestId: 'g2', argumentsText: '{"b":2}' })} />);
    expect(screen.queryByTestId('grant-request-raw-json')).toBeNull();
    expect(screen.getByTestId('grant-request-raw-toggle')).toHaveAttribute('aria-expanded', 'false');
  });

  it('says how much raw JSON is left on the other computer', () => {
    showRemote({ arguments: JSON.stringify({ text: 'x'.repeat(20_001) }) });
    fireEvent.click(screen.getByTestId('dispatcher-remote-approval-raw-toggle'));
    expect(screen.getByTestId('dispatcher-remote-approval-arguments')).toHaveTextContent('… (the rest is on Laptop)');
  });
});
