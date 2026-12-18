/**
 * Whether a voice call is on or starting, for each front end on this computer: the desktop call
 * (the session service) and the phone broker. Only one voice talks with the Dispatcher at a time.
 * Kept apart from the session service so the phone broker can check it without importing the
 * desktop call (and its consent arbiter).
 */

/** User-facing refusal when Dispatcher Chat input is locked during an active voice call (#5929). */
export const VOICE_CALL_ACTIVE_MESSAGE =
  'Dispatcher Chat is paused while a voice call is active. End the voice call to send messages here.';

let desktopBusy: () => boolean = () => false;
let otherVoiceBusy: () => boolean = () => false;
let groupVoiceBusy: () => boolean = () => false;
let dispatcherChatIdCheck: (agentId: string | undefined | null) => boolean = () => false;
let lastNotifiedActive = false;
const busyListeners = new Set<(active: boolean) => void>();

/** The session service says whether a desktop call is on or starting. */
export function setDesktopVoiceBusy(check: () => boolean): void {
  desktopBusy = check;
  notifyVoiceBusyChanged();
}

/** A desktop call is on or starting. */
export function isVoiceSessionBusy(): boolean {
  return desktopBusy();
}

/**
 * Another voice front end on this computer (the phone voice broker) says
 * whether it has a call on or starting. Only one voice talks with the
 * Dispatcher at a time, so a desktop start is refused as busy meanwhile.
 * Null forgets it.
 */
export function setOtherVoiceBusy(check: (() => boolean) | null): void {
  otherVoiceBusy = check ?? (() => false);
  notifyVoiceBusyChanged();
}

/** The other front end has a call on or starting. */
export function isOtherVoiceBusy(): boolean {
  return otherVoiceBusy();
}

/**
 * The group call service says whether a desktop-hosted group call currently
 * holds (or is adopting) a local Dispatcher leg. Remote-only group calls do
 * not set this. Null forgets it.
 */
export function setGroupVoiceBusy(check: (() => boolean) | null): void {
  groupVoiceBusy = check ?? (() => false);
  notifyVoiceBusyChanged();
}

/** A desktop-hosted group call has (or is adopting) a local Dispatcher leg. */
export function isGroupVoiceBusy(): boolean {
  return groupVoiceBusy();
}

/** True while desktop voice, paired-device (Annex) voice, or a local group-call leg is active or starting. */
export function isAnyVoiceCallActive(): boolean {
  return isVoiceSessionBusy() || isOtherVoiceBusy() || isGroupVoiceBusy();
}

/**
 * Subscribe to transitions of `isAnyVoiceCallActive()`. Listeners fire only
 * when the boolean active state changes; a failing listener never blocks others.
 */
export function onVoiceBusyChanged(listener: (active: boolean) => void): () => void {
  busyListeners.add(listener);
  return () => { busyListeners.delete(listener); };
}

/** Notify subscribers if `isAnyVoiceCallActive()` transitioned since the last notification. */
export function notifyVoiceBusyChanged(): void {
  const active = isAnyVoiceCallActive();
  if (active === lastNotifiedActive) return;
  lastNotifiedActive = active;
  for (const listener of [...busyListeners]) {
    try {
      listener(active);
    } catch {
      // telemetry-exempt: one failing voice-busy listener must not block other listeners.
    }
  }
}

/**
 * dispatcher-service registers how to recognize the Dispatcher Chat agent id so
 * lightweight callers (chat IPC, mobile-control) can check the mid-call lock
 * without importing dispatcher-service and its Electron/orchestrator graph.
 */
export function setDispatcherChatIdCheck(check: ((agentId: string | undefined | null) => boolean) | null): void {
  dispatcherChatIdCheck = check ?? (() => false);
}

/** True when `agentId` is this host's Dispatcher Chat agent and a voice call is active or starting. */
export function isDispatcherChatLockedByVoice(agentId: string | undefined | null): boolean {
  return !!agentId && dispatcherChatIdCheck(agentId) && isAnyVoiceCallActive();
}

/**
 * For isolated unit tests only: restore default busy/id checks, clear listeners,
 * and reset transition state. Warning: this clears module-level registrations
 * installed by `voice-session-service.ts`, `dispatcher-service.ts`, and
 * `group-call-service.ts`, so tests importing those modules should not call it blindly.
 */
export function _resetVoiceBusyForTesting(): void {
  desktopBusy = () => false;
  otherVoiceBusy = () => false;
  groupVoiceBusy = () => false;
  dispatcherChatIdCheck = () => false;
  lastNotifiedActive = false;
  busyListeners.clear();
}
