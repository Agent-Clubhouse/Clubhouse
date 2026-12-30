import { describe, expect, it } from 'vitest';
import { connectionApprovalView, reviewApprovalView } from './approval-routing';
import type { GrantRequest } from './grant-requests';
import type { MobileGrantRequest } from './mobile-control';
import { toMobileGrantRequest } from '../main/services/mobile-grant-requests';

const A = Array(16).fill('ab').join(':');
const row = (args: unknown, over: Partial<MobileGrantRequest> = {}) => ({
  kind: 'call', actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify(args), ...over,
} as MobileGrantRequest);

describe('structured connection approval review', () => {
  it('canonicalizes every exact argument and binds the tool, independently of JSON key order', () => {
    const a = row({ to: `a@${A}`, from: 'b', twoWay: true, allow: ['send_file'], allow_back: ['get_status'] });
    const b = row({ from: 'b', allow_back: ['get_status'], to: `a@${A}`, allow: ['send_file'], twoWay: true });
    expect(connectionApprovalView(a)!.canonical).toBe(connectionApprovalView(b)!.canonical);
    expect(connectionApprovalView(a)).toMatchObject({ from: 'b', to: `a@${A}`, twoWay: true, allow: ['send_file'], allowBack: ['get_status'] });
    expect(connectionApprovalView({ ...a, toolName: 'set_connection_tools' })!.canonical).not.toBe(connectionApprovalView(a)!.canonical);
  });

  it.each([
    { from: 'b', to: `a@${A}`, twoWay: 'true' },
    { from: 'b', to: `a@${A}`, allow: ['unknown'] },
    { from: 'b', to: `a@${A}`, allow: 'send_file' },
    { from: 'b\u0000', to: `a@${A}` },
  ])('leaves unsafe arguments visible but unapprovable: %j', (args) => {
    expect(connectionApprovalView(row(args))!.canonical).toBeUndefined();
  });

  it('reviews known disconnect tool switches but refuses oversized or unreadable arguments', () => {
    const args = { from: 'b', to: `a@${A}` };
    expect(connectionApprovalView(row({ ...args, allow: ['send_file'] }, { toolName: 'disconnect_agents' }))!.canonical).toBeDefined();
    expect(connectionApprovalView(row(args, { arguments: JSON.stringify(args) + ' '.repeat(4001) }))!.canonical).toBeUndefined();
    expect(connectionApprovalView(row(args, { arguments: '{' }))!.canonical).toBeUndefined();
    expect(connectionApprovalView(row({ ...args, twoWay: true }, { toolName: 'disconnect_agents' }))!.canonical).toBeDefined();
  });
});

it('canonicalizes review keys recursively so a phone can reproduce the desktop digest', () => {
  const original = { requestId: 'review', remoteCreateReview: { machine: 'asker', machineName: 'Desk', name: 'Team', scopeLabel: 'app', membershipLabel: 'none', excluded: ['one', 'two'] } };
  const shuffle = (value: unknown): unknown => Array.isArray(value) ? value.map(shuffle) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, shuffle(item)])) : value;
  expect(reviewApprovalView(shuffle(original) as typeof original)?.canonical).toBe(reviewApprovalView(original)?.canonical);
});

it('keeps full connection variants answerable and binds every extra argument', () => {
  const a = row({ from: 'a', to: 'b', two_way: true, future: { exact: true } }, { toolName: 'disconnect_agents' });
  expect(connectionApprovalView(a)?.twoWay).toBe(true);
  expect(connectionApprovalView(a)?.canonical).toContain('future');
  expect(connectionApprovalView(a)?.canonical).not.toBe(connectionApprovalView(row({ from: 'a', to: 'b', two_way: true, future: { exact: false } }, { toolName: 'disconnect_agents' }))?.canonical);
});

it('canonicalizes extra nested connection arguments independently of decoded key order', () => {
  expect(connectionApprovalView(row({ from: 'a', to: 'b', extra: { one: 1, two: 2 } }))?.canonical).toBe(connectionApprovalView(row({ extra: { two: 2, one: 1 }, to: 'b', from: 'a' }))?.canonical);
});

describe('the stored request and the row a device sees have one canonical review', () => {
  const places = { projects: [{ id: 'proj', path: '/p' }], dispatcher: null };
  const base: GrantRequest = {
    requestId: 'grant_1', kind: 'call', agentId: 'a1', agentName: 'Ada', projectPath: '/p', actions: ['agent.create'], where: 'projects', toolName: 'some_tool',
    createdAt: '2026-12-30T00:00:00.000Z', expiresAt: '2026-12-31T00:00:00.000Z',
  };
  const TEXT = 'a/b\\c "q" \n\t\u0001\u007f\u2028 é 日本 😀';
  const REVIEWS: Array<[string, Partial<GrantRequest>]> = [
    ['deleteReview', { deleteReview: { items: [{ index: 0, mode: 'delete', requestedProject: TEXT, requestedAgent: 'x', status: 'ready', worktree: 'delete', helpers: 'keep', force: false, target: { project: '/p', agentId: 'x', name: TEXT, worktreePath: undefined }, helperTargets: [{ project: '/p', agentId: 'h', name: 'h' }] }] } }],
    ['remoteCreateReview', { remoteCreateReview: { machine: 'm', machineName: TEXT, name: 'T', scopeLabel: 'the whole app', membershipLabel: 'none', excluded: ['b/2', 'a/1'] } }],
    ['browserEvaluateReview', { browserEvaluateReview: { agentId: 'a1', widgetId: 'w', webContentsId: 42, url: 'https://example.com/a/b?c=d', uniqueContextId: 'c', expression: TEXT } }],
    ['grantChangeReview', { kind: 'grant', grantChangeReview: { action: 'agent.read', actionLabel: TEXT, target: { kind: 'project', project: 'any' }, targetLabel: 'any project', beforeMode: 'off', afterMode: 'ask', direction: 'raise', triggeredByRemote: true, widerAskLabel: undefined } }],
    ['importReview', { importReview: { id: 'plan', agentId: 'a1', createdAt: 1798650270390, expiresAt: 1798650280390, url: 'https://example.test/o/r', destination: '/new/r', parent: '/new', parentIdentity: '1:2', branch: 'release/1.0', commit: 'a', headCommit: 'b', defaultBranch: 'main', effects: [TEXT] } }],
    ['agentReview', { agentReview: { importId: 'plan', projectId: 'proj', projectPath: '/new/r', name: TEXT, settings: { orchestrator: 'claude-code', effort: null, idleSleep: 15 }, setup: { blocks: ['b2', 'b1'], skills: [], mcps: ['clubhouse'], templateId: undefined }, connectToDispatcher: false, effects: ['Leave it asleep.'] } }],
  ];
  const TEXTS: Array<[string, Pick<GrantRequest, 'argumentsText' | 'details' | 'detail'>]> = [
    ['no arguments or details', {}],
    ['explicitly undefined arguments and details', { argumentsText: undefined, details: undefined }],
    ['empty details', { argumentsText: '{"a":1}', details: '' }],
    ['empty arguments', { argumentsText: '', details: 'Line' }],
    ['arguments repeated as details', { argumentsText: '{"path":"/a/b"}', details: '{"path":"/a/b"}' }],
    ['a line, then arguments', { detail: TEXT, argumentsText: '{"path":"/a/b"}', details: `${TEXT}\n\n{"path":"/a/b"}` }],
  ];

  it.each(REVIEWS.flatMap(([name, review]) => TEXTS.map(([label, texts]) => [name, label, { ...base, ...review, ...texts }] as const)))('%s with %s', (_name, _label, request) => {
    const row = toMobileGrantRequest(request, places)!;
    expect(row.answers).toContain('decline');
    const canonical = reviewApprovalView(request)?.canonical;
    expect(canonical).toBeTruthy();
    expect(reviewApprovalView(row)?.canonical).toBe(canonical);
    // The same once the row has crossed the wire.
    expect(reviewApprovalView(JSON.parse(JSON.stringify(row)) as MobileGrantRequest)?.canonical).toBe(canonical);
    expect(canonical).not.toContain('\\/');
  });

  it('leaves out absent arguments and empty details, and keeps every present byte', () => {
    const agent = { ...base, ...REVIEWS[5][1] } as GrantRequest;
    const keys = (request: Parameters<typeof reviewApprovalView>[0]) => Object.keys(JSON.parse(reviewApprovalView(request)!.canonical!) as object);
    expect(keys({ ...agent, arguments: null, details: '' })).toEqual(['agentReview', 'requestId']);
    expect(keys({ ...agent, arguments: '', details: ' ' })).toEqual(['agentReview', 'arguments', 'details', 'requestId']);
    expect(reviewApprovalView({ ...agent, argumentsText: '{}' })!.canonical).not.toBe(reviewApprovalView({ ...agent, argumentsText: '{ }' })!.canonical);
  });

  it('a review too long for the row is unanswerable there, never answerable with other bytes', () => {
    const request = { ...base, ...REVIEWS[0][1], argumentsText: 'x'.repeat(20_001) } as GrantRequest;
    const row = toMobileGrantRequest(request, places)!;
    expect(row).toMatchObject({ reviewUnavailable: true, answers: [] });
    expect(reviewApprovalView(row)).toEqual({});
  });

  it.each(['connect_agents', 'disconnect_agents', 'set_connection_tools'])('%s binds the stored arguments', (toolName) => {
    const argumentsText = JSON.stringify({ to: 'docs/agent', from: 'a1', allow: ['send_message', 'send_file'], extra: { b: [2, { d: null, c: '/x' }], a: 1.5 } }, null, 2);
    const request: GrantRequest = { ...base, actions: ['connection.manage'], toolName, argumentsText, details: argumentsText };
    const canonical = connectionApprovalView(toMobileGrantRequest(request, places)!)!.canonical;
    expect(canonical).toBe(connectionApprovalView({ kind: request.kind, actions: request.actions, toolName, arguments: argumentsText })!.canonical);
    expect(canonical).toBe(`{"actions":["connection.manage"],"args":{"allow":["send_message","send_file"],"extra":{"a":1.5,"b":[2,{"c":"/x","d":null}]},"from":"a1","to":"docs/agent"},"tool":"${toolName}"}`);
  });
});
