/** Whether two saved values are the same, whatever order their keys are in. */
export function sameSaved(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((k) => k in b && sameSaved((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}
