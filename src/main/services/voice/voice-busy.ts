/**
 * Whether a voice call is on or starting, for each front end on this computer: the desktop call
 * (the session service) and the phone broker. Only one voice talks with the Dispatcher at a time.
 * Kept apart from the session service so the phone broker can check it without importing the
 * desktop call (and its consent arbiter).
 */

let desktopBusy: () => boolean = () => false;
let otherVoiceBusy: () => boolean = () => false;

/** The session service says whether a desktop call is on or starting. */
export function setDesktopVoiceBusy(check: () => boolean): void {
  desktopBusy = check;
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
}

/** The other front end has a call on or starting. */
export function isOtherVoiceBusy(): boolean {
  return otherVoiceBusy();
}
