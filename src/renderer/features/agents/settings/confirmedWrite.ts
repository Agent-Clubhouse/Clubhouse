/** The line for a save main refused. */
export const SAVE_REFUSED = "Couldn't save that setting, so it wasn't changed. Try again.";
/** The line for a save that reading it back didn't confirm. */
export const SAVE_UNCONFIRMED = 'Save failed or was not confirmed. The last confirmed choice is shown. Choose again to retry or refresh to read the saved value.';
/** The line for a save-bar row, refused or unconfirmed, which keeps the edit. */
export const SAVE_DRAFT_UNCONFIRMED = "This change wasn't confirmed. Your edit is still here, so save again or discard it.";

/**
 * The one save contract of the agent settings (#4352): write, read back,
 * compare. Null once confirmed, else the line to show.
 */
export async function confirmedWrite(
  write: () => Promise<unknown>,
  readsBack: () => Promise<boolean>,
  refusedText?: (error: unknown) => string,
): Promise<string | null> {
  try {
    await write();
  } catch (error) {
    // telemetry-exempt: shown inline beside the setting, which keeps its confirmed value.
    return refusedText?.(error) ?? SAVE_REFUSED;
  }
  try {
    return await readsBack() ? null : SAVE_UNCONFIRMED;
  } catch {
    // telemetry-exempt: an unread save is shown inline as unconfirmed.
    return SAVE_UNCONFIRMED;
  }
}
