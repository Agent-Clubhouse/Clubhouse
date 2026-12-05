import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (agentId: string, args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
const fake = vi.hoisted(() => {
  class RemoteAppUpdateRefusal extends Error {
    constructor(readonly code: string, message: string) { super(message); this.name = 'RemoteAppUpdateRefusal'; }
  }
  return {
    RemoteAppUpdateRefusal,
    request: vi.fn(), check: vi.fn(), status: vi.fn(), answer: vi.fn(), cancel: vi.fn(),
    remoteRequest: vi.fn(), remoteCheck: vi.fn(), remoteAnswer: vi.fn(), recovery: vi.fn(),
    tools: new Map<string, { definition: { description: string; inputSchema: Record<string, unknown> }; handler: Handler; options: Record<string, unknown> }>(),
  };
});
vi.mock('../../annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'local-computer' }) }));
vi.mock('../../annex-client', () => ({
  requestRemoteAppUpdate: fake.remoteRequest, checkRemoteAppUpdate: fake.remoteCheck,
  answerRemoteGrantRequest: fake.remoteAnswer, requestUpdateRecovery: fake.recovery,
  RemoteAppUpdateRefusal: fake.RemoteAppUpdateRefusal,
}));
vi.mock('../../app-update-request', () => ({
  requestAppUpdate: fake.request, checkAppUpdate: fake.check, getAppUpdateStatus: fake.status,
  answerAppUpdateRequest: fake.answer, cancelAppUpdate: fake.cancel,
}));
vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../tool-registry', () => ({
  registerGlobalTool: (name: string, definition: never, handler: Handler, options: never) => { fake.tools.set(name, { definition, handler, options }); },
}));

import { registerAppUpdateTools } from './app-update-tools';
import { appLog } from '../../log-service';
import { MobileControlError } from '../../mobile-control';

const call = (name: string, args: Record<string, unknown> = {}) => fake.tools.get(name)!.handler('dispatcher', args);
const READY = { state: 'ready', currentVersion: '1.0.0', availableVersion: '1.0.1', downloadProgress: 100, reason: null, request: null };

beforeEach(() => {
  vi.clearAllMocks();
  fake.tools.clear();
  registerAppUpdateTools();
});

describe('tool definitions', () => {
  it('say plainly that the restart needs the person’s approval on that computer', () => {
    for (const name of ['check_app_update', 'request_app_update']) {
      expect(fake.tools.get(name)!.definition.description).toMatch(/the restart needs the person's approval on that computer/i);
    }
    expect(fake.tools.get('request_app_update')!.definition.description).toMatch(/never answers, approves or applies/);
  });

  it('use only the existing app.update grant; only the request tool asks for itself', () => {
    expect(fake.tools.get('check_app_update')!.options).toEqual({ group: 'dispatcher', grant: { actions: ['app.update'], target: 'app' } });
    expect(fake.tools.get('request_app_update')!.options).toEqual({ group: 'dispatcher', grant: { actions: ['app.update'], target: 'app', askHandledByTool: true } });
  });

  it('accept only an optional computer', () => {
    for (const name of ['check_app_update', 'request_app_update']) {
      expect(fake.tools.get(name)!.definition.inputSchema).toEqual({ type: 'object', properties: { computer: expect.any(Object) } });
    }
  });
});

describe('check_app_update', () => {
  it('runs the person’s Check for updates on this computer and reports version and state', async () => {
    fake.check.mockResolvedValue(READY);
    const result = await call('check_app_update');
    expect(JSON.parse(result.content[0].text)).toEqual({ checking: false, status: READY });
    expect(result.isError).toBeUndefined();
    await call('check_app_update', { computer: 'LOCAL-COMPUTER' });
    expect(fake.check).toHaveBeenCalledTimes(2);
    expect(fake.remoteCheck).not.toHaveBeenCalled();
  });

  it('reports checking while a check is already running, with the current status', async () => {
    fake.check.mockRejectedValue(new MobileControlError('update_check_running', 409, 'rejected', 'An update check is already running.'));
    fake.status.mockReturnValue({ ...READY, state: 'none', availableVersion: null });
    expect(JSON.parse((await call('check_app_update')).content[0].text)).toMatchObject({ checking: true, status: { state: 'none', currentVersion: '1.0.0' } });
  });

  it('reports an unsupported install as status, with the app’s reason', async () => {
    fake.check.mockRejectedValue(new MobileControlError('update_unsupported', 409, 'rejected', 'Updates are managed by your package manager.'));
    fake.status.mockReturnValue({ ...READY, state: 'unsupported', reason: 'Updates are managed by your package manager.' });
    expect(JSON.parse((await call('check_app_update')).content[0].text)).toMatchObject({ checking: false, status: { state: 'unsupported', reason: 'Updates are managed by your package manager.' } });
  });

  it('checks a paired computer through its own update check over Annex', async () => {
    fake.remoteCheck.mockResolvedValue({ ...READY, state: 'downloading', downloadProgress: 40 });
    const result = await call('check_app_update', { computer: 'AA:BB' });
    expect(fake.remoteCheck).toHaveBeenCalledWith('AA:BB');
    expect(fake.check).not.toHaveBeenCalled();
    expect(JSON.parse(result.content[0].text)).toEqual({ computer: 'aa:bb', checking: false, status: { ...READY, state: 'downloading', downloadProgress: 40 } });
  });

  it('trims the computer before matching this computer or forwarding it', async () => {
    fake.check.mockResolvedValue(READY);
    fake.remoteCheck.mockResolvedValue(READY);
    await call('check_app_update', { computer: '  local-computer  ' });
    expect(fake.check).toHaveBeenCalledTimes(1);
    await call('check_app_update', { computer: ' AA:BB\n' });
    expect(fake.remoteCheck).toHaveBeenCalledWith('AA:BB');
    fake.remoteRequest.mockResolvedValue({ state: 'pending_approval' });
    expect(JSON.parse((await call('request_app_update', { computer: '\tAA:BB ' })).content[0].text)).toMatchObject({ computer: 'aa:bb' });
    expect(fake.remoteRequest).toHaveBeenCalledWith('AA:BB');
  });

  it('returns a paired computer’s unsupported update as a refusal in its wording, never a local status', async () => {
    fake.remoteCheck.mockRejectedValue(new fake.RemoteAppUpdateRefusal('update_unsupported', 'Updates are managed by your package manager.'));
    expect(await call('check_app_update', { computer: 'aa:bb' })).toEqual({ content: [{ type: 'text', text: 'Updates are managed by your package manager.' }], isError: true });
    expect(fake.check).not.toHaveBeenCalled();
    expect(fake.status).not.toHaveBeenCalled();
  });

  it('reports a paired computer’s running check as checking', async () => {
    fake.remoteCheck.mockRejectedValue(new fake.RemoteAppUpdateRefusal('update_check_running', 'An update check is already running.'));
    expect(JSON.parse((await call('check_app_update', { computer: 'aa:bb' })).content[0].text)).toEqual({ computer: 'aa:bb', checking: true, status: null, reason: 'An update check is already running.' });
  });

  it('refuses with the host’s wording and never falls back to this computer', async () => {
    fake.remoteCheck.mockRejectedValue(new fake.RemoteAppUpdateRefusal('authorization_revoked', 'The host refused update access. Reconnect or pair again before retrying.'));
    expect(await call('check_app_update', { computer: 'aa:bb' })).toEqual({ content: [{ type: 'text', text: 'The host refused update access. Reconnect or pair again before retrying.' }], isError: true });
    fake.remoteCheck.mockRejectedValue(new Error('/Users/private-update-user/socket reset'));
    const result = await call('check_app_update', { computer: 'aa:bb' });
    expect(result).toEqual({ content: [{ type: 'text', text: 'The update could not be checked.' }], isError: true });
    expect(fake.check).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).toContain('private-update-user');
  });

  it('rejects anything but an optional computer', async () => {
    for (const args of [{ computer: '' }, { computer: 3 }, { refresh: true }, { computer: 'aa:bb', install: true }]) {
      expect(await call('check_app_update', args)).toMatchObject({ isError: true });
    }
    expect(fake.check).not.toHaveBeenCalled();
    expect(fake.remoteCheck).not.toHaveBeenCalled();
  });
});

describe('request_app_update diagnostics', () => {
  it('keeps unexpected exception text in local logs, not the tool result', async () => {
    const diagnostic = '/Users/private-update-user/update.zip https://updates.example.invalid/private-updater-token';
    fake.request.mockRejectedValueOnce(new Error(diagnostic));
    const result = await call('request_app_update');
    expect(result).toEqual({
      content: [{ type: 'text', text: 'The update request could not be prepared. Try again on the desktop.' }],
      isError: true,
    });
    expect(JSON.stringify(result)).not.toContain('private-update-user');
    expect(JSON.stringify(vi.mocked(appLog).mock.calls)).toContain(diagnostic);
  });

  it('preserves the fixed explanation for an expected refusal', async () => {
    fake.request.mockRejectedValueOnce(new MobileControlError('update_not_ready', 409, 'rejected', 'Wait until the update is ready to install.'));
    expect(await call('request_app_update')).toMatchObject({
      content: [{ text: 'Wait until the update is ready to install.' }], isError: true,
    });
  });

  it('returns a paired computer’s refusal in the host’s wording', async () => {
    fake.remoteRequest.mockRejectedValueOnce(new fake.RemoteAppUpdateRefusal('update_request_active', 'An update request is already in progress.'));
    expect(await call('request_app_update', { computer: 'aa:bb' })).toEqual({ content: [{ type: 'text', text: 'An update request is already in progress.' }], isError: true });
  });
});

it('routes a computer-targeted request to that host and never treats it as installation', async () => {
  fake.remoteRequest.mockResolvedValue({ state: 'pending_approval', requestId: 'host-update' });
  const result = await call('request_app_update', { computer: 'AA:BB' });
  expect(fake.remoteRequest).toHaveBeenCalledWith('AA:BB');
  expect(fake.request).not.toHaveBeenCalled();
  expect(result).toMatchObject({ content: [{ text: JSON.stringify({ computer: 'aa:bb', request: { state: 'pending_approval', requestId: 'host-update' } }) }] });
});

it('keeps omitted and explicitly local computer requests on the local approval path', async () => {
  fake.request.mockResolvedValue({ state: 'pending_approval' });
  await call('request_app_update', {});
  await call('request_app_update', { computer: 'local-computer' });
  expect(fake.request).toHaveBeenCalledTimes(2);
  expect(fake.request).toHaveBeenCalledWith();
  expect(fake.remoteRequest).not.toHaveBeenCalled();
});

it('rejects invalid target arguments and reports remote failure without a local fallback', async () => {
  expect(await call('request_app_update', { computer: '' })).toMatchObject({ isError: true });
  expect(await call('request_app_update', { computer: 'host', approve: true })).toMatchObject({ isError: true });
  fake.remoteRequest.mockRejectedValue(new Error('unavailable'));
  expect(await call('request_app_update', { computer: 'host' })).toMatchObject({ isError: true });
  expect(fake.request).not.toHaveBeenCalled();
});

describe('the tools cannot resolve the approval', () => {
  const ANSWER_ATTEMPTS: Array<Record<string, unknown>> = [
    { requestId: 'gr_update', answer: 'allow_once' },
    { approve: true }, { allow: true }, { updateMode: 'now' }, { mode: 'when_idle' },
    { computer: 'aa:bb', requestId: 'gr_update', answer: 'allow_once', updateMode: 'now' },
  ];

  it('refuse every answer-shaped argument before reaching the app or the host', async () => {
    for (const name of ['check_app_update', 'request_app_update']) {
      for (const args of ANSWER_ATTEMPTS) expect(await call(name, args)).toMatchObject({ isError: true });
    }
    for (const fn of [fake.request, fake.check, fake.remoteRequest, fake.remoteCheck]) expect(fn).not.toHaveBeenCalled();
  });

  it('only raise the approval and leave it pending, here and on a paired computer', async () => {
    fake.request.mockResolvedValue({ requestId: 'gr_local', state: 'pending_approval', version: '1.0.1', expiresAt: 'later', error: null });
    fake.remoteRequest.mockResolvedValue({ requestId: 'gr_host', state: 'pending_approval', version: '1.0.1', expiresAt: 'later', error: null });
    fake.check.mockResolvedValue({ ...READY, request: { requestId: 'gr_local', state: 'pending_approval' } });
    fake.remoteCheck.mockResolvedValue({ ...READY, request: { requestId: 'gr_host', state: 'pending_approval' } });
    // An Allow grant and repeated calls still never answer it.
    for (let i = 0; i < 2; i++) {
      expect(JSON.parse((await call('request_app_update')).content[0].text)).toMatchObject({ state: 'pending_approval' });
      expect(JSON.parse((await call('request_app_update', { computer: 'aa:bb' })).content[0].text)).toMatchObject({ request: { state: 'pending_approval' } });
      await call('check_app_update');
      await call('check_app_update', { computer: 'aa:bb' });
    }
    expect(fake.answer).not.toHaveBeenCalled();
    expect(fake.cancel).not.toHaveBeenCalled();
    expect(fake.remoteAnswer).not.toHaveBeenCalled();
    expect(fake.recovery).not.toHaveBeenCalled();
  });

  it('import no approval-answering, recovery or install path', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(new URL('./app-update-tools.ts', import.meta.url), 'utf8');
    for (const forbidden of ['answerAppUpdateRequest', 'answerRemoteGrantRequest', 'requestUpdateRecovery', 'cancelAppUpdate', 'applyUpdate', 'grant.answer', 'takeGrantRequest']) {
      expect(source).not.toContain(forbidden);
    }
  });
});
