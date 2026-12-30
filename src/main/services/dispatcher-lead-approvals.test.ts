import { DESKTOP_REMOTE_COMMANDS } from '../../shared/desktop-mobile-commands';
/** Human-only cross-computer approvals (#3354, #3654). */
import * as fs from 'fs';
import { createHash } from 'node:crypto';
import { connectionApprovalView, reviewApprovalView } from '../../shared/approval-routing';
import type { MobileGrantRequest } from '../../shared/mobile-control';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  self: Array(16).fill('ab').join(':'),
  rows: [{ requestId: 'gr_1', kind: 'call', actions: ['settings.app.write'], toolName: 'set_app_setting', arguments: '{}', answers: ['allow_once', 'decline'] }] as Array<Record<string, unknown>>,
  connected: true,
  receipt: { status: 'completed', result: {} } as unknown,
  peers: [{ fingerprint: 'LAPTOP', role: 'member', kind: 'desktop' }, { fingerprint: 'PHONE', role: 'member', kind: 'phone' }],
}));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: h.self }) }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-peers', () => ({ listPeers: () => h.peers, controlledFromHere: (p: { role: string; kind?: string }) => p.role === 'satellite' || p.role === 'member' && p.kind !== 'phone', peerNeedsPairing: (p: { needsPairing?: boolean }) => !!p.needsPairing }));
vi.mock('./annex-client', () => ({
  satelliteKeyFor: (m: string) => (m === 'laptop' ? 'LAPTOP' : undefined),
  canReachMachine: () => h.connected,
  getSatellites: () => [{ fingerprint: 'LAPTOP', snapshot: { grantRequests: h.rows } }],
  answerRemoteGrantRequest: vi.fn(async () => h.receipt),
}));

import * as annexClient from './annex-client';
import { answerFollowerApproval } from './dispatcher-lead-approvals';

beforeEach(() => {
  h.rows = [{ requestId: 'gr_1', kind: 'call', actions: ['settings.app.write'], toolName: 'set_app_setting', arguments: '{}', answers: ['allow_once', 'decline'] }];
  h.peers = [{ fingerprint: 'LAPTOP', role: 'member', kind: 'desktop' }, { fingerprint: 'PHONE', role: 'member', kind: 'phone' }];
  h.connected = true; h.receipt = { status: 'completed', result: {} };
  vi.mocked(annexClient.answerRemoteGrantRequest).mockClear();
});

describe('answering another computer’s request (#3354)', () => {
  it('sends the person’s answer to the computer it came from', async () => {
    await answerFollowerApproval('LAPTOP', 'gr_1', 'allow_once');
    expect(annexClient.answerRemoteGrantRequest).toHaveBeenCalledWith('LAPTOP', 'gr_1', 'allow_once');
  });

  it('says plainly when it was already answered there, or ended', async () => {
    h.receipt = { status: 'rejected', error: { code: 'grant_request_not_found', message: 'grant_request_not_found' } };
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline')).rejects.toThrow('It was already answered, or it ended, on that computer.');
  });

  it('refuses a phone or stranger, offline, or an invalid answer', async () => {
    await expect(answerFollowerApproval('laptop', 'gr_1', 'approve')).rejects.toThrow('isn’t an answer');
    await expect(answerFollowerApproval('phone', 'gr_1', 'decline')).rejects.toThrow('cannot control');
    await expect(answerFollowerApproval('studio', 'gr_1', 'decline')).rejects.toThrow('cannot control');
    h.peers = [{ fingerprint: 'LAPTOP', role: 'member', kind: 'desktop', needsPairing: true } as never];
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline')).rejects.toThrow('cannot control');
    h.peers = [{ fingerprint: 'LAPTOP', role: 'member', kind: 'desktop' }, { fingerprint: 'PHONE', role: 'member', kind: 'phone' }];
    h.connected = false;
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline')).rejects.toThrow('offline');
    h.connected = true;
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline')).resolves.toBeUndefined();
    expect(annexClient.answerRemoteGrantRequest).toHaveBeenCalledTimes(1);
  });

  it('lets an involved computer answer, but rechecks the latest snapshot arguments', async () => {
    h.rows[0] = { ...h.rows[0], actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify({ from: 'dispatcher', to: `missing-agent@${h.self.toUpperCase()}` }) };
    const digest = createHash('sha256').update(connectionApprovalView(h.rows[0] as unknown as MobileGrantRequest)!.canonical!).digest('hex');
    await answerFollowerApproval('LAPTOP', 'gr_1', 'allow_once', digest);
    expect(annexClient.answerRemoteGrantRequest).toHaveBeenCalledWith('LAPTOP', 'gr_1', 'allow_once', digest);
    vi.mocked(annexClient.answerRemoteGrantRequest).mockClear();
    h.rows[0].arguments = JSON.stringify({ from: 'dispatcher', to: 'unrelated' });
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once', digest)).rejects.toThrow('changed or cannot be reviewed');
    h.rows = [];
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline')).rejects.toThrow('already answered');
    expect(annexClient.answerRemoteGrantRequest).not.toHaveBeenCalled();
  });

  it('keeps grantRowVisibleTo and the offered answers even for the lead', async () => {
    h.rows[0] = { ...h.rows[0], actions: ['device.manage'], toolName: 'remove_device', arguments: JSON.stringify({ id: h.self.toUpperCase() }) };
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline')).resolves.toBeUndefined();
    h.rows[0] = { ...h.rows[0], actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify({ from: 'dispatcher', to: `agent@${h.self}` }) };
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_lasting')).rejects.toThrow('isn’t offered');
    expect(annexClient.answerRemoteGrantRequest).toHaveBeenCalledTimes(1);
  });

  it('refuses an unreviewed or changed connection and the padded QA reproducer, even for the lead', async () => {
    const args = { from: 'b', to: `sensitive@${h.self}`, twoWay: true, allow: ['send_file', 'wake_agent'] };
    h.rows[0] = { ...h.rows[0], actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify(args) };
    const digest = createHash('sha256').update(connectionApprovalView(h.rows[0] as unknown as MobileGrantRequest)!.canonical!).digest('hex');
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once')).rejects.toThrow('changed or cannot be reviewed');
    h.rows[0].arguments = JSON.stringify({ ...args, twoWay: false });
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once', digest)).rejects.toThrow('changed or cannot be reviewed');
    h.rows[0].arguments = JSON.stringify({ padding: 'x'.repeat(4500), ...args }, null, 2);
    expect(connectionApprovalView(h.rows[0] as unknown as MobileGrantRequest)).toMatchObject({ from: 'b', to: args.to, twoWay: true, allow: args.allow });
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once', digest)).rejects.toThrow('changed or cannot be reviewed');
    expect(annexClient.answerRemoteGrantRequest).not.toHaveBeenCalled();
  });

  it.each([
    { toolName: 'set_app_setting' },
    { actions: ['settings.app.write'] },
    { actions: ['connection.manage', 'agent.reset'] },
  ])('never drops a reviewed digest after tool/actions reclassification: %j', async (change) => {
    h.rows[0] = { ...h.rows[0], actions: ['connection.manage'], toolName: 'connect_agents', arguments: JSON.stringify({ from: 'b', to: `a@${h.self}` }) };
    const reviewedDigest = createHash('sha256').update(connectionApprovalView(h.rows[0] as unknown as MobileGrantRequest)!.canonical!).digest('hex');
    h.rows[0] = { ...h.rows[0], ...change };
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once', reviewedDigest)).rejects.toThrow('changed or cannot be reviewed');
    expect(annexClient.answerRemoteGrantRequest).not.toHaveBeenCalled();
  });

  it('only a person’s click reaches it: no tool, controller link or message calls it', () => {
    const root = path.resolve(__dirname, '..');
    const sources: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) sources.push(full);
      }
    };
    walk(root);
    const rel = (f: string) => path.relative(root, f).split(path.sep).join('/');
    const callers = sources.filter((f) => /\banswerFollowerApproval\(/.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();
    expect(callers).toEqual(['ipc/dispatcher-handlers.ts', 'services/dispatcher-lead-approvals.ts']);
    const senders = sources.filter((f) => /\banswerRemoteGrantRequest\(/.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();
    expect(senders).toEqual(['services/annex-command-client.ts', 'services/dispatcher-lead-approvals.ts']);
    // Grant answers keep the dedicated human UI path and its reviewed digest.
    // Elsewhere it is only named as a type.
    const answering = sources.filter((f) => /type: 'grant\.answer'(?! }>)/.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();
    expect(answering).toEqual(['services/annex-command-client.ts']);
    const client = fs.readFileSync(path.join(root, 'services', 'annex-command-client.ts'), 'utf8').replace(/\r\n/g, '\n');
    // Update recovery is a second dedicated human IPC, restricted to the current app-update row.
    const recoveryStart = client.indexOf('  async function requestUpdateRecovery(');
    const recoveryEnd = client.indexOf('\n  }\n', recoveryStart) + 5;
    const recovery = client.slice(recoveryStart, recoveryEnd);
    const ordinary = client.slice(0, recoveryStart) + client.slice(recoveryEnd);
    expect(ordinary.match(/type: 'grant\.answer'/g)).toHaveLength(1);
    expect(recovery.match(/type: 'grant\.answer'/g)).toHaveLength(1);
    expect(recovery).toContain('approval.requestId !== action.requestId');
    const recoveryIpc = fs.readFileSync(path.join(root, 'ipc', 'annex-client-handlers.ts'), 'utf8').replace(/\r\n/g, '\n');
    expect(recoveryIpc).toMatch(/handleWithEvent\(IPC\.ANNEX_CLIENT\.UPDATE_RECOVERY, .*\n\s+whileWindowIsOpen\(event, /);
    // The window check comes before anything the caller asked to run.
    expect(recoveryIpc).toMatch(/async function whileWindowIsOpen<T>\((?:(?!\n}\n|await run\()[\s\S])*\n {2}assertHumanWindow\(event, refusal\);/);
    const sender = client.slice(client.indexOf('  function answerRemoteGrantRequest('));
    expect(sender.slice(0, sender.indexOf('\n  }\n')).includes("'grant.answer'")).toBe(true);
    expect(DESKTOP_REMOTE_COMMANDS).not.toContain('grant.answer');
    expect(DESKTOP_REMOTE_COMMANDS).not.toContain('chat.permission');
    expect(DESKTOP_REMOTE_COMMANDS).not.toContain('chat.question');
    expect(DESKTOP_REMOTE_COMMANDS).not.toContain('helper.approve');
    expect(DESKTOP_REMOTE_COMMANDS).not.toContain('helper.decline');
    expect(DESKTOP_REMOTE_COMMANDS).toContain('agent.update');
  });
});

it('allows one-to-one paired desktops and forwards update choices', async () => {
  h.peers = [{ fingerprint: 'LAPTOP', role: 'satellite', kind: 'desktop' }];
  await answerFollowerApproval('laptop', 'gr_1', 'allow_once', undefined, 'when_idle');
  expect(annexClient.answerRemoteGrantRequest).toHaveBeenCalledWith('LAPTOP', 'gr_1', 'allow_once', undefined, 'when_idle');
});

describe('reviewable approvals and remote error mapping', () => {
  it('verifies reviewedDigest for reviewApprovalView requests and fails closed when review is unavailable', async () => {
    const grantChangeReview = { targetAgentId: 'a1', changes: [{ action: 'agent.delete', mode: 'allow' }] };
    h.rows[0] = {
      ...h.rows[0],
      actions: ['agent.grants.write'],
      toolName: 'update_agent_grants',
      grantChangeReview,
    };
    const canonical = reviewApprovalView(h.rows[0] as unknown as MobileGrantRequest)?.canonical;
    expect(canonical).toBeTruthy();
    const digest = createHash('sha256').update(canonical!).digest('hex');

    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once')).rejects.toThrow('changed or cannot be reviewed');
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once', '0'.repeat(64))).rejects.toThrow('changed or cannot be reviewed');
    expect(annexClient.answerRemoteGrantRequest).not.toHaveBeenCalled();

    await answerFollowerApproval('laptop', 'gr_1', 'allow_once', digest);
    expect(annexClient.answerRemoteGrantRequest).toHaveBeenCalledWith('LAPTOP', 'gr_1', 'allow_once', digest);

    vi.mocked(annexClient.answerRemoteGrantRequest).mockClear();
    h.rows[0] = {
      ...h.rows[0],
      actions: ['connection.manage'],
      toolName: 'connect_agents',
      arguments: JSON.stringify({ from: 'a', to: 'b' }),
      reviewUnavailable: true,
    };
    const connDigest = createHash('sha256')
      .update(connectionApprovalView(h.rows[0] as unknown as MobileGrantRequest)!.canonical!)
      .digest('hex');
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once', connDigest)).rejects.toThrow('changed or cannot be reviewed');
    expect(annexClient.answerRemoteGrantRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['grant_request_changed', 'This request changed or cannot be reviewed safely here. Answer it on its own computer.'],
    ['grant_answer_not_offered', 'That answer isn’t offered for this request. Answer it on that computer.'],
    ['grant_answer_failed', 'That computer couldn’t apply the answer. Answer it there.'],
    ['authorization_revoked', 'This computer is no longer paired with that one.'],
    ['epoch_mismatch', 'That computer restarted. Try again.'],
    ['command_capacity', 'That computer is busy. Try again in a moment.'],
  ])('maps remote refusal code %s to its user-facing explanation', async (code, expectedMessage) => {
    h.receipt = { status: 'rejected', error: { code, message: code } };
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once')).rejects.toThrow(expectedMessage);
  });

  it('uses distinct remote error messages for unmapped codes and falls back safely otherwise', async () => {
    h.receipt = { status: 'rejected', error: { code: 'host_busy_custom', message: 'Host is updating right now.' } };
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once')).rejects.toThrow('Host is updating right now.');

    h.receipt = { status: 'rejected', error: { code: 'internal_raw_code', message: 'internal_raw_code' } };
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once')).rejects.toThrow('That computer refused the answer.');

    h.receipt = { status: 'rejected', error: { code: 'internal_raw_code' } };
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once')).rejects.toThrow('That computer refused the answer.');

    h.receipt = null;
    await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once')).rejects.toThrow('That computer refused the answer.');
  });
});

describe('Decline is never blocked by the reviewed digest', () => {
  const base = { requestId: 'gr_1', kind: 'call', toolName: 'some_tool', arguments: '{"path":"/a/b"}', actions: ['agent.create'], answers: ['allow_once', 'decline'] };
  it.each([
    ['deleteReview', { deleteReview: { items: [] } }],
    ['remoteCreateReview', { remoteCreateReview: { machine: 'm', machineName: 'M', name: 'T', scopeLabel: 'app', membershipLabel: 'none', excluded: [] } }],
    ['browserEvaluateReview', { browserEvaluateReview: { agentId: 'a', widgetId: 'w', webContentsId: 1, url: 'https://example.com/', uniqueContextId: 'c', expression: '1' } }],
    ['grantChangeReview', { grantChangeReview: { action: 'settings.app.write', beforeMode: 'off', afterMode: 'ask' } }],
    ['importReview', { importReview: { id: 'plan', destination: '/new' } }],
    ['agentReview', { agentReview: { importId: 'plan', projectPath: '/p' } }],
    ['connection', { toolName: 'connect_agents', actions: ['connection.manage'], arguments: JSON.stringify({ from: 'a', to: 'b' }) }],
    ['connection that cannot be shown safely', { toolName: 'connect_agents', actions: ['connection.manage'], arguments: '{' }],
  ])('%s: declines without a digest or with a stale one, and still refuses an unreviewed Allow', async (_name, over) => {
    h.rows = [{ ...base, ...over }];
    const stale = '0'.repeat(64);
    for (const digest of [undefined, stale]) {
      await expect(answerFollowerApproval('laptop', 'gr_1', 'allow_once', digest)).rejects.toThrow('changed or cannot be reviewed');
    }
    expect(annexClient.answerRemoteGrantRequest).not.toHaveBeenCalled();
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline')).resolves.toBeUndefined();
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline', stale)).resolves.toBeUndefined();
    expect(vi.mocked(annexClient.answerRemoteGrantRequest).mock.calls).toEqual([['LAPTOP', 'gr_1', 'decline'], ['LAPTOP', 'gr_1', 'decline', stale]]);
  });

  it('a Decline that the row does not offer is still refused', async () => {
    h.rows = [{ ...base, deleteReview: { items: [] }, reviewUnavailable: true, answers: [] }];
    await expect(answerFollowerApproval('laptop', 'gr_1', 'decline')).rejects.toThrow('isn’t offered');
    expect(annexClient.answerRemoteGrantRequest).not.toHaveBeenCalled();
  });
});
