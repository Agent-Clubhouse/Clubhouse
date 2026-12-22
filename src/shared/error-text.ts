/** What a thrown value says. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
