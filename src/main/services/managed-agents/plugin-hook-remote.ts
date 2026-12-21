/** Bounded private inspection transport. Issued content proofs are single-use and original-human scoped. */
import { randomUUID, createHash } from 'node:crypto';
import { HOOK_REMOTE_LIMITS, MANAGED_HOOK_REMOTE_CAPABILITIES, isHookReview, isRemoteHookRequest, type RemoteHookRequest, type RemoteHookReply } from '../../../shared/remote-managed-hooks';
import type { ManagedHookRequest, ManagedHookReview, ManagedHookStatus } from '../../../shared/managed-hook-types';

export interface RemoteHookHost {
  status(): Promise<ManagedHookStatus[]>;
  action(request: ManagedHookRequest): Promise<{ status?: ManagedHookStatus; review?: ManagedHookReview }>;
}
interface Inspection {
  owner: string; target: string; request: RemoteHookRequest; bytes: Buffer; offset: number;
  expires: number; proof: string; current: () => void;
}
export class PluginHookRemote {
  private readonly inspections = new Map<string, Inspection>();
  constructor(private readonly now: () => number = Date.now) {}
  private sweep(): void {
    for (const [id, row] of this.inspections) if (row.expires <= this.now()) this.inspections.delete(id);
  }
  async request(owner: string, target: string, request: RemoteHookRequest, host: RemoteHookHost, current: () => void, authority: () => void = current): Promise<RemoteHookReply> {
    const answer = (body: Omit<RemoteHookReply, 'version' | 'capabilities'>): RemoteHookReply => ({ version: 1, capabilities: MANAGED_HOOK_REMOTE_CAPABILITIES, ...body });
    if (!isRemoteHookRequest(request)) return answer({ error: 'invalid' });
    this.sweep(); current(); authority();
    if (request.action === 'status') {
      const statuses = await host.status(); current();
      return statuses.length <= 1000 ? answer({ statuses }) : answer({ error: 'unavailable' });
    }
    const action: ManagedHookRequest = { action: request.action === 'chunk' ? 'review' : request.action,
      pluginId: request.pluginId!, constituentKey: request.constituentKey!,
      ...(request.reviewId && { reviewId: request.reviewId }), ...(request.expectedDigest && { expectedDigest: request.expectedDigest }) };
    if (request.action === 'chunk' || request.action === 'approve') {
      const row = this.inspections.get(request.inspectionId!);
      if (!row || row.owner !== owner || row.target !== target || row.request.reviewId !== request.reviewId
        || row.request.expectedDigest !== request.expectedDigest || row.request.pluginId !== request.pluginId
        || row.request.constituentKey !== request.constituentKey) return answer({ error: 'stale' });
      try { row.current(); current(); }
      catch { // telemetry-exempt: retired pairing/document witnesses discard content without logging
        this.inspections.delete(request.inspectionId!); return answer({ error: 'stale' });
      }
      // A fresh target-host status check precedes every content chunk and approval, including policy revocation.
      const live = (await host.status()).find(s => s.pluginId === request.pluginId && s.constituentKey === request.constituentKey);
      current();
      if (!live || live.executionPlanDigest.sha256 !== request.expectedDigest || live.reviewId !== request.reviewId || live.state !== 'reviewed') {
        this.inspections.delete(request.inspectionId!); return answer({ error: 'stale' });
      }
      if (request.action === 'chunk') {
        if (request.offset !== row.offset) return answer({ error: 'stale' });
        const start = row.offset, end = Math.min(start + HOOK_REMOTE_LIMITS.chunkBytes, row.bytes.length);
        row.offset = end; current();
        return answer({ chunk: { offset: start, data: row.bytes.subarray(start, end).toString('base64'), nextOffset: end,
          complete: end === row.bytes.length, ...(end === row.bytes.length && { contentProof: row.proof }) } });
      }
      if (row.offset !== row.bytes.length || request.contentProof !== row.proof) return answer({ error: 'stale' });
      this.inspections.delete(request.inspectionId!); // consume before any admission attempt; no replay
    }
    const response = await host.action(action); current();
    if (request.action === 'review' && response.review) {
      if (!isHookReview(response.review) || response.review.status.executionPlanDigest.sha256 !== request.expectedDigest
        || response.review.status.reviewId !== request.reviewId) return answer({ error: 'invalid' });
      const bytes = Buffer.from(JSON.stringify(response.review), 'utf8');
      const total = [...this.inspections.values()].reduce((size, row) => size + row.bytes.length, 0);
      if (bytes.length > HOOK_REMOTE_LIMITS.reviewBytes || total + bytes.length > HOOK_REMOTE_LIMITS.totalBytes || this.inspections.size >= HOOK_REMOTE_LIMITS.sessions) return answer({ error: 'unavailable' });
      const id = randomUUID(), expires = this.now() + HOOK_REMOTE_LIMITS.ttlMs;
      this.inspections.set(id, { owner, target, request: { ...request }, bytes, offset: 0, expires, proof: randomUUID(), current: authority });
      return answer({ inspection: { id, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), expiresAt: expires } });
    }
    if (['cancel', 'deny', 'revoke'].includes(request.action)) {
      for (const [id, row] of this.inspections) if (row.owner === owner && row.target === target && row.request.reviewId === request.reviewId) this.inspections.delete(id);
    }
    return response.status ? answer({ status: response.status }) : answer({ error: 'unavailable' });
  }
}
