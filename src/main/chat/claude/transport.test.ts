import { describe, expect, it, vi } from 'vitest';
import { isChatNonAdmissionError } from '../../../shared/chat/runtime';
import { ClaudeSdkTransport } from './sdk-transport';
import { appliedSettingsFromWire, ClaudeTransportBase } from './transport';

/** Exposes the shared permission plumbing. */
class PermissionProbe extends ClaudeTransportBase {
  async start(): Promise<void> {}
  send(): void {}
  async interrupt(): Promise<void> {}
  async setPermissionMode(): Promise<void> {}
  async setModel(): Promise<void> {}
  async setEffort(): Promise<void> {}
  async appliedSettings() { return {}; }
  async close(): Promise<void> {}
  ask(signal?: AbortSignal) {
    return this.awaitPermission({ kind: 'permission_request', requestId: 'r1', toolName: 'Bash', input: {}, suggestions: [] }, signal);
  }
  finish(): void {
    this.end(0, null);
  }
  idFor(native: string): string {
    return this.chatRequestId(native);
  }
}

describe('ClaudeTransportBase permissions', () => {
  it('cancels a request whose signal was aborted before it arrived, without surfacing it', async () => {
    const t = new PermissionProbe({ binary: 'claude', cwd: '.', permissionMode: 'default' });
    const events: string[] = [];
    const done = (async () => { for await (const e of t.events) events.push(e.kind); })();
    const controller = new AbortController();
    controller.abort();
    await expect(t.ask(controller.signal)).resolves.toBeNull();
    t.finish();
    await done;
    expect(events).toEqual(['session_ended']);
  });

  it('resolves null when the request is aborted while pending', async () => {
    const t = new PermissionProbe({ binary: 'claude', cwd: '.', permissionMode: 'default' });
    const controller = new AbortController();
    const answer = t.ask(controller.signal);
    controller.abort();
    await expect(answer).resolves.toBeNull();
    // A late answer from the user is not delivered (#4413).
    expect(t.respondToPermission('r1', { behavior: 'allow' })).toBe(false);
  });

  it('keeps long native ids out of cards, and never repeats an id', () => {
    const t = new PermissionProbe({ binary: 'claude', cwd: '.', permissionMode: 'default' });
    const nativeId = 'native:/?'.repeat(300);
    const ids = [t.idFor(nativeId), t.idFor(nativeId)];
    expect(ids[0]).toMatch(/^claude-[a-f0-9-]+-1$/);
    expect(ids[1]).toMatch(/^claude-[a-f0-9-]+-2$/);
  });
});

describe('appliedSettingsFromWire', () => {
  it('reads the applied model and effort, keeping a null effort', () => {
    expect(appliedSettingsFromWire({ applied: { model: 'claude-sonnet-5-5', effort: 'low', advisor: null } })).toEqual({ model: 'claude-sonnet-5-5', effort: 'low' });
    expect(appliedSettingsFromWire({ applied: { model: 'claude-haiku-4-5', effort: null } })).toEqual({ model: 'claude-haiku-4-5', effort: null });
    expect(appliedSettingsFromWire({ effective: {} })).toEqual({});
    expect(appliedSettingsFromWire(undefined)).toEqual({});
  });
});

describe('Claude transport pre-write NonAdmission (#5187)', () => {
  it('refuses a send before start, without calling onBeforeWrite', () => {
    const onBeforeWrite = vi.fn();
    const sdk = new ClaudeSdkTransport({ binary: 'claude', cwd: '.', permissionMode: 'default' });
    let caught: unknown;
    try { sdk.send({ text: 'hi' }, onBeforeWrite); } catch (err) { caught = err; }
    expect(isChatNonAdmissionError(caught) && caught.code).toBe('session_not_open');
    expect(onBeforeWrite).not.toHaveBeenCalled();
  });
});
