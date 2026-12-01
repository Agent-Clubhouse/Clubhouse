import { isOperationOutcome } from '../../src/shared/operation-receipt';

/** Integration-only reconciliation: the mutation has already happened; this seam can only GET. */
export async function originalOperationResult(
  original: unknown, host: string, lookup: (host: string, id: string) => Promise<unknown>,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<unknown> {
  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  let result = original;
  const handle = isOperationOutcome(original) ? original.operationReceipt.id : undefined;
  while (isOperationOutcome(result)) {
    const receipt = result.operationReceipt;
    const diagnostic = JSON.stringify(result);
    if (!handle || receipt.host !== host || receipt.id !== handle) throw new Error(`Original operation receipt mismatch: ${diagnostic}`);
    if (receipt.state === 'not-sent' || receipt.lookup !== 'available') throw new Error(`Original operation cannot be reconciled: ${diagnostic}`);
    if (Date.now() >= deadline) throw new Error(`Original operation did not settle before fixture deadline: ${diagnostic}`);
    // Never repeat the original mutation, even for unknown, expired or missing outcomes.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      result = await Promise.race([lookup(host, handle), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Original operation status read exceeded fixture deadline: ${diagnostic}`)), Math.max(1, deadline - Date.now()));
      })]);
    } finally { clearTimeout(timer); }
    if (isOperationOutcome(result)) {
      if (result.operationReceipt.state === 'unknown') throw new Error(`Original operation remains unknown (missing, expired or unconfirmed): ${JSON.stringify(result)}`);
      await new Promise(resolve => setTimeout(resolve, options.intervalMs ?? 25));
    }
  }
  if (!result || typeof result !== 'object' || typeof (result as { ok?: unknown }).ok !== 'boolean'
    || 'operationReceipt' in result) throw new Error(`Invalid terminal original operation response: ${JSON.stringify(result)}`);
  return result;
}
