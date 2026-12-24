/** What a thrown value says. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** What kind of thing was thrown: for a log that must not hold what it says. */
export function errorKind(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}
