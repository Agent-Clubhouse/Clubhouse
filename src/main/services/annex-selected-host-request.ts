/** Internal policy-driven JSON requests over the existing bounded selected-host transport. */
export interface SelectedHostRequest {
  method: 'GET' | 'POST'; path: string; timeoutMs: number; maxResponseBytes: number;
  body?: string; headers?: Record<string, string>; signal?: AbortSignal;
}
export interface SelectedHostPolicy {
  timeoutMs: number; maxResponseBytes: number; okStatuses: readonly number[];
  notFoundCode: string; refusedCode: string;
  errorCode: (value: unknown, fallback: string) => string;
  fatalUtf8?: boolean; fatalErrorUtf8?: boolean; invalidResponseCode?: string;
}
export const selectedHostErrorCode = (pattern: RegExp) => (value: unknown, fallback: string): string => {
  if (value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' && pattern.test(value.error)) return value.error;
  return fallback;
};
// Marketplace deliberately retains its historical unfiltered error ?? fallback semantics.
export function marketplaceErrorCode(value: unknown, fallback: string): string {
  return (value as { error?: string }).error ?? fallback;
}
export async function selectedHostRequest<T>(
  request: (host: string, input: SelectedHostRequest) => Promise<{ status: number; body: Buffer }>,
  host: string, path: string, body: unknown, hasBody: boolean, policy: SelectedHostPolicy,
  fences?: { signal?: AbortSignal; method?: 'GET' | 'POST'; beforeRequest?(): void; afterRequest?(): void },
): Promise<T> {
  fences?.beforeRequest?.();
  const response = await request(host, { method: fences?.method ?? (hasBody ? 'POST' : 'GET'), path,
    ...(hasBody && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    timeoutMs: policy.timeoutMs, maxResponseBytes: policy.maxResponseBytes,
    ...(fences && { signal: fences.signal }) });
  fences?.afterRequest?.();
  if (!policy.okStatuses.includes(response.status)) {
    let code = response.status === 404 ? policy.notFoundCode : policy.refusedCode;
    try {
      const text = policy.fatalErrorUtf8 ? new TextDecoder('utf-8', { fatal: true }).decode(response.body) : response.body.toString('utf8');
      code = policy.errorCode(JSON.parse(text), code);
    } catch { /* telemetry-exempt: retain the family fallback for unreadable host errors. */ }
    throw new Error(code);
  }
  try {
    return JSON.parse(policy.fatalUtf8 ? new TextDecoder('utf-8', { fatal: true }).decode(response.body) : response.body.toString('utf8')) as T;
  } catch (error) {
    /* telemetry-exempt: preserve the family parse failure without logging host content. */
    if (policy.invalidResponseCode) throw new Error(policy.invalidResponseCode);
    throw error;
  }
}
