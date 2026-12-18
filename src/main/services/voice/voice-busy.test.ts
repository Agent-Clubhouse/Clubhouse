import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetVoiceBusyForTesting,
  isAnyVoiceCallActive,
  isDispatcherChatLockedByVoice,
  isGroupVoiceBusy,
  isOtherVoiceBusy,
  isVoiceSessionBusy,
  notifyVoiceBusyChanged,
  onVoiceBusyChanged,
  setDesktopVoiceBusy,
  setDispatcherChatIdCheck,
  setGroupVoiceBusy,
  setOtherVoiceBusy,
} from './voice-busy';

beforeEach(() => {
  _resetVoiceBusyForTesting();
});

afterEach(() => {
  _resetVoiceBusyForTesting();
});

describe('voice-busy transitions and notifications (#5929)', () => {
  it('combines desktop, other (Annex), and group voice state in isAnyVoiceCallActive', () => {
    let desktop = false;
    let other = false;
    let group = false;
    setDesktopVoiceBusy(() => desktop);
    setOtherVoiceBusy(() => other);
    setGroupVoiceBusy(() => group);

    expect(isVoiceSessionBusy()).toBe(false);
    expect(isOtherVoiceBusy()).toBe(false);
    expect(isGroupVoiceBusy()).toBe(false);
    expect(isAnyVoiceCallActive()).toBe(false);

    desktop = true;
    expect(isAnyVoiceCallActive()).toBe(true);

    desktop = false;
    other = true;
    expect(isAnyVoiceCallActive()).toBe(true);

    other = false;
    group = true;
    expect(isGroupVoiceBusy()).toBe(true);
    expect(isAnyVoiceCallActive()).toBe(true);

    group = false;
    expect(isAnyVoiceCallActive()).toBe(false);
  });

  it('notifies false when setGroupVoiceBusy(null) clears an active group-call leg', () => {
    const events: boolean[] = [];
    onVoiceBusyChanged((active) => { events.push(active); });

    setGroupVoiceBusy(() => true);
    expect(isAnyVoiceCallActive()).toBe(true);
    expect(events).toEqual([true]);

    setGroupVoiceBusy(null);
    expect(isGroupVoiceBusy()).toBe(false);
    expect(isAnyVoiceCallActive()).toBe(false);
    expect(events).toEqual([true, false]);
  });

  it('fires listeners only when the boolean active state transitions (deduplicated)', () => {
    let desktop = false;
    let other = false;
    setDesktopVoiceBusy(() => desktop);
    setOtherVoiceBusy(() => other);

    const events: boolean[] = [];
    const off = onVoiceBusyChanged((active) => { events.push(active); });

    // No-op when still false.
    notifyVoiceBusyChanged();
    expect(events).toEqual([]);

    // Desktop starts -> true once.
    desktop = true;
    notifyVoiceBusyChanged();
    notifyVoiceBusyChanged();
    expect(events).toEqual([true]);

    // Overlapping Annex call while desktop ends stays true without spurious toggle.
    other = true;
    notifyVoiceBusyChanged();
    desktop = false;
    notifyVoiceBusyChanged();
    expect(events).toEqual([true]);

    // Last call ends -> false once.
    other = false;
    notifyVoiceBusyChanged();
    notifyVoiceBusyChanged();
    expect(events).toEqual([true, false]);

    // Unsubscribed listener no longer receives events.
    off();
    desktop = true;
    notifyVoiceBusyChanged();
    expect(events).toEqual([true, false]);
  });

  it('notifies false when setOtherVoiceBusy(null) clears an active paired-device call', () => {
    const events: boolean[] = [];
    onVoiceBusyChanged((active) => { events.push(active); });

    setOtherVoiceBusy(() => true);
    expect(isAnyVoiceCallActive()).toBe(true);
    expect(events).toEqual([true]);

    setOtherVoiceBusy(null);
    expect(isAnyVoiceCallActive()).toBe(false);
    expect(events).toEqual([true, false]);
  });

  it('isolates failing listeners so subsequent listeners still run', () => {
    let desktop = false;
    setDesktopVoiceBusy(() => desktop);

    const bad = vi.fn(() => { throw new Error('listener boom'); });
    const good = vi.fn();
    onVoiceBusyChanged(bad);
    onVoiceBusyChanged(good);

    desktop = true;
    expect(() => notifyVoiceBusyChanged()).not.toThrow();
    expect(bad).toHaveBeenCalledWith(true);
    expect(good).toHaveBeenCalledWith(true);
  });

  it('locks only the registered Dispatcher Chat agent id while a voice call is active', () => {
    let desktop = false;
    setDesktopVoiceBusy(() => desktop);
    setDispatcherChatIdCheck((id) => id === 'dispatcher-chat');

    expect(isDispatcherChatLockedByVoice('dispatcher-chat')).toBe(false);
    expect(isDispatcherChatLockedByVoice('regular-agent')).toBe(false);

    desktop = true;
    expect(isDispatcherChatLockedByVoice('dispatcher-chat')).toBe(true);
    expect(isDispatcherChatLockedByVoice('dispatcher-controller')).toBe(false);
    expect(isDispatcherChatLockedByVoice('regular-agent')).toBe(false);
    expect(isDispatcherChatLockedByVoice(null)).toBe(false);

    desktop = false;
    expect(isDispatcherChatLockedByVoice('dispatcher-chat')).toBe(false);
  });
});
