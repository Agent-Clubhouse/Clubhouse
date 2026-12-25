import { createHash } from 'crypto';
import { sameHandoffAgent, type HandoffTarget } from '../../shared/handoffs';
import type { MobileHandoffView } from '../../shared/mobile-handoffs';
import { MOBILE_HANDOFF_CAPABILITY } from '../../shared/mobile-handoffs';
import { scanHandoffSecrets } from '../../shared/handoff-secrets';
import { inspectHandoffTransferBounds } from './handoff-transfer-settings';
import { inspectHandoffSecretExceptionCount } from './handoff-secret-settings';
import { MobileControlError } from './mobile-control';

const address = (a: HandoffTarget): HandoffTarget => 'agentId' in a ? { agentId: a.agentId, machine: a.machine } : { machine: a.machine, via: 'dispatcher' };
const safeText = (text: string) => scanHandoffSecrets('handoff-metadata.txt', new TextEncoder().encode(text)).length ? '[redacted]' : text;
const revisionOf = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = (): never => { throw new MobileControlError('invalid_query', 400); };

/** Project policy facts shown in desktop settings; no paths, receipts, rules or secret values. */
async function review(projectId: string | undefined) {
  if (!projectId) return undefined;
  const limits = inspectHandoffTransferBounds(projectId);
  const count = inspectHandoffSecretExceptionCount(projectId);
  return { limits: { totalBytes: limits.totalBytes, perFileBytes: limits.perFileBytes, maxFiles: limits.maxFiles },
    secretExceptions: { count, reviewOnDesktop: true } };
}

export async function listMobileHandoffs(agentId: string, projectId: string | undefined, query: URLSearchParams, current: () => void) {
  current();
  if ([...query.keys()].some(key => key !== 'cursor') || query.getAll('cursor').length > 1) invalid();
  const { readHandoffState, localHandoffAgent } = await import(/* webpackChunkName: "handoff" */ './handoff-host');
  current();
  const actor = localHandoffAgent(agentId), host = readHandoffState();
  const policy = await review(projectId); current();
  const pending = new Set(host.commands.list().map(c => c.id));
  const rows = host.service.list(actor).map((record): MobileHandoffView => {
    const outgoing = sameHandoffAgent(record.from, actor);
    return {
      id: record.id, direction: outgoing ? 'outgoing' : 'incoming',
      from: { agentId: record.from.agentId, machine: record.from.machine }, to: address(record.to),
      counterpart: address(outgoing ? record.to : record.from),
      task: { title: safeText(record.task.title), brief: safeText(record.task.brief) }, mode: record.mode,
      state: record.state, cancellation_pending: outgoing && pending.has(record.id),
      ...(record.manifest && { transfer: { fileCount: record.manifest.fileCount, totalBytes: record.manifest.totalBytes } }),
      blockers: record.manifest && policy && (record.manifest.totalBytes > policy.limits.totalBytes || record.manifest.fileCount > policy.limits.maxFiles) ? ['size_limit'] : [],
      createdAt: record.createdAt, updatedAt: record.updatedAt,
    };
  }).sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  const revision = revisionOf([agentId, rows, policy]);
  let offset = 0;
  const cursor = query.get('cursor');
  if (cursor !== null) {
    const parsed = /^([a-f0-9]{64}):([1-9][0-9]{0,5})$/.exec(cursor);
    if (!parsed) invalid();
    if (parsed[1] !== revision) throw new MobileControlError('handoffs_changed', 409);
    offset = Number(parsed[2]);
    if (offset >= rows.length || offset % MOBILE_HANDOFF_CAPABILITY.pageSize !== 0) invalid();
  }
  const end = offset + MOBILE_HANDOFF_CAPABILITY.pageSize;
  return { revision, handoffs: rows.slice(offset, end), ...(policy && { review: policy }), ...(end < rows.length && { nextCursor: `${revision}:${end}` }) };
}

export async function mobileHandoffTargets(agentId: string, query: URLSearchParams, current: () => void) {
  if ([...query.keys()].some(key => key !== 'id') || query.getAll('id').length > 1) invalid();
  const id = query.get('id') ?? undefined;
  if (id !== undefined && !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) invalid();
  current();
  const { readHandoffState, localHandoffAgent, readHandoffTargets } = await import(/* webpackChunkName: "handoff" */ './handoff-host');
  current(); const host = readHandoffState();
  // Participant lookup happens before any target inventory or remote manifest read.
  if (id !== undefined) {
    try { host.service.get(id, localHandoffAgent(agentId)); }
    catch { throw new MobileControlError('handoff_not_found', 404); } // telemetry-exempt: no existence oracle for other participants.
  }
  const targets = await readHandoffTargets(agentId, id, current);
  for (const choices of [targets.offers, targets.response?.agents ?? [], targets.response?.projects ?? []]) {
    for (const choice of choices) choice.label = safeText(choice.label);
  }
  current(); return { revision: revisionOf([agentId, targets]), ...targets };
}
