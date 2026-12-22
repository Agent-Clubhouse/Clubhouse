/** Small private transport requests only. No route can invoke a native Builder effect or submit. */
import { HostOperationError } from './annex-host-operations';
import type { AnnexManagedPayloads } from './annex-managed-payload-host';
import { isManagedPartTarget, type ManagedPartTarget } from '../../shared/remote-managed-parts';
import { isOperationId, isRevision } from '../../shared/remote-host-operation';
import { MANAGED_SKILL_CONTROL_BYTES as CONTROL_BYTES, MANAGED_SKILLS_PREFIX } from '../../shared/remote-managed-payloads';
import { MANAGED_MCPS_PREFIX } from '../../shared/remote-managed-mcps';
export type ManagedPayloadStageAction = 'begin' | 'chunk' | 'append' | 'seal' | 'status' | 'discard';
/** How each kind of staged part answers. */
export interface ManagedPayloadStage {
  /** Starts every error code. */
  prefix: string;
  /** What anything over the transport's limits is told. MCP content has no limit of its own, so for it this is about capacity. */
  oversize?: 'staging_busy';
}
export const SKILL_STAGE: ManagedPayloadStage = { prefix: MANAGED_SKILLS_PREFIX };
export const MCP_STAGE: ManagedPayloadStage = { prefix: MANAGED_MCPS_PREFIX, oversize: 'staging_busy' };
export async function dispatchManagedPayloadStagingRoute(kind: ManagedPayloadStage, host: AnnexManagedPayloads, input: {
  action: ManagedPayloadStageAction; target: ManagedPartTarget; session?: string; offset?: string;
  readBody(limit: number): Promise<Buffer>;
}, owner: string, current: () => void) {
  const refuse = (reason: string): never => { throw new HostOperationError(`${kind.prefix}_${reason}`); }, invalid = (): never => refuse('invalid_stage');
  const object = (raw: unknown, allowed: string[]) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !allowed.includes(k))) return invalid();
    return raw as Record<string, unknown>;
  };
  current();
  if (!isManagedPartTarget(input.target) || input.action !== 'begin' && !isOperationId(input.session)) return invalid();
  const { target, session, action } = input;
  if (action === 'chunk') {
    if (typeof input.offset !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(input.offset) || !Number.isSafeInteger(Number(input.offset))) return invalid();
    return host.chunk(target, owner, session!, Number(input.offset), current);
  }
  if (action === 'status') return { data: host.status(target, owner, session!, current), assertRecoveryCurrent: current };
  let raw: unknown;
  const bytes = await input.readBody(CONTROL_BYTES); current();
  if (bytes.length > CONTROL_BYTES) return refuse(kind.oversize ?? 'invalid_stage');
  try { raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { /* telemetry-exempt: malformed private bytes yield a bounded code. */ return invalid(); }
  if (action === 'begin') {
    const request = object(raw, ['revision', 'bytes', 'digest']);
    if (!isRevision(request.revision) || !isRevision(request.digest) || typeof request.bytes !== 'number') return invalid();
    return host.begin(target, owner, { revision: request.revision, bytes: request.bytes, digest: request.digest }, current);
  }
  let data;
  if (action === 'append') {
    const request = object(raw, ['offset', 'data']);
    if (!Number.isSafeInteger(request.offset) || Number(request.offset) < 0 || typeof request.data !== 'string') return invalid();
    data = host.append(target, owner, session!, Number(request.offset), request.data, current);
  } else {
    object(raw, []);
    if (action === 'seal') data = host.seal(target, owner, session!, current);
    else if (action === 'discard') data = host.discard(target, owner, session!, current);
    else return invalid();
  }
  return { data, assertRecoveryCurrent: action === 'discard' ? current : () => host.assertStageCurrent(target, owner, session!, current) };
}
