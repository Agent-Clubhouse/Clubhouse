/**
 * Whether a webpack chunk guard runs in this process (#4725). Linux runs it by
 * default, and the guard's own `=1` override runs it elsewhere. Validate sets
 * CLUBHOUSE_CHUNK_GUARDS_DELEGATED=1 on the Linux unit shards of a run whose
 * Main bundle chunk guards job executes the guards (unit-only runs included);
 * that wins over the override.
 */
export function chunkGuardEnabled(
  override: string,
  platform: string = process.platform,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env.CLUBHOUSE_CHUNK_GUARDS_DELEGATED === '1') return false;
  return platform === 'linux' || env[override] === '1';
}
