/** Small private transport requests only. No route can invoke a native Builder effect or submit. */
import { HostOperationError } from './annex-host-operations';
import type { createAnnexManagedSkills } from './annex-managed-skills-host';
import { isManagedPartTarget, type ManagedPartTarget } from '../../shared/remote-managed-parts';
import { isOperationId, isRevision } from '../../shared/remote-host-operation';
import { MANAGED_SKILL_CONTROL_BYTES } from '../../shared/remote-managed-payloads';
export type ManagedSkillStageAction = 'begin' | 'chunk' | 'append' | 'seal' | 'status' | 'discard';
const invalid = (): never => { throw new HostOperationError('managed_skills_invalid_stage'); };
function object(raw: unknown, allowed: string[]) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => !allowed.includes(k))) return invalid();
  return raw as Record<string, unknown>;
}
export async function dispatchManagedSkillStagingRoute(host: ReturnType<typeof createAnnexManagedSkills>, input: {
  action: ManagedSkillStageAction; target: ManagedPartTarget; session?: string; offset?: string;
  readBody(limit: number): Promise<Buffer>;
}, owner: string, current: () => void) {
  current();
  if (!isManagedPartTarget(input.target) || input.action !== 'begin' && !isOperationId(input.session)) return invalid();
  const { target, session, action } = input;
  if (action === 'chunk') {
    if (typeof input.offset !== 'string' || !/^(0|[1-9][0-9]{0,15})$/.test(input.offset) || !Number.isSafeInteger(Number(input.offset))) return invalid();
    return host.chunk(target, owner, session!, Number(input.offset), current);
  }
  if (action === 'status') return { data: host.status(target, owner, session!, current), assertRecoveryCurrent: current };
  let raw: unknown;
  const bytes = await input.readBody(MANAGED_SKILL_CONTROL_BYTES); current();
  if (bytes.length > MANAGED_SKILL_CONTROL_BYTES) return invalid();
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
