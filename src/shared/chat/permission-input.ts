/** Bounds for human feedback and plan edits carried in remote permission answers. */
export const PERMISSION_PLAN_MAX_CHARS = 256 * 1024;
export const PERMISSION_MESSAGE_MAX_CHARS = 16 * 1024;

/** Preserve the reviewed plan tool's original fields, replacing only its plan text. */
export function editedPlanInput(rawInput: unknown, plan: string): Record<string, unknown> {
  const original = typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput) ? rawInput : {};
  return { ...original, plan };
}
