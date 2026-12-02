/** L-private shared admission for local recovery and remote artifact Save. No picker, I/O or authority lives here. */
export const DELETE_PATCH_SAVE_BUDGET = { windows: 8, bytes: 64 * 1024 ** 2 } as const;
const reservations = new Map<object, { token: symbol; bytes: number }>();
let reservedBytes = 0;
export function reserveDeletePatchSave(originalWebContents: object, bytes: number): (() => void) | undefined {
  if (!originalWebContents || typeof originalWebContents !== 'object' || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > DELETE_PATCH_SAVE_BUDGET.bytes
    || reservations.has(originalWebContents) || reservations.size >= DELETE_PATCH_SAVE_BUDGET.windows || reservedBytes + bytes > DELETE_PATCH_SAVE_BUDGET.bytes) return undefined;
  const token = Symbol('original-delete-patch-save'); reservations.set(originalWebContents, { token, bytes }); reservedBytes += bytes;
  return () => {
    const held = reservations.get(originalWebContents); if (held?.token !== token) return;
    reservations.delete(originalWebContents); reservedBytes -= held.bytes;
  };
}
