import { parseHandoffPolicyChange, parseHandoffPolicyIntent, policyKeys, policyProjectId } from '../../shared/remote-handoff-policy';
import { HandoffPolicyError, type RemoteHandoffPolicy } from './remote-handoff-policy';

export interface HandoffPolicyAuthority { owner: string; current(): void }
export async function dispatchHandoffPolicyRoute(service: RemoteHandoffPolicy,
  request: { kind: 'read' | 'submit' | 'status'; projectId?: unknown; intent?: unknown; readBody(limit: number): Promise<Uint8Array> },
  capture: () => HandoffPolicyAuthority): Promise<{ status: number; body: unknown }> {
  let authority: HandoffPolicyAuthority | undefined;
  try {
    authority = capture(); authority.current();
    const { owner } = authority, current = () => authority!.current();
    let result: unknown;
    if (request.kind === 'read') result = await service.read(owner, policyProjectId(request.projectId), current);
    else if (request.kind === 'status') result = service.status(owner, parseHandoffPolicyIntent(request.intent), current);
    else {
      const bytes = await request.readBody(64 * 1024); current();
      if (bytes.byteLength > 64 * 1024) throw new HandoffPolicyError('handoff_policy_request_too_large', 413);
      let value: unknown;
      try { value = JSON.parse(Buffer.from(bytes).toString('utf8')); policyKeys(value, ['intent', 'change']); }
      catch { throw new HandoffPolicyError('invalid_handoff_policy', 400); } // telemetry-exempt: structured invalid-body response.
      policyKeys(value, ['intent', 'change']);
      result = await service.submit(owner, parseHandoffPolicyIntent(value.intent), parseHandoffPolicyChange(value.change), current);
    }
    current(); return { status: (result as { state?: string }).state === 'pending' ? 202 : 200, body: result };
  } catch (error) {
    // telemetry-exempt: only bounded public errors leave this human policy surface.
    try { authority?.current(); } catch { /* telemetry-exempt: a changed authority is answered as handoff_policy_authorization_changed */ return { status: 403, body: { error: 'handoff_policy_authorization_changed' } }; }
    if (!authority) return { status: 403, body: { error: 'handoff_policy_authorization_changed' } };
    return error instanceof HandoffPolicyError ? { status: error.status, body: { error: error.code } }
      : { status: (error as { code?: string })?.code === 'too_large' ? 413 : 400, body: { error: 'invalid_handoff_policy' } };
  }
}
