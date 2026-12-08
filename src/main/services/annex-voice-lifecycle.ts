/**
 * The app's hooks into the paired-device voice broker (quit, sleep, a settings
 * save or key check), with no dependencies: the broker registers itself here
 * when a paired device first uses voice, so a hook before then loads nothing
 * and does nothing. A quit before then still stops one from starting later.
 */
export interface AnnexVoiceLifecycleTarget {
  onSuspend(): Promise<void>;
  recheck(): Promise<void>;
  dispose(): Promise<void>;
}

let target: AnnexVoiceLifecycleTarget | null = null;
let quitting = false;

/** The broker, once made. A broker made after quit began is disposed at once. */
export function registerAnnexVoiceLifecycle(next: AnnexVoiceLifecycleTarget): void {
  target = next;
  if (quitting) void next.dispose().catch((): void => undefined);
}

/** Quit began: no broker is made after this. */
export function annexVoiceQuitting(): boolean {
  return quitting;
}

/** Quit: every paired-device call ends. Awaited by the shutdown. */
export async function stopAnnexVoice(): Promise<void> {
  quitting = true;
  await target?.dispose();
}

/** The host is going to sleep: every paired-device call ends. */
export async function suspendAnnexVoice(): Promise<void> {
  await target?.onSuspend();
}

/** Voice settings were saved or the key was checked again: live calls are checked now. */
export async function recheckAnnexVoice(): Promise<void> {
  await target?.recheck();
}

/** Tests only. */
export function _resetAnnexVoiceLifecycleForTesting(): void {
  target = null;
  quitting = false;
}
